//! Download queue and duplicate-check endpoints.

use crate::error::{ApiJson, ApiResult};
use crate::http::AppState;
use axum::extract::{Path, State};
use axum::Json;
use meridian_core::models::*;

pub(crate) async fn list_downloads(State(state): State<AppState>) -> ApiResult<DownloadList> {
    Ok(Json(state.service.list_downloads().await?))
}

pub(crate) async fn check_duplicates(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<CheckDuplicatesRequest>,
) -> ApiResult<DuplicateReport> {
    Ok(Json(state.service.check_duplicates(body).await?))
}

pub(crate) async fn start_download(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<StartDownloadRequest>,
) -> ApiResult<DownloadTask> {
    Ok(Json(state.service.start_download(body).await?))
}

pub(crate) async fn cancel_download(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<DownloadTask> {
    Ok(Json(state.service.cancel_download(&id).await?))
}

pub(crate) async fn retry_download(
    State(state): State<AppState>,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<RetryDownloadRequest>,
) -> ApiResult<DownloadTask> {
    Ok(Json(state.service.retry_download(&id, body).await?))
}
