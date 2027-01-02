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
use meridian_core::platform::share::{DevicePermissions, ShareDeviceStore};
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

impl AuthState {
    fn required(&self) -> bool {
        self.token.is_some() || self.share_devices.is_some()
    }

    /// Resolve a request token to an optional authorized device identity.
    /// The fixed token yields `(None, "")`; device tokens yield their device
    /// id and display name.
    fn resolve(
        &self,
        candidate: &str,
    ) -> Option<(Option<String>, String, Option<DevicePermissions>)> {
        let fixed = self
            .token
            .as_deref()
            .map(|expected| constant_time_eq(candidate, expected))
            .unwrap_or(false);
        if fixed {
            return Some((None, String::new(), None));
        }
        self.share_devices
            .as_ref()
            .and_then(|store| store.validate_and_touch_device(candidate))
            // This listener has no directory-scoped file view. Never promote an
            // existing restricted device to a full-share identity.
            .filter(|device| !device.access.restricted())
            .map(|device| (Some(device.id), device.name, Some(device.permissions)))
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

fn device_allows(permissions: DevicePermissions, method: &Method, path: &str) -> bool {
    if path.starts_with("/api/live/") {
        return (method == Method::POST && matches!(path, "/api/live/play" | "/api/live/stop"))
            || (matches!(*method, Method::GET | Method::HEAD)
                && (matches!(path, "/api/live/catalog" | "/api/live/guide")
                    || path.starts_with("/api/live/logo/")));
    }
    if path.starts_with("/api/books/sources/") {
        return method == Method::POST && (path.ends_with("/search") || path.ends_with("/preview"));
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
        || path.starts_with("/api/live/")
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
    let local_only = !local
        && (path.starts_with("/api/tools/")
            || (path.starts_with("/api/books/sources/")
                && !path.ends_with("/search")
                && !path.ends_with("/preview"))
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
    if local_only {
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
            || (cfg!(feature = "videos") && path.starts_with("/api/live/logo/")));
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
        delegation.as_ref().map(|d| {
            (
                Some(d.user.id.clone()),
                d.user.name.clone(),
                Some(d.user.permissions),
            )
        })
    } else {
        auth.resolve(token)
    };
    if let Some((device_id, device_name, permissions)) = identity {
        if permissions.is_some_and(|p| !device_allows(p, req.method(), path)) {
            return forbidden();
        }
        if let Some(session) = delegation {
            let grant = token.to_owned();
            req.extensions_mut().insert(crate::groups::Watch(grant));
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
            local,
        });
        next.run(req).await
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
