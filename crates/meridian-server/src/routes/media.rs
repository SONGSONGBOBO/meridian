use crate::error::{ApiQuery, ApiResult, ApiScope};
#[cfg(feature = "videos")]
use crate::http::AppState;
use crate::http::FileState;
#[cfg(feature = "videos")]
use axum::extract::State;
use axum::Json;
use meridian_core::models::FileListing;
#[cfg(feature = "videos")]
use meridian_core::models::{LibraryFilter, LibraryResponse};
use serde::Deserialize;

#[cfg(feature = "videos")]
#[derive(Deserialize)]
pub(crate) struct VideosQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    offset: u32,
}

#[derive(Deserialize)]
pub(crate) struct FolderQuery {
    #[serde(default)]
    path: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    around: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

#[cfg(feature = "videos")]
pub(crate) async fn list_videos(
    State(state): State<AppState>,
    ApiQuery(query): ApiQuery<VideosQuery>,
) -> ApiResult<LibraryResponse> {
    let limit = query.limit.unwrap_or(24).clamp(1, 100);
    Ok(Json(
        state
            .service
            .library_snapshot_filtered(
                LibraryFilter {
                    q: query.q.as_deref(),
                    category: Some("video"),
                    playable_only: true,
                    ..Default::default()
                },
                limit,
                query.offset,
            )
            .await?,
    ))
}

pub(crate) async fn list_folder(
    FileState(state): FileState,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<FolderQuery>,
) -> ApiResult<FileListing> {
    let limit = query.limit.unwrap_or(60).clamp(1, 200);
    Ok(Json(
        state
            .service
            .list_media_folder_page(
                scope,
                &query.path,
                query.kind.as_deref().unwrap_or("video"),
                query.around.as_deref(),
                limit,
                query.offset,
            )
            .await?,
    ))
}
