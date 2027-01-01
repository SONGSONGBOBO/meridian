use crate::error::ApiError;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use meridian_core::CoreError;
use serde_json::json;

#[derive(Debug)]
pub(super) enum VisionError {
    Core(CoreError),
    Http {
        status: StatusCode,
        code: &'static str,
        message: String,
    },
}

impl VisionError {
    pub(super) fn bad_request(message: impl Into<String>) -> Self {
        Self::Core(CoreError::bad_request(message))
    }

    pub(super) fn not_found(message: impl Into<String>) -> Self {
        Self::Core(CoreError::not_found(message))
    }

    pub(super) fn forbidden(message: impl Into<String>) -> Self {
        Self::Core(CoreError::forbidden(message))
    }

    pub(super) fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::CONFLICT,
            code,
            message: message.into(),
        }
    }

    pub(super) fn payload_too_large(message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "payload_too_large",
            message: message.into(),
        }
    }

    pub(super) fn internal(message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal_error",
            message: message.into(),
        }
    }
}

impl From<CoreError> for VisionError {
    fn from(value: CoreError) -> Self {
        Self::Core(value)
    }
}

impl From<ApiError> for VisionError {
    fn from(value: ApiError) -> Self {
        Self::Core(value.0)
    }
}

impl From<std::io::Error> for VisionError {
    fn from(value: std::io::Error) -> Self {
        Self::Core(CoreError::Io(value))
    }
}

impl From<serde_json::Error> for VisionError {
    fn from(value: serde_json::Error) -> Self {
        Self::Core(CoreError::Json(value))
    }
}

impl IntoResponse for VisionError {
    fn into_response(self) -> Response {
        match self {
            Self::Core(error) => ApiError(error).into_response(),
            Self::Http {
                status,
                code,
                message,
            } => (
                status,
                Json(json!({
                    "code": code,
                    "message": message,
                    "details": null,
                })),
            )
                .into_response(),
        }
    }
}
