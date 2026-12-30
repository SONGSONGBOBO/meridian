//! File listing, search, facets, tags and raw file streaming.

use crate::error::{ApiError, ApiJson, ApiQuery, ApiResult, ApiScope};
use crate::http::AppState;
use axum::body::Body;
use axum::extract::{FromRequestParts, Path, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    RANGE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use futures_util::TryStreamExt;
use meridian_core::models::*;
use meridian_core::modules::files::paths::{content_type_for, file_kind_from_name, is_previewable};
use meridian_core::modules::files::uploads::{UploadCaller, UploadSpec, UploadStatus};
use meridian_core::CoreError;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;
use tokio_util::io::StreamReader;
use uuid::Uuid;

#[derive(Deserialize)]
pub(crate) struct FilesQuery {
    around: Option<String>,
    #[serde(default)]
    refresh: bool,
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    navigation: bool,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    author: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct SearchQuery {
    #[serde(default)]
    refresh: bool,
    #[serde(default)]
    path: Option<String>,
    q: String,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    global: bool,
}

#[derive(Deserialize)]
pub(crate) struct RawQuery {
    path: String,
    #[serde(default)]
    download: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct TagBody {
    path: String,
    name: String,
}

#[derive(Deserialize)]
pub(crate) struct ThumbQuery {
    size: Option<u32>,
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct FileDeleteQuery {
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct FileTextQuery {
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct UploadQuery {
    #[serde(default)]
    path: Option<String>,
    name: String,
    #[serde(default)]
    overwrite: Option<String>,
}

pub(crate) fn image_response(bytes: Vec<u8>, content_type: &str) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header(CACHE_CONTROL, "private, max-age=86400")
        .header(CONTENT_LENGTH, bytes.len())
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

pub(crate) async fn list_files(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<FilesQuery>,
) -> ApiResult<FileListing> {
    let listing = state
        .service
        .list_files_page(
            scope,
            &query.path.unwrap_or_default(),
            query.sort.as_deref(),
            query.tag.as_deref(),
            query.author.as_deref(),
            meridian_core::modules::files::listing::FilePage {
                around: query.around,
                refresh: query.refresh,
                limit: query.limit,
                offset: query.offset,
                navigation: query.navigation,
            },
        )
        .await?;
    Ok(Json(listing))
}

pub(crate) async fn search_files(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> ApiResult<SearchResponse> {
    if query.refresh {
        state.service.refresh_file_cache();
    }
    let options = SearchOptions {
        path: query.path.unwrap_or_default(),
        query: query.q,
        limit: query.limit.unwrap_or(100),
        engine: query.engine.unwrap_or_else(|| "auto".to_string()),
        kind: query.kind.unwrap_or_default(),
        global: query.global,
    };
    let result = state
        .service
        .search_files_with_engine(scope, options)
        .await?;
    Ok(Json(result))
}

pub(crate) async fn search_index_status(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<FileIndexStatus> {
    if scope != AccessScope::Local {
        return Err(CoreError::forbidden("文件索引仅限本机管理").into());
    }
    Ok(Json(state.service.file_index_status().await?))
}

pub(crate) async fn search_index_command(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(cmd): ApiJson<FileIndexCommand>,
) -> ApiResult<FileIndexStatus> {
    if scope != AccessScope::Local {
        return Err(CoreError::forbidden("文件索引仅限本机管理").into());
    }
    Ok(Json(state.service.file_index_command(cmd).await?))
}

pub(crate) async fn search_index_cover_cache(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<CoverCacheStats> {
    if scope != AccessScope::Local {
        return Err(CoreError::forbidden("封面缓存统计仅限本机使用").into());
    }
    Ok(Json(state.service.cover_cache_stats().await?))
}

pub(crate) async fn file_facets(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
) -> ApiResult<FileFacets> {
    Ok(Json(state.service.file_facets_scoped(scope).await?))
}

pub(crate) async fn add_file_tag(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<TagBody>,
) -> ApiResult<FileTagsResponse> {
    Ok(Json(
        state
            .service
            .add_file_tag_scoped(scope, &body.path, &body.name)
            .await?,
    ))
}

pub(crate) async fn remove_file_tag(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<TagBody>,
) -> ApiResult<FileTagsResponse> {
    Ok(Json(
        state
            .service
            .remove_file_tag_scoped(scope, &body.path, &body.name)
            .await?,
    ))
}

pub(crate) async fn create_folder(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<FileMkdirRequest>,
) -> ApiResult<FileWriteResponse> {
    Ok(Json(
        state
            .service
            .create_folder_scoped(scope, &body.path, &body.name)
            .await?,
    ))
}

pub(crate) async fn upload_file(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<FileWriteResponse> {
    use meridian_core::modules::files::manage::MAX_UPLOAD_BYTES;
    if headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .is_some_and(|len| len > MAX_UPLOAD_BYTES as u64)
    {
        return Err(CoreError::bad_request(format!(
            "文件超过 {} MiB 上限",
            MAX_UPLOAD_BYTES / 1048576
        ))
        .into());
    }
    let overwrite = query
        .overwrite
        .as_deref()
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    Ok(Json(
        state
            .service
            .upload_stream_scoped(
                scope,
                &query.path.unwrap_or_default(),
                &query.name,
                overwrite,
                StreamReader::new(body.into_data_stream().map_err(std::io::Error::other)),
            )
            .await?,
    ))
}

pub(crate) async fn read_text_file(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<FileTextQuery>,
) -> ApiResult<FileTextContent> {
    Ok(Json(
        state
            .service
            .read_text_file_scoped(scope, &query.path)
            .await?,
    ))
}

pub(crate) async fn write_text_file(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<FileTextWriteRequest>,
) -> ApiResult<FileWriteResponse> {
    Ok(Json(
        state.service.write_text_file_scoped(scope, body).await?,
    ))
}

pub(crate) async fn rename_entry(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(body): ApiJson<FileRenameRequest>,
) -> ApiResult<FileWriteResponse> {
    Ok(Json(
        state
            .service
            .rename_entry_scoped(scope, &body.path, &body.new_name)
            .await?,
    ))
}

pub(crate) async fn delete_entry(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<FileDeleteQuery>,
) -> ApiResult<FileDeleteResponse> {
    Ok(Json(
        state
            .service
            .delete_entry_scoped(scope, &query.path)
            .await?,
    ))
}

pub(crate) async fn file_thumbnail(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<ThumbQuery>,
) -> Result<Response, ApiError> {
    let (bytes, content_type) = state
        .service
        .thumbnail_for_size(scope, &query.path, query.size.unwrap_or(480))
        .await?;
    Ok(image_response(bytes, &content_type))
}

pub(crate) enum RangePlan {
    Full,
    Partial(u64, u64),
    Invalid,
}

pub(crate) fn parse_range_header(value: Option<&str>, len: u64) -> RangePlan {
    let Some(value) = value else {
        return RangePlan::Full;
    };
    let value = value.trim();
    let Some(spec) = value.strip_prefix("bytes=") else {
        return RangePlan::Invalid;
    };
    if spec.contains(',') {
        // Multiple ranges are not needed by the UI; refuse rather than mislabel.
        return RangePlan::Invalid;
    }
    let Some((start_raw, end_raw)) = spec.trim().split_once('-') else {
        return RangePlan::Invalid;
    };
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() {
        let Ok(suffix) = end_raw.parse::<u64>() else {
            return RangePlan::Invalid;
        };
        if suffix == 0 || len == 0 {
            return RangePlan::Invalid;
        }
        let start = len.saturating_sub(suffix);
        return RangePlan::Partial(start, len - 1);
    }
    let Ok(start) = start_raw.parse::<u64>() else {
        return RangePlan::Invalid;
    };
    if start >= len {
        return RangePlan::Invalid;
    }
    let end = if end_raw.is_empty() {
        len - 1
    } else {
        let Ok(end) = end_raw.parse::<u64>() else {
            return RangePlan::Invalid;
        };
        if end < start {
            return RangePlan::Invalid;
        }
        end.min(len - 1)
    };
    RangePlan::Partial(start, end)
}

pub(crate) fn content_disposition(disposition: &str, name: &str) -> String {
    let fallback: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let fallback = fallback.trim().trim_matches('.');
    let fallback = if fallback.is_empty() {
        "download"
    } else {
        fallback
    };
    let encoded = utf8_percent_encode(name, NON_ALPHANUMERIC).to_string();
    format!("{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}

/// Stat one selected item, never walk the directory or run a probe for every card.
/// Even conventional sidecar names must pass the same root checks as the video.
pub(crate) async fn media_info(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<RawQuery>,
) -> ApiResult<serde_json::Value> {
    let (logical, canonical) = state
        .service
        .resolve_file_for_read_scoped(scope, &query.path)
        .await?;
    let meta = tokio::fs::metadata(&canonical)
        .await
        .map_err(CoreError::Io)?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    let mut subtitles = Vec::new();
    if file_kind_from_name(&logical) == "video" {
        if let Some((stem, _)) = logical.rsplit_once('.') {
            for suffix in [
                "srt",
                "vtt",
                "zh.srt",
                "zh.vtt",
                "en.srt",
                "en.vtt",
                "zh-CN.srt",
                "zh-TW.srt",
            ] {
                let path = format!("{stem}.{suffix}");
                if let Ok((name, sidecar)) = state
                    .service
                    .resolve_file_for_read_scoped(scope, &path)
                    .await
                {
                    if tokio::fs::metadata(sidecar)
                        .await
                        .is_ok_and(|m| m.len() <= 4 * 1024 * 1024)
                    {
                        subtitles.push(name);
                    }
                }
            }
        }
    }
    Ok(Json(
        serde_json::json!({"path":logical,"size":meta.len(),"modifiedAt":modified,"subtitles":subtitles}),
    ))
}

pub(crate) async fn raw_file(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<RawQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (_norm, canonical) = state
        .service
        .resolve_file_for_read_scoped(scope, &query.path)
        .await?;
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let kind = file_kind_from_name(&name);
    let force_download = query
        .download
        .as_deref()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let inline = is_previewable(&kind) && !force_download;
    let mime = content_type_for(&kind, &name);
    stream_file(canonical, name, mime, inline, headers).await
}

pub(super) async fn stream_file(
    canonical: std::path::PathBuf,
    name: String,
    mime: &str,
    inline: bool,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    stream_open_file(
        tokio::fs::File::open(canonical).await?,
        name,
        mime,
        inline,
        headers,
    )
    .await
}

pub(crate) async fn stream_open_file(
    mut file: tokio::fs::File,
    name: String,
    mime: &str,
    inline: bool,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let total_len = file.metadata().await?.len();
    let range_header = headers.get(RANGE).and_then(|v| v.to_str().ok());
    let plan = parse_range_header(range_header, total_len);
    let disposition = if inline { "inline" } else { "attachment" };
    let common = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, mime)
            .header(ACCEPT_RANGES, "bytes")
            .header(CONTENT_DISPOSITION, content_disposition(disposition, &name))
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(CACHE_CONTROL, "private, no-cache")
    };
    match plan {
        RangePlan::Invalid => {
            let mut response = common(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{total_len}"))
                .body(Body::empty())
                .map_err(|e| ApiError(CoreError::bad_request(format!("构建响应失败: {e}"))))?;
            response.headers_mut().remove(CONTENT_DISPOSITION);
            Ok(response)
        }
        RangePlan::Full => {
            let stream = ReaderStream::with_capacity(file, 64 * 1024);
            let response = common(StatusCode::OK)
                .header(CONTENT_LENGTH, total_len.to_string())
                .body(Body::from_stream(stream))
                .map_err(|e| ApiError(CoreError::bad_request(format!("构建响应失败: {e}"))))?;
            Ok(response)
        }
        RangePlan::Partial(start, end) => {
            let length = end - start + 1;
            file.seek(std::io::SeekFrom::Start(start)).await?;
            let limited = file.take(length);
            let stream = ReaderStream::with_capacity(limited, 64 * 1024);
            let response = common(StatusCode::PARTIAL_CONTENT)
                .header(CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"))
                .header(CONTENT_LENGTH, length.to_string())
                .body(Body::from_stream(stream))
                .map_err(|e| ApiError(CoreError::bad_request(format!("构建响应失败: {e}"))))?;
            Ok(response)
        }
    }
}

#[cfg(any(feature = "downloads", feature = "library"))]
pub(crate) async fn video_thumbnail(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Response, ApiError> {
    let video_id = id
        .trim()
        .parse::<i64>()
        .map_err(|_| ApiError(CoreError::bad_request("无效的媒体档案 ID")))?;
    let (bytes, content_type) = state.service.video_thumbnail(video_id).await?;
    Ok(crate::routes::files::image_response(bytes, &content_type))
}

// Resolve the owner from the authenticated session, never from request JSON.
pub(crate) struct Owner(UploadCaller);
impl<S: Send + Sync> FromRequestParts<S> for Owner {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let client = parts
            .extensions
            .get::<ClientIdentity>()
            .ok_or_else(|| CoreError::forbidden("无法确定上传设备"))?;
        Ok(Self(UploadCaller {
            scope: parts
                .extensions
                .get::<AccessScope>()
                .copied()
                .unwrap_or(AccessScope::Remote),
            device: client.device_id.clone(),
            peer: parts
                .extensions
                .get::<crate::groups::Delegation>()
                .map(|d| d.peer.clone()),
        }))
    }
}

#[derive(Deserialize)]
pub(crate) struct ChunkQuery {
    offset: u64,
}

fn upload_id(id: &str) -> Result<Uuid, CoreError> {
    Uuid::parse_str(id).map_err(|_| CoreError::bad_request("无效的上传编号"))
}

pub(crate) async fn start_upload(
    State(state): State<AppState>,
    Owner(owner): Owner,
    ApiJson(spec): ApiJson<UploadSpec>,
) -> ApiResult<UploadStatus> {
    Ok(Json(state.service.start_upload(owner, spec).await?))
}

pub(crate) async fn upload_chunk(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
    ApiQuery(query): ApiQuery<ChunkQuery>,
    body: Body,
) -> ApiResult<UploadStatus> {
    let body = StreamReader::new(body.into_data_stream().map_err(std::io::Error::other));
    Ok(Json(
        state
            .service
            .upload_chunk(owner, upload_id(&id)?, query.offset, body)
            .await?,
    ))
}

pub(crate) async fn finish_upload(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
) -> ApiResult<FileWriteResponse> {
    Ok(Json(
        state.service.finish_upload(owner, upload_id(&id)?).await?,
    ))
}

pub(crate) async fn cancel_upload(
    State(state): State<AppState>,
    Owner(owner): Owner,
    Path(id): Path<String>,
) -> ApiResult<()> {
    state.service.cancel_upload(owner, upload_id(&id)?).await?;
    Ok(Json(()))
}
