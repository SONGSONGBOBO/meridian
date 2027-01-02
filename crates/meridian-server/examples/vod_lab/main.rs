//! Standalone, loopback-only proof of playback. Deliberately not mounted on
//! Meridian's regular API, LAN listener, database, downloader or live TV.
mod bili;
mod catalog;
mod delivery;
mod indexed;
#[path = "../../src/routes/vod/media/mod.rs"]
mod media;
use media::{net, playlist, Error, Result, EXPIRED, FAILED, INVALID, RESTRICTED, UNSUPPORTED};
mod adapters;
mod search;

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};
use uuid::Uuid;

const BUSY: Error = Error("busy", "正在检测其他线路，请稍后重试。");

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = match self.0 {
            "expired" => StatusCode::GONE,
            "busy" => StatusCode::TOO_MANY_REQUESTS,
            "restricted" | "denied" => StatusCode::FORBIDDEN,
            "upstream" => StatusCode::BAD_GATEWAY,
            _ => StatusCode::UNPROCESSABLE_ENTITY,
        };
        (status, Json(json!({"code": self.0, "message": self.1}))).into_response()
    }
}

struct Pool<T> {
    store: Mutex<HashMap<String, (Instant, Arc<T>)>>,
    ttl: Duration,
}

impl<T> Pool<T> {
    fn new(ttl: Duration) -> Self {
        Self {
            store: Mutex::default(),
            ttl,
        }
    }
    fn put(&self, data: T) -> String {
        let mut map = self.store.lock().unwrap_or_else(|v| v.into_inner());
        map.retain(|_, (t, _)| t.elapsed() < self.ttl);
        if map.len() >= 8 {
            if let Some(key) = map
                .iter()
                .min_by_key(|(_, (t, _))| *t)
                .map(|(k, _)| k.clone())
            {
                map.remove(&key);
            }
        }
        let key = Uuid::new_v4().simple().to_string();
        map.insert(key.clone(), (Instant::now(), Arc::new(data)));
        key
    }
    fn get(&self, key: &str) -> Result<Arc<T>> {
        let mut map = self.store.lock().unwrap_or_else(|v| v.into_inner());
        map.retain(|_, (t, _)| t.elapsed() < self.ttl);
        Ok(map.get(key).ok_or(EXPIRED)?.1.clone())
    }
    fn forget(&self, key: &str) {
        self.store
            .lock()
            .unwrap_or_else(|v| v.into_inner())
            .remove(key);
    }
}

struct Lab {
    net: net::Net,
    fixture: Option<u16>,
    yt: Option<PathBuf>,
    web: PathBuf,
    host: String,
    nonce: String,
    catalogs: Pool<catalog::Catalog>,
    searches: Pool<search::Matches>,
    plays: Pool<delivery::Delivery>,
    probes: Semaphore,
    reads: Arc<Semaphore>,
}

type App = Arc<Lab>;

async fn local_only(State(lab): State<App>, req: Request, next: Next) -> Response {
    let h = req.headers();
    let same_origin = h.get(header::HOST).is_some_and(|v| v == lab.host.as_str())
        && h.get(header::ORIGIN)
            .is_none_or(|v| v == format!("http://{}", lab.host).as_str())
        && h.get("sec-fetch-site")
            .is_none_or(|v| v == "same-origin" || v == "none");
    let protected = req.uri().path().starts_with("/api/");
    if !same_origin
        || req.uri().query().is_some()
        || (protected
            && h.get("x-meridian-vod")
                .is_none_or(|v| v != lab.nonce.as_str()))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    for (key,value) in [
        ("referrer-policy","no-referrer"),
        ("cache-control","private, no-store"),
        ("cross-origin-resource-policy","same-origin"),
        ("x-content-type-options","nosniff"),
        ("content-security-policy","default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
    ] { headers.insert(key,HeaderValue::from_static(value)); }
    res
}

async fn index(State(lab): State<App>) -> Response {
    match tokio::fs::read_to_string(lab.web.join("index.html")).await {
        Ok(html) => axum::response::Html(html.replace("__VOD_NONCE__", &lab.nonce)).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "未找到影视源验证页面，请重新构建。").into_response(),
    }
}
async fn asset(State(lab): State<App>, Path(file): Path<String>) -> Response {
    if !file
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || file.starts_with('.')
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = lab.web.join("assets").join(&file);
    match tokio::fs::read(path).await {
        Ok(data) => (
            [(
                header::CONTENT_TYPE,
                mime_guess::from_path(file)
                    .first_or_octet_stream()
                    .to_string(),
            )],
            data,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
async fn inspect(State(lab): State<App>, Json(input): Json<catalog::Input>) -> Result<Json<Value>> {
    let _permit = lab.probes.try_acquire().map_err(|_| BUSY)?;
    let book = timeout(Duration::from_secs(35), catalog::inspect(&lab, input))
        .await
        .map_err(|_| FAILED)??;
    let mut public = book.view();
    public["id"] = json!(lab.catalogs.put(book));
    Ok(Json(public))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    id: String,
    index: usize,
    #[serde(default)]
    line: usize,
    #[serde(default)]
    height: u32,
}
async fn resolve(lab: App, selection: Selection, play: bool) -> Result<Json<Value>> {
    let _permit = lab.probes.try_acquire().map_err(|_| BUSY)?;
    let book = lab.catalogs.get(&selection.id)?;
    let entry = book.episodes.get(selection.index).ok_or(INVALID)?;
    let info = timeout(
        Duration::from_secs(50),
        delivery::prepare(&lab, entry, selection.line, selection.height),
    )
    .await
    .map_err(|_| FAILED)??;
    let mut out = info.details.clone();
    if play {
        let extension = info.extension();
        if info.retained_bytes() > 16 * 1024 * 1024 {
            return Err(INVALID);
        }
        let ticket = lab.plays.put(info);
        out["ticket"] = json!(ticket);
        out["url"] = json!(format!("/media/{ticket}/0.{extension}"));
    }
    Ok(Json(out))
}
async fn probe(State(lab): State<App>, Json(s): Json<Selection>) -> Result<Json<Value>> {
    resolve(lab, s, false).await
}
async fn play(State(lab): State<App>, Json(s): Json<Selection>) -> Result<Json<Value>> {
    resolve(lab, s, true).await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stop {
    ticket: String,
}
async fn stop(State(lab): State<App>, Json(input): Json<Stop>) -> StatusCode {
    lab.plays.forget(&input.ticket);
    StatusCode::NO_CONTENT
}
async fn media(
    State(lab): State<App>,
    Path((ticket, file)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response> {
    let session = lab.plays.get(&ticket)?;
    let permit = lab.reads.clone().try_acquire_owned().map_err(|_| BUSY)?;
    let mut response = session.serve(&lab.net, &file, &headers).await?;
    // Bound the whole transfer, including slow consumers.
    let stream = std::mem::replace(response.body_mut(), Body::empty()).into_data_stream();
    use futures_util::StreamExt;
    *response.body_mut() = Body::from_stream(stream.map(move |result| {
        let _ = &permit;
        result
    }));
    Ok(response)
}

// Only locally generated, bounded test clips. They exercise exactly the same
// HTTP requests, range validation and demux path as a real online source.
async fn sample(State(lab): State<App>, Path(file): Path<String>, headers: HeaderMap) -> Response {
    if !matches!(
        file.as_str(),
        "intro.mp4" | "video.mp4" | "audio.mp4" | "master.m3u8" | "main.m3u8"
    ) && !file
        .strip_prefix("clip")
        .and_then(|v| v.strip_suffix(".ts"))
        .is_some_and(|s| s.len() == 2 && s.bytes().all(|c| c.is_ascii_digit()))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = lab.web.join("samples").join(&file);
    if !tokio::fs::metadata(&path)
        .await
        .is_ok_and(|v| v.len() > 0 && v.len() <= 8 * 1024 * 1024)
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(data) = tokio::fs::read(path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let size = data.len() as u64;
    let r = headers.get(header::RANGE).and_then(|h| h.to_str().ok());
    let Some((start, end)) = delivery::relative_range(r, size) else {
        return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    };
    let mut out = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_TYPE,
            match file.rsplit('.').next() {
                Some("m3u8") => "application/vnd.apple.mpegurl",
                Some("ts") => "video/mp2t",
                _ => "video/mp4",
            },
        );
    if r.is_some() {
        out = out
            .status(206)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
    }
    out.body(Body::from(
        axum::body::Bytes::from(data).slice(start as usize..=end as usize),
    ))
    .unwrap()
}

#[derive(clap::Parser)]
struct Args {
    /// Compiled standalone UI. Defaults to the web subdirectory next to the executable.
    #[arg(long)]
    web: Option<PathBuf>,
    /// Trusted yt-dlp executable. No user config, cookies or plugins are imported.
    #[arg(long)]
    yt_dlp: Option<PathBuf>,
    /// Exact operator-approved host for a local TUN DNS mapping, repeatable.
    #[arg(long,value_parser=net::tunnel_host)]
    tunnel_host: Vec<String>,
    /// Open the loopback UI in the user's default browser.
    #[arg(long)]
    open: bool,
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    use clap::Parser;
    let args = Args::parse();
    let dir = std::env::current_exe()?.parent().unwrap().to_owned();
    let web = args.web.unwrap_or_else(|| dir.join("web")).canonicalize()?;
    anyhow::ensure!(web.join("index.html").is_file(), "缺少验证版界面");
    let yt = args
        .yt_dlp
        .or_else(|| {
            Some(dir.join("bin").join(if cfg!(windows) {
                "yt-dlp.exe"
            } else {
                "yt-dlp"
            }))
        })
        .filter(|p| p.is_file())
        .and_then(|p| p.canonicalize().ok());
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let host = listener.local_addr()?.to_string();
    let fixture = web
        .join("samples")
        .is_dir()
        .then_some(listener.local_addr()?.port());
    let lab = Arc::new(Lab {
        fixture,
        net: net::Net::new(
            fixture.map(|port| net::Remote::fixture(port, "intro.mp4").url.origin()),
            args.tunnel_host,
            adapters::trusted,
        )?,
        yt,
        web,
        host: host.clone(),
        nonce: Uuid::new_v4().simple().to_string(),
        catalogs: Pool::new(Duration::from_secs(3600)),
        searches: Pool::new(Duration::from_secs(600)),
        plays: Pool::new(Duration::from_secs(7200)),
        probes: Semaphore::new(3),
        reads: Arc::new(Semaphore::new(16)),
    });
    let app = Router::new()
        .route("/", get(index))
        .route("/assets/{file}", get(asset))
        .route("/samples/{file}", get(sample))
        .route("/api/inspect", post(inspect))
        .route("/api/search", post(search::search))
        .route("/api/combine", post(search::combine))
        .route("/api/probe", post(probe))
        .route("/api/play", post(play))
        .route("/api/stop", post(stop))
        .route("/media/{ticket}/{file}", get(media))
        .layer(DefaultBodyLimit::max(512 * 1024))
        .layer(middleware::from_fn_with_state(lab.clone(), local_only))
        .with_state(lab);
    println!("Meridian VOD http://{host}/");
    if args.open {
        let url = format!("http://{host}/");
        #[cfg(windows)]
        let _ = std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn();
        #[cfg(target_os = "macos")]
        let _ = std::process::Command::new("open").arg(url).spawn();
        #[cfg(all(unix, not(target_os = "macos")))]
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pools_are_short_lived_bounded_and_revocable() {
        let expired = Pool::new(Duration::ZERO);
        let id = expired.put(17);
        assert!(expired.get(&id).is_err());
        let pool = Pool::new(Duration::from_secs(30));
        let first = pool.put(1);
        assert_eq!(*pool.get(&first).unwrap(), 1);
        pool.forget(&first);
        assert!(pool.get(&first).is_err());
        for n in 0..20 {
            pool.put(n);
        }
        assert!(pool.store.lock().unwrap().len() <= 8);
        assert!(pool.get("../some-id").is_err());
    }
}
