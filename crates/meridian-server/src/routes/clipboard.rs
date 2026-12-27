//! Clipboard history and cross-device shared clipboard endpoints.

use crate::error::{ApiClient, ApiError, ApiJson, ApiQuery, ApiResult, ApiScope};
use crate::http::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use meridian_core::models::*;
use serde::Deserialize;

#[derive(Deserialize)]
pub(crate) struct ClipboardQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    offset: u32,
}

pub(crate) async fn list_clipboard(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<ClipboardQuery>,
) -> ApiResult<ClipboardList> {
    Ok(Json(
        state
            .service
            .list_clipboard_page(scope, query.q.as_deref(), query.limit, query.offset)
            .await?,
    ))
}

pub(crate) async fn clipboard_settings(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<ClipboardState> {
    Ok(Json(state.service.clipboard_state(scope).await?))
}

pub(crate) async fn patch_clipboard_settings(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(patch): ApiJson<ClipboardSettingsPatch>,
) -> ApiResult<ClipboardState> {
    Ok(Json(
        state
            .service
            .update_clipboard_settings(scope, patch)
            .await?,
    ))
}

pub(crate) async fn create_clipboard_item(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiClient(client): ApiClient,
    ApiJson(body): ApiJson<ClipboardCreateRequest>,
) -> ApiResult<ClipboardItem> {
    Ok(Json(
        state
            .service
            .create_clipboard_item(scope, &client, body)
            .await?,
    ))
}

pub(crate) async fn update_clipboard_item(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<ClipboardUpdateRequest>,
) -> ApiResult<ClipboardItem> {
    Ok(Json(
        state
            .service
            .update_clipboard_item(scope, &id, body)
            .await?,
    ))
}

pub(crate) async fn delete_clipboard_item(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    state.service.delete_clipboard_item(scope, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn clear_clipboard(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<ClipboardClearResponse> {
    Ok(Json(state.service.clear_clipboard(scope).await?))
}
