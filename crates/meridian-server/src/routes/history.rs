//! Parse and download history endpoints (offset pagination).

use crate::error::{ApiQuery, ApiResult};
use crate::http::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use meridian_core::models::*;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    offset: Option<u32>,
}

pub(crate) async fn parse_history(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<HistoryQuery>,
) -> ApiResult<ParseHistoryPage> {
    Ok(Json(
        state
            .service
            .parse_history_page(query.limit.unwrap_or(200), query.offset.unwrap_or(0))
            .await?,
    ))
}

pub(crate) async fn clear_parse_history(State(state): State<AppState>) -> ApiResult<Value> {
    let removed = state.service.clear_parse_history().await?;
    Ok(Json(json!({ "removed": removed })))
}

pub(crate) async fn remove_parse_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, crate::error::ApiError> {
    state.service.remove_parse_history(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn download_history(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<HistoryQuery>,
) -> ApiResult<DownloadHistoryPage> {
    Ok(Json(
        state
            .service
            .download_history_page(query.limit.unwrap_or(200), query.offset.unwrap_or(0))
            .await?,
    ))
}

pub(crate) async fn clear_download_history(State(state): State<AppState>) -> ApiResult<Value> {
    let removed = state.service.clear_download_history().await?;
    Ok(Json(json!({ "removed": removed })))
}

pub(crate) async fn remove_download_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, crate::error::ApiError> {
    state.service.remove_download_history(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}
