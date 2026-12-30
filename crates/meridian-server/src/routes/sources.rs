//! Local-only media source configuration and index control endpoints.

use crate::error::{ApiJson, ApiResult, ApiScope};
use crate::http::AppState;
use axum::extract::State;
use axum::Json;
use meridian_core::models::{AccessScope, MediaIndexRequest, MediaSourceConfig, MediaSourceStatus};
use meridian_core::CoreError;

fn require_local(scope: AccessScope) -> Result<(), CoreError> {
    if scope == AccessScope::Local {
        Ok(())
    } else {
        Err(CoreError::forbidden("媒体来源与索引控制仅允许在本机访问"))
    }
}

pub(crate) async fn media_source_status(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<MediaSourceStatus> {
    require_local(scope)?;
    Ok(Json(state.service.media_source_status().await?))
}

pub(crate) async fn save_media_sources(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(config): ApiJson<MediaSourceConfig>,
) -> ApiResult<MediaSourceStatus> {
    require_local(scope)?;
    Ok(Json(state.service.save_media_sources(config).await?))
}

pub(crate) async fn media_index_action(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(request): ApiJson<MediaIndexRequest>,
) -> ApiResult<MediaSourceStatus> {
    require_local(scope)?;
    Ok(Json(state.service.media_index_action(request).await?))
}
