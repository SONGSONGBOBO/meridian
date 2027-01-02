//! Embedded frontend assets and SPA fallback.

use axum::body::Body;
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rust_embed::RustEmbed;
use serde_json::json;

include!(concat!(env!("OUT_DIR"), "/web_assets.rs"));

const APP_CSP: &str = "default-src 'self'; img-src 'self' data: blob: https: http:; \
    media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; \
    connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'self'; \
    form-action 'self'; frame-ancestors 'none'";

fn asset_response(path: &str, is_index: bool) -> Response {
    let Some(asset) = WebAssets::get(path) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };
    let mime = mime_guess::from_path(path)
        .first_or_octet_stream()
        .to_string();
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, mime)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header("referrer-policy", "no-referrer");
    if is_index {
        builder = builder
            .header(CACHE_CONTROL, "no-cache")
            .header(CONTENT_SECURITY_POLICY, APP_CSP);
    } else {
        builder = builder.header(CACHE_CONTROL, "public, max-age=31536000, immutable");
    }
    builder
        .body(Body::from(asset.data.into_owned()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(crate) async fn static_handler(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, "Method not allowed").into_response();
    }
    let path = uri.path().trim_start_matches('/');
    if path == "api" || path.starts_with("api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"code": "not_found", "message": "接口不存在"})),
        )
            .into_response();
    }
    #[cfg(feature = "books")]
    if matches!(
        path,
        "books/offline/" | "books/offline" | "books/offline/index.html"
    ) {
        return asset_response("books/offline/index.html", true);
    }
    #[cfg(feature = "books")]
    if path == "books/offline/sw.js" {
        return asset_response(path, true);
    }
    if path.is_empty() || path == "index.html" {
        return asset_response("index.html", true);
    }
    if WebAssets::get(path).is_some() {
        return asset_response(path, false);
    }
    // SPA fallback: paths without a file extension are client-side routes.
    let last = path.rsplit('/').next().unwrap_or("");
    if last.contains('.') {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    asset_response("index.html", true)
}
