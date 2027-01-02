use super::{bad, local, network, Music, Result};
use crate::{
    error::{ApiError, ApiQuery, ApiResult},
    http::AppState,
    routes::files,
};
use axum::{
    body::{Body, Bytes},
    extract::{Extension, State},
    http::{header::*, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use meridian_core::{
    models::ClientIdentity,
    modules::{
        files::content_type_for,
        music::{thumbnail, Track},
    },
    platform::share::DevicePermissions,
    CoreError,
};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize)]
pub(super) struct Media {
    w: String,
    source: String,
    id: String,
    v: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    size: u32,
}
fn local_id(s: &str) -> Result<i64> {
    s.parse().map_err(|_| bad("无效的歌曲编号"))
}
fn version<'a>(state: &AppState, p: &'a Media) -> Result<&'a str> {
    if p.w != state.service.workspace_id() || p.v.is_empty() || p.id.len() > 256 {
        return Err(CoreError::conflict("当前音乐会话已变更，请重新加载"));
    }
    Ok(&p.v)
}
pub(super) async fn lyrics(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    ApiQuery(p): ApiQuery<Media>,
) -> ApiResult<serde_json::Value> {
    let v = version(&state, &p)?;
    let text = if p.source == "host" {
        let (_, file) = state.service.music_file(local_id(&p.id)?, Some(v)).await?;
        let _slot = m
            .art_slots
            .acquire()
            .await
            .map_err(|_| bad("服务正在停止"))?;
        state.service.music_lyrics(file).await?
    } else {
        let src = m
            .source(&state.service, &p.source, local(&who), Some(v))
            .await?;
        m.lyrics(&src, &p.id).await?
    };
    Ok(Json(serde_json::json!({"text":text})))
}

pub(super) fn audio_type(headers: &HeaderMap) -> Result<(&'static str, &'static str)> {
    let value = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    Ok(match value.as_str() {
        "audio/mpeg" | "audio/mp3" | "audio/x-mpeg" => ("audio/mpeg", "mp3"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => ("audio/mp4", "m4a"),
        "audio/aac" | "audio/aacp" => ("audio/aac", "aac"),
        "audio/wav" | "audio/wave" | "audio/vnd.wave" | "audio/x-wav" => ("audio/wav", "wav"),
        "audio/aiff" | "audio/x-aiff" => ("audio/aiff", "aiff"),
        "audio/ogg" | "application/ogg" | "audio/opus" => ("audio/ogg", "ogg"),
        "audio/flac" | "audio/x-flac" => ("audio/flac", "flac"),
        "audio/x-ms-wma" => ("audio/x-ms-wma", "wma"),
        "application/octet-stream" | "binary/octet-stream" => ("application/octet-stream", "bin"),
        _ => return Err(bad("音乐源没有返回受支持的音频，请检查授权和曲目状态")),
    })
}

pub(super) fn name(t: &Track, ext: &str) -> String {
    let s = if t.song.artist.is_empty() {
        t.song.title.clone()
    } else {
        format!("{} - {}", t.song.artist, t.song.title)
    };
    let safe = s
        .chars()
        .filter(|c| !c.is_control() && !"\\/:*?\"<>|".contains(*c))
        .take(54)
        .collect::<String>();
    let safe = safe.trim_matches([' ', '.']);
    format!("{}.{}", if safe.is_empty() { "音乐" } else { safe }, ext)
}

impl Music {
    async fn picture<F, Fut>(&self, key: String, load: F) -> Result<Response>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Vec<u8>>>,
    {
        let cached = self
            .artwork
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, b)| b.clone());
        let value = match cached {
            Some(b) => b,
            None => {
                let _slot = self
                    .art_slots
                    .acquire()
                    .await
                    .map_err(|_| bad("服务已停止"))?;
                let value = match load().await {
                    Ok(data) => Some(Bytes::from(data)),
                    Err(CoreError::NotFound(_)) => None,
                    Err(e) => return Err(e),
                };
                let mut cache = self.artwork.lock().unwrap_or_else(|e| e.into_inner());
                cache.push_back((key, value.clone()));
                while cache.len() > 240
                    || cache
                        .iter()
                        .filter_map(|(_, b)| b.as_ref().map(Bytes::len))
                        .sum::<usize>()
                        > 12 * 1024 * 1024
                {
                    cache.pop_front();
                }
                value
            }
        };
        Ok(match value {
            Some(bytes) => (
                [
                    (CONTENT_TYPE, "image/jpeg"),
                    (CACHE_CONTROL, "private, max-age=120"),
                    (X_CONTENT_TYPE_OPTIONS, "nosniff"),
                ],
                bytes,
            )
                .into_response(),
            None => StatusCode::NO_CONTENT.into_response(),
        })
    }
}

pub(super) async fn media(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    perms: Option<Extension<DevicePermissions>>,
    ApiQuery(p): ApiQuery<Media>,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let v = version(&state, &p)?;
    let download = p.kind == "download";
    let cover = p.kind == "cover";
    if !matches!(p.kind.as_str(), "audio" | "cover" | "download" | "") {
        return Err(ApiError(bad("无效的媒体请求")));
    }
    if download && (!cfg!(feature = "downloads") || perms.is_some_and(|x| !x.0.downloads)) {
        return Err(ApiError(CoreError::forbidden("未启用音乐下载权限")));
    }
    let size = if p.size > 160 { 640 } else { 144 };
    let key = format!("{}:{v}:{}:{size}", p.source, p.id);
    if p.source == "host" {
        let (_, file) = state.service.music_file(local_id(&p.id)?, Some(v)).await?;
        if cover {
            return Ok(m
                .picture(key, || state.service.music_art(file, size))
                .await?);
        }
        let filename = file
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let mime = content_type_for("audio", &filename);
        return files::stream_file(file, filename, mime, !download, headers).await;
    }
    let src = m
        .source(&state.service, &p.source, local(&who), Some(v))
        .await?;
    if cover {
        return Ok(m
            .picture(key, || async {
                let mut url = m
                    .resolve(&src, &p.id, super::provider::Lookup::Browse)
                    .await?
                    .picture
                    .ok_or_else(|| CoreError::not_found("没有封面"))?;
                if src.config.kind == "subsonic" {
                    url.query_pairs_mut().append_pair("size", &size.to_string());
                }
                let r = network::get(&m.client()?, url, src.jamendo(), None, None).await?;
                let content = network::bounded(r, 10 * 1024 * 1024).await?;
                tokio::task::spawn_blocking(move || thumbnail(&content, size))
                    .await
                    .map_err(|_| bad("封面处理错误"))?
            })
            .await?);
    }
    let e = m
        .resolve(
            &src,
            &p.id,
            if download {
                super::provider::Lookup::Original
            } else {
                super::provider::Lookup::Play
            },
        )
        .await?;
    let url = if download { e.download } else { e.stream }
        .ok_or_else(|| CoreError::forbidden("该版本未提供相关权限"))?;
    let range = headers.get(RANGE).and_then(|v| v.to_str().ok());
    if range.is_some_and(|v| {
        v.len() > 64
            || matches!(
                files::parse_range_header(Some(v), u64::MAX),
                files::RangePlan::Invalid
            )
    }) {
        return Ok(StatusCode::RANGE_NOT_SATISFIABLE.into_response());
    }
    let upstream = network::get(&m.client()?, url, src.jamendo(), range, None).await?;
    if upstream.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(upstream.status().into_response());
    }
    let (mime, ext) = audio_type(upstream.headers())?;
    let mut builder = Response::builder()
        .status(upstream.status())
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, "private, no-store")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            CONTENT_DISPOSITION,
            files::content_disposition(
                if download { "attachment" } else { "inline" },
                &name(&e.row, ext),
            ),
        );
    for key in [ACCEPT_RANGES, CONTENT_RANGE, CONTENT_LENGTH] {
        if let Some(val) = upstream.headers().get(&key) {
            builder = builder.header(key, val)
        }
    }
    // No upstream cookies, auth headers, redirects, or signed URLs reach the client.
    builder
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(|_| ApiError(bad("无法开始播放")))
}
