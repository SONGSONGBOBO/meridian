//! Resolve one authorised episode at a time. Playback grants are bound to
//! this listener, the device and the exact version of the selected source.
use super::{
    bad, busy,
    catalog::Format,
    gone,
    media::{
        delivery::{self, Delivery},
        net::Net,
        playlist,
    },
    search::{Book, Ref},
    upstream, Result, Service, Vod,
};
use crate::{
    error::{ApiError, ApiJson, ApiResult},
    http::AppState,
};
use axum::{
    body::Body,
    extract::{Extension, Path, State},
    http::{header, HeaderMap},
    response::Response,
    Json,
};
use futures_util::StreamExt;
use meridian_core::models::ClientIdentity;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;

pub(super) struct Session {
    delivered: std::sync::atomic::AtomicBool,
    lane: String,
    feedback: std::sync::atomic::AtomicBool,
    grant: Ref,
    viewer: ClientIdentity,
    auth: Option<String>,
    net: Net,
    data: Delivery,
}
impl Session {
    async fn valid(&self, v: &Vod, state: &AppState) -> bool {
        if crate::sync::access::scope(
            &state.service,
            &self.viewer,
            self.auth.as_deref(),
            self.grant.current(v, &self.viewer),
        )
        .await
        .is_err()
        {
            return false;
        }
        let Some(id) = &self.viewer.device_id else {
            return true;
        };
        let (Some(token), Some(devices)) = (&self.auth, &state.auth.share_devices) else {
            return false;
        };
        if token.starts_with("mg1.") {
            crate::groups::resolve(devices, token)
                .await
                .is_some_and(|g| g.user.id == *id)
        } else {
            devices
                .validate_and_touch_device(token)
                .is_some_and(|user| user.id == *id && !user.access.restricted())
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    id: String,
    index: usize,
    #[serde(default)]
    line: usize,
    #[serde(default)]
    height: u32,
}
struct Playback {
    lane: String,
    grant: Ref,
    net: Net,
    data: Delivery,
}
async fn prepare(v: &Vod, w: &ClientIdentity, book: &Book, input: &Input) -> Result<Playback> {
    let episode = book.episodes.get(input.index).ok_or_else(gone)?;
    let sources = book.current(v, w).await?;
    if episode.lines.is_empty() || input.line >= episode.lines.len() {
        return Err(bad("本集没有可以使用的播放线路"));
    }
    let mut last = bad("当前没有可用线路");
    let count = episode.lines.len();
    for attempt in 0..count {
        let i = (input.line + attempt) % count;
        let line = &episode.lines[i];
        let src = &sources[line.source];
        let remote = src.resolve(&line.url)?;
        let client = src.client()?;
        let fetch = async {
            match line.format {
                Format::Hls => {
                    playlist::load(
                        &client,
                        &remote,
                        if attempt == 0 { input.height } else { 0 },
                    )
                    .await
                }
                Format::Mp4 => delivery::mp4(&client, &remote).await,
                Format::Webm => super::webm::load(&client, &remote).await,
            }
        };
        let begin = std::time::Instant::now();
        let result = timeout(Duration::from_secs(15), fetch).await;
        v.record(
            &book.refs[line.source],
            super::quality::Sample::timed("read", &line.lane, matches!(&result, Ok(Ok(_))), begin),
        )
        .await;
        let mut data = match result {
            Ok(Ok(d)) => d,
            Ok(Err(e)) => {
                if e.0 == "rate" {
                    return Err(upstream(e));
                }
                last = upstream(e);
                continue;
            }
            Err(_) => {
                last = bad("线路连接超时");
                continue;
            }
        };
        let grant = book.refs[line.source].clone();
        grant.current(v, w).await?;
        data.details["line"] = json!(i);
        data.details["attempts"] = json!(attempt + 1);
        if let Some(full) = line.duration {
            data.details["declaredDuration"] = json!(full);
            data.details["preview"] = json!(data.details["duration"]
                .as_f64()
                .is_some_and(|actual| actual + 3.0 < full && actual < full * 0.97));
        }
        return Ok(Playback {
            lane: line.lane.clone(),
            grant,
            net: client,
            data,
        });
    }
    Err(last)
}
async fn resolve(v: &Vod, who: &ClientIdentity, input: &Input) -> Result<Playback> {
    let _permit = v.probes.try_acquire().map_err(|_| busy())?;
    let book = v.series.get(&input.id, Some(who))?;
    timeout(Duration::from_secs(36), prepare(v, who, &book, input))
        .await
        .map_err(|_| bad("检测超时，请尝试其他线路"))?
}

pub(super) async fn probe(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(input): ApiJson<Input>,
) -> ApiResult<Value> {
    Ok(Json(resolve(&v, &w, &input).await?.data.details))
}
pub(super) async fn play(
    State(state): State<AppState>,
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Input>,
) -> ApiResult<Value> {
    let auth = if w.device_id.is_some() {
        let raw = headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(|s| {
                s.strip_prefix("Bearer ")
                    .or_else(|| s.strip_prefix("bearer "))
            })
            .or_else(|| {
                headers
                    .get("x-meridian-token")
                    .and_then(|h| h.to_str().ok())
            })
            .ok_or_else(gone)?;
        Some(raw.to_owned())
    } else {
        None
    };
    let Playback {
        grant,
        net,
        data,
        lane,
    } = resolve(&v, &w, &input).await?;
    let ext = data.extension();
    let mut output = data.details.clone();
    let size = data.retained_bytes();
    let session = Session {
        delivered: std::sync::atomic::AtomicBool::new(false),
        lane,
        feedback: std::sync::atomic::AtomicBool::new(false),
        grant,
        net,
        data,
        viewer: w.clone(),
        auth,
    };
    if !session.valid(&v, &state).await {
        return Err(gone().into());
    }
    let ticket = v.sessions.put(&w, session, size)?;
    output["ticket"] = json!(ticket);
    output["url"] = json!(format!("/api/vod/stream/{ticket}/0.{ext}"));
    Ok(Json(output))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Feedback {
    ticket: String,
    first_frame_ms: u64,
    height: u32,
    width: u32,
    success: bool,
}
pub(super) async fn feedback(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(q): ApiJson<Feedback>,
) -> ApiResult<Value> {
    let s = v.sessions.get(&q.ticket, Some(&w))?;
    s.grant.current(&v, &w).await?;
    if q.success && !s.delivered.load(std::sync::atomic::Ordering::Acquire) {
        return Err(bad("尚未提供媒体数据").into());
    }
    if q.success
        && (!(1..=16384).contains(&q.height)
            || !(1..=16384).contains(&q.width)
            || !(1..=180000).contains(&q.first_frame_ms))
    {
        return Err(bad("播放尺寸或首帧时间无效").into());
    }
    let accepted = !s.feedback.swap(true, std::sync::atomic::Ordering::AcqRel);
    if accepted {
        v.record(
            &s.grant,
            super::quality::Sample {
                phase: "play",
                lane: &s.lane,
                ok: q.success,
                ms: q.first_frame_ms,
                height: q.height,
            },
        )
        .await;
    }
    Ok(Json(json!({"accepted":accepted})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct End {
    ticket: String,
}
pub(super) async fn stop(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<End>,
) -> ApiResult<Value> {
    v.sessions.stop(&body.ticket, &w);
    Ok(Json(json!({"stopped":true})))
}

pub(super) async fn stream(
    State(state): State<AppState>,
    Extension(v): Extension<Service>,
    Path((key, file)): Path<(String, String)>,
    uri: axum::http::Uri,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    if uri.query().is_some() {
        return Err(gone().into());
    }
    let s = v.sessions.get(&key, None)?;
    if !s.valid(&v, &state).await {
        return Err(gone().into());
    }
    let permit = v
        .transfers
        .clone()
        .try_acquire_owned()
        .map_err(|_| busy())?;
    let result = timeout(
        Duration::from_secs(20),
        s.data.serve(&s.net, &file, &headers),
    )
    .await
    .map_err(|_| bad("媒体响应超时"))?
    .map_err(upstream)?;
    if !s.valid(&v, &state).await || v.sessions.get(&key, None).is_err() {
        return Err(gone().into());
    }
    if result.status().is_success() && !file.ends_with(".m3u8") {
        s.delivered
            .store(true, std::sync::atomic::Ordering::Release);
    }
    let (parts, body) = result.into_parts();
    let data = body.into_data_stream();
    // A long progressive transfer also stops after revocation or explicit stop.
    let guard = async move {
        let _permit = permit;
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if v.sessions.get(&key, None).is_err() || !s.valid(&v, &state).await {
                break;
            }
        }
        drop(_permit);
    };
    Ok(Response::from_parts(
        parts,
        Body::from_stream(data.take_until(guard)),
    ))
}
