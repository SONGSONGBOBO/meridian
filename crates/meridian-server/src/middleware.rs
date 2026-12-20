//! Authentication and CORS middleware for the HTTP API.

use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use meridian_core::models::AccessScope;
use meridian_core::platform::share::ShareDeviceStore;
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

    fn matches(&self, candidate: &str) -> bool {
        let fixed = self
            .token
            .as_deref()
            .map(|expected| constant_time_eq(candidate, expected))
            .unwrap_or(false);
        if fixed {
            return true;
        }
        self.share_devices
            .as_ref()
            .map(|store| store.validate_token(candidate))
            .unwrap_or(false)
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

pub(crate) async fn require_token(
    State(auth): State<AuthState>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if path == "/api/health" || !auth.required() {
        return next.run(req).await;
    }
    let header_token = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .or_else(|| {
            req
            .headers()
            .get("x-meridian-token")
            .and_then(|v| v.to_str().ok())
        });
    let header_ok = header_token
        .map(|token| auth.matches(token))
        .unwrap_or(false);
    // Query tokens are unavoidable for elements that cannot set headers
    // (`<video>`, `<img>`, EventSource), but they leak more readily into proxy
    // logs and browser history. Restrict them to read-only media/event GETs;
    // every API call and all mutations require a header token.
    let is_video_thumb = path.starts_with("/api/videos/") && path.ends_with("/thumb");
    let query_allowed = req.method() == Method::GET
        && (matches!(
            path,
            "/api/files/raw" | "/api/files/thumb" | "/api/events"
        ) || is_video_thumb);
    let query_ok = query_allowed
        && req
            .uri()
            .query()
            .map(|query| {
                url::form_urlencoded::parse(query.as_bytes())
                    .any(|(key, value)| key == "token" && auth.matches(&value))
            })
            .unwrap_or(false);
    if header_ok || query_ok {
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
