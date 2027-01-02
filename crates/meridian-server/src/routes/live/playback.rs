//! Playback tickets authorize one channel line on one listener. A shared feed
//! keeps the FFmpeg process alive only for the lifetime of its viewers.
use super::{
    bad,
    catalog::{self, admin, Book, Line, Settings, Source},
    engine, id, network, now, playlist,
    relay::{self, Bridge, Relay},
    Live, Result,
};
use crate::{
    error::{ApiError, ApiJson, ApiResult},
    http::AppState,
    routes::files,
};
use axum::{
    extract::{Extension, Path, State},
    http::{header, HeaderMap},
    response::Response,
    Json,
};
use meridian_core::{models::ClientIdentity, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;
use url::Url;

const IDLE: Duration = Duration::from_secs(180);
const LIFETIME: Duration = Duration::from_secs(12 * 3600);
#[derive(Clone)]
pub(super) struct Listener(pub Arc<()>);

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub(super) struct Tune {
    channel_id: String,
    line_id: String,
    mode: String,
    recording_id: String,
    start: Option<i64>,
    end: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Stop {
    session_id: String,
}

pub(super) struct Input {
    url: Url,
    protocol: String,
}
impl Input {
    pub(super) async fn resolve(
        live: &Live,
        s: &Source,
        line: &Line,
        replay: Option<(i64, i64)>,
    ) -> Result<Self> {
        let (mut url, mut kind) = network::line(&line.entry.url, s.lan, None)?;
        if line.protocol == "hls" && kind == "http" {
            kind = "hls"
        }
        if let Some((start, end)) = replay {
            if line.entry.catchup.is_empty()
                || !matches!(url.scheme(), "http" | "https")
                || !(now() - 7 * 86400..now()).contains(&start)
                || end <= start
                || end > now() + 60
            {
                return Err(bad("该节目不在可回看范围内"));
            }
            let raw = playlist::catchup_url(&line.entry.catchup, url.as_str(), start, end, now())
                .map_err(bad)?;
            url = network::related(&url, &raw)?;
            kind = network::line(url.as_str(), s.lan, None)?.1;
        }
        let kind = if kind == "http" {
            relay::sniff(live.client()?, url.clone()).await?
        } else {
            kind
        };
        Ok(Self {
            url,
            protocol: kind.into(),
        })
    }
    fn proxy(&self, live: &Live) -> Result<Arc<Relay>> {
        Ok(Arc::new(Relay::new(
            live.client()?.clone(),
            self.url.clone(),
            &self.protocol,
        )))
    }
    pub(super) async fn bridge(&self, live: &Live) -> Result<Bridge> {
        if matches!(self.url.scheme(), "http" | "https") {
            Bridge::open(self.proxy(live)?, &self.protocol).await
        } else {
            Ok(Bridge::native(self.url.clone(), &self.protocol))
        }
    }
}

struct Process {
    dir: PathBuf,
    encoder: String,
    stop: CancellationToken,
}
impl Drop for Process {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}
impl Process {
    async fn new(live: &Arc<Live>, input: &Input, mode: &str, settings: &Settings) -> Result<Self> {
        let permit = live
            .engine_limit
            .clone()
            .try_acquire_owned()
            .map_err(|_| CoreError::conflict("正在处理多路节目，请稍后重试"))?;
        let software = if mode == "software" {
            Some(
                live.software_limit
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| CoreError::conflict("已有软件转码任务正在运行"))?,
            )
        } else {
            None
        };
        let ffmpeg = live.ffmpeg()?;
        live.storage().await?;
        let bridge = input.bridge(live).await?;
        let root = live.svc.data_dir().join("live-cache");
        let temp = tokio::task::spawn_blocking(move || super::cache::Window::create(&root))
            .await
            .map_err(std::io::Error::other)??;
        let out = engine::Output {
            mode: mode.into(),
            encoder: settings.encoder.clone(),
            dir: temp.path().to_owned(),
            window_secs: if mode == "timeshift" {
                settings.timeshift_minutes * 60
            } else {
                36
            },
        };
        let stop = live.svc.vision_shutdown().child_token();
        let proc = tokio::select! {
            _=stop.cancelled()=>return Err(catalog::missing()),
            r=engine::launch(&ffmpeg,&bridge.input,&out)=>r.map_err(CoreError::ToolUnavailable)?
        };
        let stream = Self {
            dir: out.dir.clone(),
            encoder: proc.encoder,
            stop: stop.clone(),
        };
        let mut child = proc.child;
        let owner = Arc::downgrade(live);
        // Hold the lease on the directory until the child has exited. FFmpeg
        // can finish normally before the client reads the tail of a short VOD.
        tokio::spawn(async move {
            let _temp = temp;
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            let mut last = Instant::now();
            let mut len = 0u64;
            let limit = u64::from(settings_limit(out.window_secs));
            loop {
                tokio::select! {
                    _=stop.cancelled()=>{let _=child.kill().await;break}
                    result=child.wait()=>{
                        if result.is_ok_and(|s|s.success()){
                            engine::finish(&out.dir).await;
                        }
                        break
                    },
                    _=tick.tick()=>{
                        let Some(host)=owner.upgrade() else{let _=child.kill().await;break};
                        let (size,marker)=cache_size(&out.dir).await;
                        if marker!=len{last=Instant::now();len=marker}
                        if size>limit*1024*1024 || last.elapsed()>Duration::from_secs(90) || host.storage().await.is_err(){
                            let _=child.kill().await;break
                        }
                    }
                }
            }
            drop((permit, software, bridge));
            stop.cancelled().await;
        });
        Ok(stream)
    }
    async fn serve(&self, file: &str, h: &HeaderMap) -> Result<Response> {
        let mime = if file == "index.m3u8" {
            "application/vnd.apple.mpegurl"
        } else if file == "init.mp4" {
            "video/mp4"
        } else if engine::segment(file) {
            "video/iso.segment"
        } else {
            return Err(catalog::missing());
        };
        local_file(self.dir.join(file), file, mime, h).await
    }
}
// Bound the disk cost of unexpectedly high-bitrate or malformed sources.
fn settings_limit(window: u32) -> u32 {
    (window.saturating_mul(8)).clamp(512, 16 * 1024)
}
async fn cache_size(dir: &std::path::Path) -> (u64, u64) {
    let mut sum = 0u64;
    let mut marker = 0;
    if let Ok(mut entries) = tokio::fs::read_dir(dir).await {
        while let Ok(Some(e)) = entries.next_entry().await {
            if let Ok(m) = e.metadata().await {
                sum = sum.saturating_add(m.len());
            }
            if let Some(n) = e
                .file_name()
                .to_str()
                .and_then(|s| s.strip_prefix("part"))
                .and_then(|s| s.strip_suffix(".m4s"))
                .and_then(|s| s.parse::<u64>().ok())
            {
                marker = marker.max(n)
            }
        }
    }
    (sum, marker)
}
async fn local_file(file: PathBuf, name: &str, mime: &str, h: &HeaderMap) -> Result<Response> {
    let f = tokio::fs::File::open(file)
        .await
        .map_err(|_| catalog::missing())?;
    files::stream_open_file(f, name.to_owned(), mime, true, h.clone())
        .await
        .map_err(|e| e.0)
}

enum Feed {
    Proxy(Arc<Relay>),
    Job(Process),
    Recording(PathBuf),
}
type Shared = Arc<OnceCell<Feed>>;
struct Ticket {
    listener: Weak<()>,
    who: ClientIdentity,
    auth: Option<String>,
    channel: String,
    line: String,
    source: String,
    recording: String,
    group_proxy: bool,
    idle: Duration,
    software: bool,
    feed: Shared,
    issued: Instant,
}
impl Ticket {
    // Catalogue edits run outside the viewer's request scope. Prune revoked
    // media immediately, but leave membership checks to valid() on each read.
    fn still_present(&self, book: &Book) -> bool {
        if !self.group_proxy {
            return self.current(book);
        }
        (!self.software || book.settings.software)
            && book.source(&self.source).is_ok_and(|s| s.enabled)
            && book.channel(&self.channel).is_ok_and(|c| {
                c.lines
                    .iter()
                    .any(|l| l.id == self.line && l.source_id == self.source)
            })
    }
    fn current(&self, book: &Book) -> bool {
        if self.software && !book.settings.software {
            return false;
        }
        if !self.recording.is_empty() {
            return book
                .rec(&self.recording)
                .is_ok_and(|r| r.status == "ready" && r.visible(book, &self.who));
        }
        book.select(&self.who, &self.channel, &self.line)
            .is_ok_and(|(s, _)| s.id == self.source)
    }
    async fn valid(&self, state: &AppState, book: &Book) -> bool {
        if !crate::sync::access::scope(&state.service, &self.who, self.auth.as_deref(), async {
            self.current(book)
        })
        .await
        {
            return false;
        }
        let Some(id) = self.who.device_id.as_deref() else {
            return true;
        };
        let Some(store) = &state.auth.share_devices else {
            return false;
        };
        let Some(token) = &self.auth else {
            return false;
        };
        if token.starts_with("mg1.") {
            crate::groups::resolve(store, token)
                .await
                .is_some_and(|d| d.user.id == id)
        } else {
            store
                .validate_and_touch_device(token)
                .is_some_and(|d| d.id == id && !d.access.restricted())
        }
    }
}
struct Slot {
    ticket: Arc<Ticket>,
    used: Instant,
}
impl Slot {
    fn expired(&self) -> bool {
        self.ticket.listener.strong_count() == 0
            || self.used.elapsed() > self.ticket.idle
            || self.ticket.issued.elapsed() > LIFETIME
    }
}
#[derive(Default)]
pub(super) struct Sessions {
    tickets: Mutex<HashMap<String, Slot>>,
    feeds: Mutex<HashMap<String, Weak<OnceCell<Feed>>>>,
}
impl Sessions {
    pub fn revoke_stale(&self, book: &Book) {
        self.tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, s| !s.expired() && s.ticket.still_present(book));
    }
    pub fn cleanup(&self) {
        self.tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, s| !s.expired());
        self.feeds
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, v| v.strong_count() > 0);
    }
    fn feed(&self, key: String) -> Shared {
        let mut feeds = self.feeds.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(f) = feeds.get(&key).and_then(Weak::upgrade) {
            return f;
        }
        feeds.retain(|_, s| s.strong_count() > 0);
        let f = Arc::new(OnceCell::new());
        feeds.insert(key, Arc::downgrade(&f));
        f
    }
    fn insert(&self, ticket: Ticket) -> Result<String> {
        self.cleanup();
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        if tickets.len() >= 128 {
            return Err(CoreError::conflict("当前播放会话过多，请稍后重试"));
        }
        let user = ticket.who.device_id.as_ref();
        // Fast channel changes and lost stop requests must not strand encoders.
        let existing = tickets.iter().filter(|(_, s)| {
            s.ticket.listener.ptr_eq(&ticket.listener) && s.ticket.who.device_id.as_ref() == user
        });
        if existing.clone().count() >= 8 {
            let old = existing.min_by_key(|(_, s)| s.used).map(|(k, _)| k.clone());
            if let Some(old) = old {
                tickets.remove(&old);
            }
        }
        let key = format!("{}{}", id(), id());
        tickets.insert(
            key.clone(),
            Slot {
                ticket: Arc::new(ticket),
                used: Instant::now(),
            },
        );
        Ok(key)
    }
    fn lookup(&self, listener: &Arc<()>, id: &str) -> Result<Arc<Ticket>> {
        let mut tickets = self.tickets.lock().unwrap_or_else(|p| p.into_inner());
        let slot = tickets.get_mut(id).ok_or_else(catalog::missing)?;
        if slot.expired() || !slot.ticket.listener.ptr_eq(&Arc::downgrade(listener)) {
            return Err(catalog::missing());
        }
        slot.used = Instant::now();
        Ok(slot.ticket.clone())
    }
    fn remove(&self, key: &str) {
        self.tickets
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(key);
    }
}

pub(super) async fn play(
    Extension(live): Extension<Arc<Live>>,
    Extension(listener): Extension<Listener>,
    Extension(who): Extension<ClientIdentity>,
    headers: HeaderMap,
    ApiJson(q): ApiJson<Tune>,
) -> ApiResult<Value> {
    let _opening = live
        .openings
        .try_acquire()
        .map_err(|_| CoreError::conflict("正在打开多个频道，请稍后重试"))?;
    let book = live.book().await?;
    let auth = if who.device_id.is_some() {
        let v = headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(|s| {
                s.strip_prefix("Bearer ")
                    .or_else(|| s.strip_prefix("bearer "))
            })
            .or_else(|| headers.get("x-meridian-token")?.to_str().ok())
            .ok_or_else(catalog::missing)?;
        Some(v.to_string())
    } else {
        None
    };
    let mut ticket = Ticket {
        listener: Arc::downgrade(&listener.0),
        who,
        auth,
        channel: q.channel_id,
        line: q.line_id,
        source: String::new(),
        recording: q.recording_id,
        group_proxy: false,
        idle: IDLE,
        software: false,
        feed: Arc::new(OnceCell::new()),
        issued: Instant::now(),
    };
    let (mode, file, format, encoder) = if !ticket.recording.is_empty() {
        let rec = book.rec(&ticket.recording)?;
        if !rec.visible(&book, &ticket.who) || rec.status != "ready" {
            return Err(catalog::missing().into());
        }
        let path = live.record_path(&rec.id).await?;
        if !path.is_file() {
            return Err(catalog::missing().into());
        }
        let _ = ticket.feed.set(Feed::Recording(path));
        // A player may buffer an entire film and make no further byte-range
        // requests until a later seek. No encoder is held for a recording.
        ticket.idle = Duration::from_secs(3600);
        ("recording", "recording.mp4", "mp4", String::new())
    } else {
        let (s, l) = book.select(&ticket.who, &ticket.channel, &ticket.line)?;
        ticket.line = l.id.clone();
        ticket.source = s.id.clone();
        ticket.group_proxy = s.group_proxy(&ticket.who);
        let replay = match (q.start, q.end) {
            (Some(start), Some(end)) => Some((start, end)),
            (None, None) => None,
            _ => return Err(bad("回看需要完整的起止时间").into()),
        };
        if !matches!(
            q.mode.as_str(),
            "" | "auto" | "proxy" | "remux" | "audio" | "hardware" | "software" | "timeshift"
        ) {
            return Err(bad("无效的播放模式").into());
        }
        if q.mode == "software" && !book.settings.software {
            return Err(CoreError::forbidden("主机尚未允许软件转码").into());
        }
        let input = Input::resolve(&live, s, l, replay).await?;
        let mode = match q.mode.as_str() {
            "" | "auto" if input.protocol == "hls" => "proxy",
            "" | "auto" => "remux",
            "proxy" if input.protocol != "hls" => {
                return Err(bad("仅 HLS 可以原流代理，请使用自动模式").into())
            }
            m => m,
        };
        let key = format!(
            "{}/{}/{}/{}/{}",
            mode, l.id, book.settings.encoder, book.settings.timeshift_minutes, input.url
        );
        ticket.software = mode == "software";
        if mode == "timeshift" {
            ticket.idle =
                Duration::from_secs(u64::from(book.settings.timeshift_minutes) * 60) + IDLE;
        }
        let feed = live.sessions.feed(key);
        let output = feed
            .get_or_try_init(|| async {
                if mode == "proxy" {
                    Ok::<_, CoreError>(Feed::Proxy(input.proxy(&live)?))
                } else {
                    Process::new(&live, &input, mode, &book.settings)
                        .await
                        .map(Feed::Job)
                }
            })
            .await?;
        let encoder = match output {
            Feed::Job(j) => j.encoder.clone(),
            _ => String::new(),
        };
        ticket.feed = feed;
        (mode, "index.m3u8", "hls", encoder)
    };
    let current = live.book().await?;
    if !ticket.current(&current) {
        return Err(catalog::missing().into());
    }
    let key = live.sessions.insert(ticket)?;
    Ok(Json(
        json!({"sessionId":key,"path":format!("/api/live/stream/{key}/{file}"),"mode":mode,"format":format,"encoder":encoder}),
    ))
}
pub(super) async fn stop(
    Extension(live): Extension<Arc<Live>>,
    Extension(listener): Extension<Listener>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(q): ApiJson<Stop>,
) -> ApiResult<Value> {
    if let Ok(ticket) = live.sessions.lookup(&listener.0, &q.session_id) {
        if ticket.who.device_id != who.device_id || ticket.who.local != who.local {
            return Err(catalog::missing().into());
        }
        live.sessions.remove(&q.session_id);
    }
    Ok(Json(json!({"stopped":true})))
}
pub(super) async fn media(
    State(state): State<AppState>,
    Extension(live): Extension<Arc<Live>>,
    Extension(listener): Extension<Listener>,
    Path((key, name)): Path<(String, String)>,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let ticket = live.sessions.lookup(&listener.0, &key)?;
    let book = live.book().await?;
    if !ticket.valid(&state, &book).await {
        live.sessions.remove(&key);
        return Err(catalog::missing().into());
    }
    let out = match ticket.feed.get().ok_or_else(catalog::missing)? {
        Feed::Proxy(relay) => relay.serve(&name, &headers).await?,
        Feed::Job(proc) => proc.serve(&name, &headers).await?,
        Feed::Recording(p) if name == "recording.mp4" => {
            local_file(p.clone(), &name, "video/mp4", &headers).await?
        }
        _ => return Err(catalog::missing().into()),
    };
    Ok(out)
}
pub(super) async fn probe(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(q): ApiJson<Tune>,
) -> ApiResult<Value> {
    admin(&who)?;
    let _permit = live
        .probes
        .try_acquire()
        .map_err(|_| CoreError::conflict("正在检测其他线路，请稍后重试"))?;
    let book = live.book().await?;
    let (s, l) = book.select(&who, &q.channel_id, &q.line_id)?;
    let start = Instant::now();
    let ffmpeg = live.ffmpeg()?;
    let result = async {
        let input = Input::resolve(&live, s, l, None).await?;
        let bridge = input.bridge(&live).await?;
        engine::probe(&ffmpeg, &bridge.input)
            .await
            .map_err(CoreError::ToolUnavailable)
    }
    .await;
    let elapsed = start.elapsed().as_millis();
    Ok(Json(match result {
        Ok(p) => {
            json!({"ok":true,"message":"已解出视频帧","elapsedMs":elapsed,"codec":p.codec,"width":p.width,"height":p.height})
        }
        Err(e) => json!({"ok":false,"message":e.to_string(),"elapsedMs":elapsed}),
    }))
}
