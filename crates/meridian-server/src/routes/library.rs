//! Media library archive endpoint.

use crate::error::{ApiError, ApiQuery, ApiResult};
use crate::http::AppState;
use axum::extract::{Path, State};
use axum::response::Response;
use axum::Json;
use meridian_core::models::*;
use meridian_core::CoreError;
use serde::Deserialize;

#[derive(Deserialize)]
pub(crate) struct LibraryQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    overview: bool,
    #[serde(default)]
    uploader: Option<String>,
    #[serde(default)]
    extractor: Option<String>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    offset: Option<u32>,
}

pub(crate) async fn list_library(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<LibraryQuery>,
) -> ApiResult<LibraryResponse> {
    Ok(Json(
        state
            .service
            .list_library(
                query.q.as_deref(),
                query.uploader.as_deref(),
                query.extractor.as_deref(),
                query.category.as_deref(),
                if query.overview {
                    0
                } else {
                    query.limit.unwrap_or(24).max(1)
                },
                query.offset.unwrap_or(0),
            )
            .await?,
    ))
}

pub(crate) async fn scan_library(State(state): State<AppState>) -> ApiResult<LibraryScanResult> {
    Ok(Json(state.service.scan_library().await?))
}

pub(crate) async fn get_library(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<LibraryItem> {
    let video_id = id
        .trim()
        .parse::<i64>()
        .map_err(|_| ApiError(CoreError::bad_request("无效的资料档案 ID")))?;
    Ok(Json(state.service.get_library_item(video_id).await?))
}

pub(crate) async fn video_thumbnail(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let video_id = id
        .trim()
        .parse::<i64>()
        .map_err(|_| ApiError(CoreError::bad_request("无效的媒体档案 ID")))?;
    let (bytes, content_type) = state.service.video_thumbnail(video_id).await?;
    Ok(crate::routes::files::image_response(bytes, &content_type))
}
