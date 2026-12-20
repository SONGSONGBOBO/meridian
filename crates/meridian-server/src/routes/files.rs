//! File listing, search, facets, tags and raw file streaming.

use crate::error::{ApiError, ApiJson, ApiQuery, ApiResult, ApiScope};
use crate::http::AppState;
use axum::body::Body;
use axum::extract::State;
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    RANGE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use meridian_core::models::*;
use meridian_core::modules::files::paths::{
    content_type_for, file_kind_from_name, is_previewable,
};
use meridian_core::CoreError;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

#[derive(Deserialize)]
pub(crate) struct FilesQuery {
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
    path: Option<String>,
    q: String,
    #[serde(default)]
    limit: Option<usize>,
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
    path: String,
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
        .list_files_scoped(
            scope,
            &query.path.unwrap_or_default(),
            query.sort.as_deref(),
            query.tag.as_deref(),
            query.author.as_deref(),
        )
        .await?;
    Ok(Json(listing))
}

pub(crate) async fn search_files(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> ApiResult<SearchResponse> {
    let result = state
        .service
        .search_files_scoped(
            scope,
            &query.path.unwrap_or_default(),
            &query.q,
            query.limit.unwrap_or(100),
        )
        .await?;
    Ok(Json(result))
}

pub(crate) async fn file_facets(State(state): State<AppState>) -> ApiResult<FileFacets> {
    Ok(Json(state.service.file_facets().await?))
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

pub(crate) async fn file_thumbnail(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<ThumbQuery>,
) -> Result<Response, ApiError> {
    let (bytes, content_type) = state
        .service
        .file_thumbnail_scoped(scope, &query.path)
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
    let fallback = if fallback.is_empty() { "download" } else { fallback };
    let encoded = utf8_percent_encode(name, NON_ALPHANUMERIC).to_string();
    format!("{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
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
    let total_len = tokio::fs::metadata(&canonical).await?.len();
    let range_header = headers.get(RANGE).and_then(|v| v.to_str().ok());
    let plan = parse_range_header(range_header, total_len);
    let disposition = if inline { "inline" } else { "attachment" };
    let common = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(CONTENT_TYPE, content_type_for(&kind, &name))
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
            let file = tokio::fs::File::open(&canonical).await?;
            let stream = ReaderStream::with_capacity(file, 64 * 1024);
            let response = common(StatusCode::OK)
                .header(CONTENT_LENGTH, total_len.to_string())
                .body(Body::from_stream(stream))
                .map_err(|e| ApiError(CoreError::bad_request(format!("构建响应失败: {e}"))))?;
            Ok(response)
        }
        RangePlan::Partial(start, end) => {
            let length = end - start + 1;
            let mut file = tokio::fs::File::open(&canonical).await?;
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
