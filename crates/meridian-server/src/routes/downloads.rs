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

pub(crate) async fn policy(State(state): State<AppState>) -> ApiResult<DownloadPolicy> {
    Ok(Json(state.service.download_policy().await?))
}
pub(crate) async fn save_policy(
    State(state): State<AppState>,
    ApiJson(policy): ApiJson<DownloadPolicy>,
) -> ApiResult<DownloadPolicy> {
    Ok(Json(state.service.save_download_policy(policy).await?))
}
pub(crate) async fn storage(State(state): State<AppState>) -> ApiResult<TransferStorage> {
    Ok(Json(state.service.transfer_storage(None).await?))
}
pub(crate) async fn clean_storage(State(state): State<AppState>) -> ApiResult<TransferStorage> {
    Ok(Json(state.service.transfer_storage(Some(0)).await?))
}
pub(crate) async fn control(
    State(state): State<AppState>,
    Path((id, action)): Path<(String, String)>,
) -> ApiResult<DownloadTask> {
    Ok(Json(state.service.control_download(&id, &action).await?))
}

pub(crate) async fn refresh_duplicate(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<DuplicateFileRequest>,
) -> ApiResult<serde_json::Value> {
    let id = state.service.refresh_duplicate(body).await?;
    Ok(Json(serde_json::json!({"videoId":id})))
}

pub(crate) async fn replace_duplicate(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<DuplicateFileRequest>,
) -> ApiResult<DownloadTask> {
    Ok(Json(state.service.replace_duplicate(body).await?))
}
