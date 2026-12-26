//! Parse queue endpoints.

use crate::error::{ApiJson, ApiResult};
use crate::http::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use meridian_core::models::*;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub(crate) struct EnqueueBody {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    urls: Vec<String>,
}

pub(crate) async fn list_parses(State(state): State<AppState>) -> ApiResult<ParseList> {
    Ok(Json(state.service.list_parse_items().await?))
}

pub(crate) async fn enqueue_parses(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<EnqueueBody>,
) -> ApiResult<Vec<ParseItem>> {
    let mut urls = body.urls;
    if let Some(url) = body.url {
        urls.push(url);
    }
    Ok(Json(state.service.enqueue_parses(&urls).await?))
}

pub(crate) async fn attempts(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Vec<ParseAttempt>> {
    Ok(Json(state.service.parse_attempts(&id).await?))
}

pub(crate) async fn retry_parse(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<ParseItem> {
    Ok(Json(state.service.retry_parse(&id).await?))
}

pub(crate) async fn cancel_parse(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<ParseItem> {
    Ok(Json(state.service.cancel_parse(&id).await?))
}

pub(crate) async fn remove_parse(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, crate::error::ApiError> {
    state.service.remove_parse(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn clear_finished_parses(State(state): State<AppState>) -> ApiResult<Value> {
    let removed = state.service.clear_finished_parses().await?;
    Ok(Json(json!({ "removed": removed })))
}
