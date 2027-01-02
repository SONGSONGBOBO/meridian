//! Authentication and CORS middleware for the HTTP API.

use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use meridian_core::models::{AccessScope, ClientIdentity};
use meridian_core::platform::share::{DeviceAccess, DevicePermissions, ShareDeviceStore};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

#[derive(Clone, Default)]
pub(crate) struct AuthState {
    pub(crate) token: Option<String>,
    pub(crate) share_devices: Option<Arc<ShareDeviceStore>>,
}

struct Principal {
    id: Option<String>,
    name: String,
    permissions: Option<DevicePermissions>,
    access: DeviceAccess,
}

impl AuthState {
    fn required(&self) -> bool {
        self.token.is_some() || self.share_devices.is_some()
    }

    /// Resolve a request token to an optional authorized device identity.
    /// The fixed token yields `(None, "")`; device tokens yield their device
    /// id and display name.
    fn resolve(&self, candidate: &str) -> Option<Principal> {
        let fixed = self
            .token
            .as_deref()
            .map(|expected| constant_time_eq(candidate, expected))
            .unwrap_or(false);
        if fixed {
            return Some(Principal {
                id: None,
                name: String::new(),
                permissions: None,
                access: DeviceAccess::Shared,
            });
        }
        self.share_devices
            .as_ref()
            .and_then(|store| store.validate_and_touch_device(candidate))
            .map(|device| Principal {
                id: Some(device.id),
                name: device.name,
                permissions: Some(device.permissions),
                access: device.access,
            })
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// Allow only these read operations on an individual, shareable book source.
// The handler additionally checks the source's workspace and private flag.
fn public_source_operation(method: &Method, path: &str) -> bool {
    let Some((id, op)) = path
        .strip_prefix("/api/books/sources/")
        .and_then(|tail| tail.split_once('/'))
    else {
        return false;
    };
    uuid::Uuid::parse_str(id).is_ok()
        && ((method == Method::POST
            && matches!(
                op,
                "search" | "preview" | "explore" | "catalog" | "versions" | "article"
            ))
            || (method == Method::GET && matches!(op, "menu" | "cover")))
}

fn device_allows(permissions: DevicePermissions, method: &Method, path: &str) -> bool {
    if path.starts_with("/api/sync/") {
        return (matches!(*method, Method::GET | Method::HEAD)
            && (matches!(path, "/api/sync/directory" | "/api/sync/me")
                || path.starts_with("/api/sync/directory/")))
            || (method == Method::POST
                && matches!(path, "/api/sync/me/pull" | "/api/sync/me/push"));
    }
    if cfg!(feature = "music") && path == "/api/music/handoff" && method == Method::POST {
        return true;
    }
    if path.starts_with("/api/vod/") {
        return (method == Method::POST
            && matches!(
                path,
                "/api/vod/search"
                    | "/api/vod/mark"
                    | "/api/vod/revisit"
                    | "/api/vod/forget"
                    | "/api/vod/open"
                    | "/api/vod/probe"
                    | "/api/vod/play"
                    | "/api/vod/feedback"
                    | "/api/vod/stop"
            ))
            || (matches!(*method, Method::GET | Method::HEAD)
                && (matches!(path, "/api/vod/sources" | "/api/vod/shelf")
                    || path.starts_with("/api/vod/poster/")));
    }
    if path.starts_with("/api/live/") {
        return (method == Method::POST && matches!(path, "/api/live/play" | "/api/live/stop"))
            || (matches!(*method, Method::GET | Method::HEAD)
                && (matches!(path, "/api/live/catalog" | "/api/live/guide")
                    || path.starts_with("/api/live/logo/")));
    }
    if path.starts_with("/api/music/jobs") {
        return permissions.downloads && permissions.write;
    }
    if path.starts_with("/api/books/sources/") {
        return public_source_operation(method, path);
    }
    if path == "/api/books/catalog/search" && method == Method::POST {
        return true;
    }
    if path.starts_with("/api/books/excerpt/") {
        return method == Method::POST;
    }
    if path == "/api/share-groups/launch" && method == Method::POST {
        return true;
    }
    if path.starts_with("/api/parse-items/") && path.ends_with("/attempts") {
        return permissions.downloads;
    }
    if path.starts_with("/api/clipboard") {
        return permissions.clipboard;
    }
    if path == "/api/vision" || path.starts_with("/api/vision/") {
        return matches!(*method, Method::GET | Method::HEAD)
            || (permissions.write && (*method != Method::DELETE || permissions.delete));
    }
    if matches!(*method, Method::GET | Method::HEAD) {
        return true;
    }
    if path.starts_with("/api/books/") || path == "/api/books" {
        return permissions.write && (*method != Method::DELETE || permissions.delete);
    }
    if path == "/api/files" && *method == Method::DELETE {
        return permissions.write && permissions.delete;
    }
    if path.starts_with("/api/files/") || path == "/api/library/scan" {
        return permissions.write;
    }
    if path == "/api/downloads/duplicates/replace" {
        return permissions.downloads && permissions.write && permissions.delete;
    }
    if path == "/api/downloads/duplicates/refresh" {
        return permissions.downloads && permissions.write;
    }
    if path.starts_with("/api/downloads")
        || path.starts_with("/api/parse-items")
        || path.starts_with("/api/history/")
    {
        return permissions.downloads;
    }
    false
}

// Other modules expose host-wide catalogs, job IDs or independent file paths.
// A directory-only device starts in the file browser, including on Android TV.
fn directory_endpoint(path: &str) -> bool {
    matches!(
        path,
        "/api/capabilities"
            | "/api/system"
            | "/api/system/dirs"
            | "/api/events"
            | "/api/settings"
            | "/api/share-groups"
            | "/api/files"
            | "/api/files/mkdir"
            | "/api/files/upload"
            | "/api/files/uploads"
            | "/api/files/rename"
            | "/api/files/text"
            | "/api/files/search"
            | "/api/files/facets"
            | "/api/files/raw"
            | "/api/files/thumb"
            | "/api/files/tags/add"
            | "/api/files/tags/remove"
            | "/api/media/info"
            | "/api/media/folder"
    ) || path.starts_with("/api/files/uploads/")
}

fn vision_requires_workspace(path: &str, method: &Method) -> bool {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return false;
    }
    path == "/api/vision" || path.starts_with("/api/vision/")
}

fn workspace_header_matches(req: &Request, workspace_id: &str) -> bool {
    req.headers()
        .get("x-meridian-workspace")
        .and_then(|value| value.to_str().ok())
        == Some(workspace_id)
}

fn workspace_changed() -> Response {
    (
        StatusCode::CONFLICT,
        Json(json!({
            "code": "workspace_changed",
            "message": "工作区已变更，请刷新页面后重新确认操作",
            "details": null
        })),
    )
        .into_response()
}

/// Run *after* authentication. The client pins this ID when opening the UI.
/// Rebinding the same LAN port to a different root invalidates old dialogs.
pub(crate) async fn workspace_precondition(
    State(service): State<meridian_core::AppService>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    let changes_disk = path == "/api/files"
        || path.starts_with("/api/sync/")
        || path.starts_with("/api/vod/")
        || path.starts_with("/api/live/")
        || path.starts_with("/api/music/")
        || path == "/api/books"
        || path.starts_with("/api/books/")
        || path.starts_with("/api/files/")
        || path == "/api/library/scan"
        || path == "/api/media/sources"
        || path == "/api/media/index"
        || path == "/api/search/index"
        || path.starts_with("/api/downloads/duplicates/")
        || path == "/api/downloads/start"
        || vision_requires_workspace(path, req.method())
        || (path.starts_with("/api/downloads/")
            && (path.ends_with("/retry")
                || path.contains("/control/")
                || path.ends_with("/storage")
                || path.ends_with("/policy")
                || path.ends_with("/cancel")));
    if changes_disk
        && !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
        && !workspace_header_matches(&req, service.workspace_id())
    {
        return workspace_changed();
    }
    if path.starts_with("/api/live/")
        || path.starts_with("/api/vod/")
        || (path.starts_with("/api/music/")
            && !path.starts_with("/api/music/jobs")
            && !path.starts_with("/api/music/handoff"))
    {
        if let Some(who) = req
            .extensions()
            .get::<ClientIdentity>()
            .cloned()
            .filter(|w| w.device_id.is_some())
        {
            let watch = req.extensions().get::<crate::groups::Watch>().cloned();
            return crate::sync::access::scope(
                &service,
                &who,
                watch.as_ref().map(|w| w.0.as_str()),
                next.run(req),
            )
            .await;
        }
    }
    next.run(req).await
}

#[cfg(feature = "vision-standalone")]
pub(crate) async fn standalone_workspace_precondition(
    State(workspace_id): State<String>,
    req: Request,
    next: Next,
) -> Response {
    if vision_requires_workspace(req.uri().path(), req.method())
        && !workspace_header_matches(&req, &workspace_id)
    {
        return workspace_changed();
    }
    next.run(req).await
}

fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"code":"forbidden","message":"该操作需要本机权限或单独的设备授权"})),
    )
        .into_response()
}

pub(crate) async fn require_token(
    State(auth): State<AuthState>,
    mut req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    let local = req
        .extensions()
        .get::<AccessScope>()
        .copied()
        .map(|scope| scope == AccessScope::Local)
        .unwrap_or(false);
    // A LAN device with host-level file access still cannot distribute
    // source definitions, issue sync codes or change a family profile.
    if path.starts_with("/api/sync/")
        && !path.starts_with("/api/sync/directory/")
        && !matches!(
            path,
            "/api/sync/me" | "/api/sync/me/pull" | "/api/sync/me/push" | "/api/sync/directory"
        )
        && (!local || auth.share_devices.is_some() || auth.token.is_none())
    {
        return forbidden();
    }
    let local_only = !local
        && (path.starts_with("/api/tools/")
            || (path.starts_with("/api/books/sources/")
                && !public_source_operation(req.method(), path))
            || matches!(path, "/api/books/catalog" | "/api/books/catalog/status")
            || matches!(
                path,
                "/api/downloads/storage"
                    | "/api/downloads/policy"
                    | "/api/media/sources"
                    | "/api/media/index"
                    | "/api/search/index"
                    | "/api/search/index/cover-cache"
            )
            || path == "/api/vision"
            || path.starts_with("/api/vision/")
            || (path == "/api/settings" && req.method() == Method::PATCH));
    if local_only && auth.share_devices.is_none() {
        return forbidden();
    }
    let default_name = if local { "本机" } else { "其他设备" };
    if path == "/api/health" || !auth.required() {
        req.extensions_mut().insert(ClientIdentity {
            device_id: None,
            name: default_name.to_string(),
            local,
        });
        return next.run(req).await;
    }
    let header_token = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        })
        .or_else(|| {
            req.headers()
                .get("x-meridian-token")
                .and_then(|v| v.to_str().ok())
        });

    // Query tokens are unavoidable for elements that cannot set headers
    // (`<video>`, `<img>`, EventSource), but they leak more readily into proxy
    // logs and browser history. Restrict them to read-only media/event GETs;
    // every API call and all mutations require a header token.
    let is_video_thumb = path.starts_with("/api/videos/") && path.ends_with("/thumb");
    let query_allowed = req.method() == Method::GET
        && (matches!(path, "/api/files/raw" | "/api/files/thumb" | "/api/events")
            || is_video_thumb
            || (cfg!(feature = "videos") && path.starts_with("/api/live/logo/"))
            || (cfg!(feature = "music") && path == "/api/music/media"));
    let query_token = if query_allowed {
        req.uri().query().and_then(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .find(|(key, _)| key == "token")
                .map(|(_, value)| value.into_owned())
        })
    } else {
        None
    };
    let token = header_token.or(query_token.as_deref()).unwrap_or("");
    let mut delegation = None;
    let identity = if token.starts_with("mg1.") && !local && auth.share_devices.is_some() {
        if let Some(store) = &auth.share_devices {
            delegation = crate::groups::resolve(store, token).await;
        }
        delegation.as_ref().map(|d| Principal {
            id: Some(d.user.id.clone()),
            name: d.user.name.clone(),
            permissions: Some(d.user.permissions),
            access: DeviceAccess::Shared,
        })
    } else {
        auth.resolve(token)
    };
    let delegation = delegation.map(|session| (session, crate::groups::Watch(token.to_owned())));
    if let Some(Principal {
        id: device_id,
        name: device_name,
        mut permissions,
        access,
    }) = identity
    {
        let host =
            matches!(access, DeviceAccess::Host) && delegation.is_none() && device_id.is_some();
        if local_only && !host {
            return forbidden();
        }
        if host {
            permissions = Some(DevicePermissions::all());
            // Host file access does not turn a paired browser into the physical
            // desktop for personal reading feeds. Keep private lists local.
            if path == "/api/books/sources"
                || public_source_operation(req.method(), path)
                || path == "/api/books/catalog/search"
            {
                req.extensions_mut().insert(AccessScope::Remote);
            } else {
                req.extensions_mut().insert(AccessScope::Local);
            }
        } else {
            if permissions.is_some_and(|p| !device_allows(p, req.method(), path)) {
                return forbidden();
            }
            if let DeviceAccess::Directories { groups } = access {
                if !directory_endpoint(path) {
                    return forbidden();
                }
                let Some(store) = &auth.share_devices else {
                    return forbidden();
                };
                let Ok(roots) = store.authorized_directories(&groups) else {
                    return forbidden();
                };
                if let Some(p) = &mut permissions {
                    p.downloads = false;
                    p.clipboard = false;
                }
                req.extensions_mut().insert(AccessScope::Remote);
                req.extensions_mut()
                    .insert(crate::http::DirectoryView(Arc::new(roots)));
            }
        }
        if let Some((session, watch)) = delegation {
            req.extensions_mut().insert(watch);
            req.extensions_mut().insert(session);
        }
        if let Some(p) = permissions {
            req.extensions_mut().insert(p);
        }
        let name = if device_name.trim().is_empty() {
            if local {
                "本机".to_string()
            } else if device_id.is_some() {
                "授权设备".to_string()
            } else {
                "固定令牌设备".to_string()
            }
        } else {
            device_name
        };
        req.extensions_mut().insert(ClientIdentity {
            device_id,
            name,
            local: local || host,
        });
        let mut response = next.run(req).await;
        // Respect explicit no-store endpoints (including capabilities). Other
        // authenticated device responses must not be reused after revocation.
        if permissions.is_some()
            && !response
                .headers()
                .get(axum::http::header::CACHE_CONTROL)
                .is_some_and(|value| value == "no-store")
        {
            response.headers_mut().insert(
                axum::http::header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            );
        }
        response
    } else if local_only {
        forbidden()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({"code": "unauthorized", "message": "需要有效的访问令牌"})),
        )
            .into_response()
    }
}

pub(crate) fn cors_layer(cors_origins: Vec<String>) -> CorsLayer {
    let origins: Vec<HeaderValue> = cors_origins
        .into_iter()
        .filter_map(|origin| HeaderValue::from_str(&origin).ok())
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([
            CONTENT_DISPOSITION,
            CONTENT_RANGE,
            ACCEPT_RANGES,
            CONTENT_LENGTH,
        ])
        .max_age(Duration::from_secs(3600))
}

/// Determine whether this connection comes from the local machine. Loopback
/// peers can browse the whole local filesystem; every other peer is restricted
/// to configured shared roots. `override_mode` lets tests/CLI force a scope.
pub(crate) async fn inject_access_scope(
    State(override_mode): State<Option<AccessScope>>,
    mut req: Request,
    next: Next,
) -> Response {
    let scope = override_mode.unwrap_or_else(|| {
        req.extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ConnectInfo(addr)| {
                if addr.ip().is_loopback() {
                    AccessScope::Local
                } else {
                    AccessScope::Remote
                }
            })
            .unwrap_or(AccessScope::Remote)
    });
    req.extensions_mut().insert(scope);
    next.run(req).await
}
