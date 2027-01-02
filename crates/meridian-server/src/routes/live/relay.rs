//! A media relay is scoped to a single configured line. Links in rewritten
//! manifests select previously validated objects, never a URL supplied by a player.
use super::{bad, engine, id, network, Result};
use crate::error::ApiError;
use axum::{
    body::{Body, Bytes},
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use meridian_core::CoreError;
use reqwest::Client;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::Semaphore, task::JoinHandle};
use url::Url;

mod dash;
mod hls;
const MANIFEST: usize = 2 * 1024 * 1024;
const SEGMENT: usize = 48 * 1024 * 1024;
const CACHE: usize = 12 * 1024 * 1024;
const MAX_LINKS: usize = 16384;
// Bound buffered upstream reads across all sources and workspaces. This
// limit does not include the continuous streams piped directly to FFmpeg.
static BUFFERED: Semaphore = Semaphore::const_new(8);
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Hls,
    Dash,
    Segment,
    Key,
    Media,
}
#[derive(Clone)]
struct Target {
    url: Url,
    kind: Kind,
    ext: &'static str,
    depth: u8,
    params: Vec<String>,
}
#[derive(Default)]
struct Links {
    entries: HashMap<String, Target>,
    age: VecDeque<String>,
    bytes: usize,
}
impl Links {
    fn put(&mut self, target: Target) -> Result<String> {
        if target.depth > 6 {
            return Err(bad("直播清单嵌套层级过多"));
        }
        let mut h = Sha256::new();
        h.update([target.kind as u8, target.depth]);
        h.update(target.url.as_str());
        let key = format!("{:x}", h.finalize());
        let mut name = key.clone();
        for param in &target.params {
            name.push('~');
            name.push_str(param)
        }
        name.push('.');
        name.push_str(target.ext);
        if !self.entries.contains_key(&key) {
            while self.entries.len() >= MAX_LINKS
                || self.bytes + target.url.as_str().len() > 8 * 1024 * 1024
            {
                let Some(old) = self.age.pop_front() else {
                    return Err(bad("清单资源过多"));
                };
                if let Some(v) = self.entries.remove(&old) {
                    self.bytes -= v.url.as_str().len()
                }
            }
            self.age.push_back(key.clone());
            self.bytes += target.url.as_str().len();
            self.entries.insert(key, target);
        }
        Ok(name)
    }
    fn get(&self, file: &str) -> Result<Target> {
        let (name, ext) = file.rsplit_once('.').ok_or_else(missing)?;
        let mut fields = name.split('~');
        let mut target = self
            .entries
            .get(fields.next().ok_or_else(missing)?)
            .cloned()
            .ok_or_else(missing)?;
        if target.ext != ext {
            return Err(missing());
        }
        if !target.params.is_empty() {
            target.url = dash::expand(&target, fields.collect())?
        } else if fields.next().is_some() {
            return Err(missing());
        }
        Ok(target)
    }
}
fn missing() -> CoreError {
    CoreError::not_found("分片已失效，请重新打开频道")
}
fn suffix(url: &Url) -> &'static str {
    let path = url.path().to_ascii_lowercase();
    match path.rsplit('.').next().unwrap_or_default() {
        "m4s" => "m4s",
        "mp4" | "m4v" => "mp4",
        "m4a" => "m4a",
        "aac" => "aac",
        "vtt" | "webvtt" => "vtt",
        "mp3" => "mp3",
        "ac3" => "ac3",
        "eac3" => "eac3",
        "cmfv" | "cmfa" => "m4s",
        "flv" => "flv",
        _ => "ts",
    }
}
fn mime(ext: &str) -> &'static str {
    match ext {
        "m3u8" => "application/vnd.apple.mpegurl",
        "mpd" => "application/dash+xml",
        "mp4" => "video/mp4",
        "m4s" => "video/iso.segment",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "ac3" => "audio/ac3",
        "eac3" => "audio/eac3",
        "vtt" => "text/vtt",
        "flv" => "video/x-flv",
        _ => "application/octet-stream",
    }
}
struct Cached {
    key: String,
    data: Bytes,
    expires: Instant,
}
#[derive(Default)]
struct Cache {
    items: VecDeque<Cached>,
    size: usize,
}
impl Cache {
    fn find(&self, key: &str) -> Option<Bytes> {
        self.items
            .iter()
            .find(|c| c.key == key && c.expires > Instant::now())
            .map(|c| c.data.clone())
    }
    fn store(&mut self, key: String, data: Bytes, age: Duration) {
        if data.len() > CACHE / 2 {
            return;
        }
        while self.items.len() >= 32 || self.size + data.len() > CACHE {
            let Some(item) = self.items.pop_front() else {
                break;
            };
            self.size -= item.data.len()
        }
        self.size += data.len();
        self.items.push_back(Cached {
            key,
            data,
            expires: Instant::now() + age,
        });
    }
}

pub(super) struct Relay {
    client: Client,
    root: Target,
    links: Mutex<Links>,
    cache: Mutex<Cache>,
    loading: [tokio::sync::Mutex<()>; 32],
    fetches: Semaphore,
}
impl Relay {
    pub fn new(client: Client, url: Url, protocol: &str) -> Self {
        let (kind, ext) = match protocol {
            "hls" => (Kind::Hls, "m3u8"),
            "dash" => (Kind::Dash, "mpd"),
            "ts" => (Kind::Media, "ts"),
            "flv" => (Kind::Media, "flv"),
            _ => (Kind::Media, "bin"),
        };
        Self {
            client,
            root: Target {
                url,
                kind,
                ext,
                depth: 0,
                params: Vec::new(),
            },
            links: Mutex::default(),
            cache: Mutex::default(),
            loading: Default::default(),
            fetches: Semaphore::new(12),
        }
    }
    fn register(&self, target: Target) -> Result<String> {
        self.links
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .put(target)
    }
    fn index(&self) -> String {
        format!("index.{}", self.root.ext)
    }
    pub async fn serve(&self, name: &str, h: &HeaderMap) -> Result<Response> {
        if name.len() > 1024 {
            return Err(missing());
        }
        let target = if name == self.index() {
            self.root.clone()
        } else {
            self.links
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(name)?
        };
        let range = if matches!(target.kind, Kind::Media | Kind::Segment) {
            h.get(header::RANGE)
                .and_then(|v| v.to_str().ok())
                .filter(|&r| r != "bytes=0-")
        } else {
            None
        };
        let cacheable = range.is_none() && matches!(target.kind, Kind::Hls | Kind::Segment);
        // Coalesce simultaneous requests for the same fragment. A fixed
        // number of stripes avoids one lock allocation per URI in a long feed.
        let _load = if cacheable {
            let n = usize::from(Sha256::digest(name.as_bytes())[0]) % self.loading.len();
            Some(self.loading[n].lock().await)
        } else {
            None
        };
        if cacheable {
            let hit = self
                .cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .find(name);
            if let Some(data) = hit {
                return Ok(typed(data, target.ext));
            }
        }
        let _fetch = self.fetches.acquire().await.map_err(|_| missing())?;
        let _buffer = if target.kind == Kind::Media {
            None
        } else {
            Some(BUFFERED.acquire().await.map_err(|_| missing())?)
        };
        let remote = network::fetch(&self.client, target.url, range).await?;
        let final_url = remote.url().clone();
        if remote.status() == StatusCode::RANGE_NOT_SATISFIABLE {
            let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            copy_headers(&remote, &mut res);
            res.headers_mut().remove(header::CONTENT_LENGTH);
            return Ok(res);
        }
        if target.kind == Kind::Media {
            // Continuous TS/FLV streams must never be accumulated into RAM.
            let mut res = Response::new(Body::empty());
            copy_headers(&remote, &mut res);
            *res.status_mut() = remote.status();
            *res.body_mut() = Body::from_stream(remote.bytes_stream());
            res.headers_mut()
                .insert(header::CONTENT_TYPE, mime(target.ext).parse().unwrap());
            return Ok(res);
        }
        let mut headers = HeaderMap::new();
        let status = remote.status();
        for key in [header::CONTENT_RANGE, header::ACCEPT_RANGES] {
            if let Some(value) = remote.headers().get(&key) {
                headers.insert(key, value.clone());
            }
        }
        let limit = match target.kind {
            Kind::Segment => SEGMENT,
            Kind::Key => 16,
            _ => MANIFEST,
        };
        let bytes = tokio::time::timeout(Duration::from_secs(22), network::read(remote, limit))
            .await
            .map_err(|_| bad("上游分片读取超时"))??;
        let data = match target.kind {
            Kind::Hls => Bytes::from(hls::rewrite(self, &final_url, &bytes, target.depth)?),
            Kind::Dash => Bytes::from(dash::rewrite(self, &final_url, &bytes, target.depth)?),
            Kind::Key if bytes.len() != 16 => return Err(bad("频道密钥格式无效")),
            Kind::Segment if bytes.is_empty() || suspicious(&bytes) => {
                return Err(bad("上游未返回音视频分片"))
            }
            _ => Bytes::from(bytes),
        };
        if cacheable && status == StatusCode::OK {
            let lifetime = if target.kind == Kind::Hls {
                Duration::from_millis(180)
            } else {
                Duration::from_secs(4)
            };
            self.cache.lock().unwrap_or_else(|p| p.into_inner()).store(
                name.into(),
                data.clone(),
                lifetime,
            );
        }
        let mut res = typed(data, target.ext);
        *res.status_mut() = status;
        res.headers_mut().extend(headers);
        Ok(res)
    }
}
fn typed(data: Bytes, ext: &str) -> Response {
    ([(header::CONTENT_TYPE, mime(ext))], data).into_response()
}
fn copy_headers(src: &reqwest::Response, res: &mut Response) {
    for k in [
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(val) = src.headers().get(&k) {
            res.headers_mut().insert(k, val.clone());
        }
    }
}
fn suspicious(data: &[u8]) -> bool {
    let s = String::from_utf8_lossy(&data[..data.len().min(96)]);
    let t = s
        .trim_start_matches(['\u{feff}', ' ', '\n', '\t', '\r'])
        .to_ascii_lowercase();
    [
        "#extm3u",
        "<html",
        "<!doctype",
        "<?xml",
        "<mpd",
        "ffconcat",
        "[playlist]",
        "<script",
        "<svg",
    ]
    .iter()
    .any(|p| t.starts_with(p))
}

/// Some providers give extensionless URLs. Inspect the media itself instead of
/// assuming every HTTP URL is an HLS manifest.
pub(super) async fn sniff(client: &Client, url: Url) -> Result<&'static str> {
    tokio::time::timeout(Duration::from_secs(9), async {
        let mut r = network::fetch(client, url, None).await?;
        let mut buf = Vec::new();
        while buf.len() < 4096 {
            let Some(chunk) = r.chunk().await.map_err(|_| bad("无法识别直播源"))? else {
                break;
            };
            buf.extend_from_slice(&chunk[..chunk.len().min(4096 - buf.len())]);
            let text = String::from_utf8_lossy(&buf);
            let text = text.trim_start_matches(['\u{feff}', ' ', '\r', '\n', '\t']);
            if text.starts_with("#EXTM3U") {
                return Ok("hls");
            }
            if text.starts_with("FLV") {
                return Ok("flv");
            }
            if text.contains("<MPD") {
                return Ok("dash");
            }
            if buf.first() == Some(&0x47) && buf.get(188) == Some(&0x47) {
                return Ok("ts");
            }
            if buf.get(4..8) == Some(b"ftyp") {
                return Ok("http");
            }
        }
        if buf.is_empty() || suspicious(&buf) {
            Err(bad("该地址未返回可识别的视频流"))
        } else {
            Ok("http")
        }
    })
    .await
    .map_err(|_| bad("直播源识别超时"))?
}

/// Dedicated loopback transport for FFmpeg. One unguessable prefix, one line,
/// no redirects, no outbound credentials and no filesystem mapping.
pub(super) struct Bridge {
    pub input: engine::Input,
    relay: Option<JoinHandle<()>>,
}
impl Drop for Bridge {
    fn drop(&mut self) {
        if let Some(h) = &self.relay {
            h.abort()
        }
    }
}
impl Bridge {
    pub fn native(url: Url, protocol: &str) -> Self {
        Self {
            input: engine::Input {
                url: url.to_string(),
                protocol: protocol.to_owned(),
            },
            relay: None,
        }
    }
    pub async fn open(relay: Arc<Relay>, protocol: &str) -> Result<Self> {
        async fn handle(
            State(relay): State<Arc<Relay>>,
            Path(file): Path<String>,
            h: HeaderMap,
        ) -> std::result::Result<Response, ApiError> {
            Ok(relay.serve(&file, &h).await?)
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let prefix = id();
        let url = format!(
            "http://{}/{}/{}",
            listener.local_addr()?,
            prefix,
            relay.index()
        );
        let api = Router::new()
            .route(&format!("/{prefix}/{{file}}"), get(handle))
            .with_state(relay);
        let job = tokio::spawn(async move {
            let _ = axum::serve(listener, api).await;
        });
        Ok(Self {
            input: engine::Input {
                url,
                protocol: protocol.into(),
            },
            relay: Some(job),
        })
    }
}
