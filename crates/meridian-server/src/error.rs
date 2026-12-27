//! HTTP error mapping and extractor wrappers that keep the JSON error envelope.

use axum::extract::{FromRequest, FromRequestParts, Query, Request};
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use meridian_core::models::AccessScope;
#[cfg(feature = "clipboard")]
use meridian_core::models::ClientIdentity;
use meridian_core::CoreError;
use serde::de::DeserializeOwned;
use serde_json::json;
use std::convert::Infallible;

pub(crate) struct ApiError(pub(crate) CoreError);

impl From<CoreError> for ApiError {
    fn from(value: CoreError) -> Self {
        Self(value)
    }
}

impl From<std::io::Error> for ApiError {
    fn from(value: std::io::Error) -> Self {
        Self(CoreError::Io(value))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self.0 {
            CoreError::BadRequest(_) => StatusCode::BAD_REQUEST,
            CoreError::NotFound(_) => StatusCode::NOT_FOUND,
            CoreError::Conflict(_) | CoreError::Duplicate(_) => StatusCode::CONFLICT,
            CoreError::Forbidden(_) => StatusCode::FORBIDDEN,
            CoreError::ToolUnavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            CoreError::Io(_) | CoreError::Database(_) | CoreError::Json(_) => {
                tracing::error!(error = %self.0, "internal API error");
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        // Internal errors can contain SQL, local paths or OS details. Keep those
        // in the server log; clients receive a stable actionable envelope.
        if matches!(
            &self.0,
            CoreError::Io(_) | CoreError::Database(_) | CoreError::Json(_)
        ) {
            return (
                status,
                Json(json!({
                    "code": "internal_error",
                    "message": "服务器内部错误，请稍后重试",
                    "details": null,
                })),
            )
                .into_response();
        }
        let details = match &self.0 {
            CoreError::Duplicate(report) => serde_json::to_value(report.as_ref()).ok(),
            _ => None,
        };
        let body = json!({
            "code": self.0.code(),
            "message": self.0.to_string(),
            "details": details,
        });
        (status, Json(body)).into_response()
    }
}

pub(crate) type ApiResult<T> = Result<Json<T>, ApiError>;

/// Request access scope injected by the access-scope middleware. Missing
/// extensions default to the safest `Remote` scope.
pub(crate) struct ApiScope(pub(crate) AccessScope);

impl<S> FromRequestParts<S> for ApiScope
where
    S: Send + Sync,
{
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<AccessScope>()
                .copied()
                .unwrap_or(AccessScope::Remote),
        ))
    }
}

/// Authenticated caller identity injected by the auth middleware. Falls back
/// to a conservative remote identity when invoked outside the middleware.
#[cfg(feature = "clipboard")]
pub(crate) struct ApiClient(pub(crate) ClientIdentity);

#[cfg(feature = "clipboard")]
impl<S> FromRequestParts<S> for ApiClient
where
    S: Send + Sync,
{
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ClientIdentity>()
                .cloned()
                .unwrap_or_default(),
        ))
    }
}

/// Axum's default extractor rejections are plain-text `400`/`422` responses.
/// The public API promises a JSON error envelope for every failure, so adapt
/// both query and JSON extraction failures into `ApiError`.
pub(crate) struct ApiQuery<T>(pub(crate) T);

impl<S, T> FromRequestParts<S> for ApiQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        Query::<T>::from_request_parts(parts, state)
            .await
            .map(|Query(value)| ApiQuery(value))
            .map_err(|rejection| {
                ApiError(CoreError::bad_request(format!(
                    "查询参数无效：{}",
                    rejection.body_text()
                )))
            })
    }
}

pub(crate) struct ApiJson<T>(pub(crate) T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(req, state)
            .await
            .map(|Json(value)| ApiJson(value))
            .map_err(|rejection| {
                ApiError(CoreError::bad_request(format!(
                    "请求体无效：{}",
                    rejection.body_text()
                )))
            })
    }
}
