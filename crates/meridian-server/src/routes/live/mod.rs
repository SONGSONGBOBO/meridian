//! Optional live TV. The desktop and LAN listeners share a catalogue and
//! encoder pool, but never accept one another's playback grants.
mod cache;
mod catalog;
mod engine;
mod network;
mod playback;
mod playlist;
mod recordings;
mod relay;
mod sources;
pub(crate) mod sync;

use crate::{
    error::{ApiError, ApiQuery, ApiResult},
    http::AppState,
};
use axum::{
    extract::{DefaultBodyLimit, Extension, Path, Request},
    http::{header, HeaderValue},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use catalog::{owner, Store};
use meridian_core::{models::ClientIdentity, platform::share::DeviceAccess, AppService, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, Notify, OnceCell, Semaphore};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, CoreError>;
fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
fn bad(msg: impl Into<String>) -> CoreError {
    CoreError::bad_request(msg)
}

struct Live {
    svc: AppService,
    client: OnceLock<reqwest::Client>,
    db: OnceCell<Store>,
    sync_index: sync::Index,
    writer: AsyncMutex<()>,
    sessions: playback::Sessions,
    engine_limit: Arc<Semaphore>,
    software_limit: Arc<Semaphore>,
    probes: Semaphore,
    downloads: Semaphore,
    openings: Semaphore,
    logos: Semaphore,
    recording_jobs: Mutex<HashMap<String, CancellationToken>>,
    wake: Arc<Notify>,
}
impl Live {
    fn ffmpeg(&self) -> Result<PathBuf> {
        self.svc.ffmpeg().ok_or_else(|| {
            CoreError::ToolUnavailable("请在主机安装 FFmpeg 后再使用转封装、检测或录像".into())
        })
    }
    async fn storage(&self) -> Result<()> {
        // Leave room for SQLite checkpoints and other applications. Pure
        // in-memory HLS relay works even when recording is suspended.
        if self
            .svc
            .media_available_bytes()
            .await?
            .is_some_and(|n| n < 256 * 1024 * 1024)
        {
            return Err(CoreError::ToolUnavailable(
                "主机磁盘可用空间不足 256 MiB，已暂停写入直播缓存和录像".into(),
            ));
        }
        Ok(())
    }
    fn client(&self) -> Result<&reqwest::Client> {
        if let Some(c) = self.client.get() {
            return Ok(c);
        }
        let _ = self.client.set(network::client()?);
        self.client
            .get()
            .ok_or_else(|| bad("直播网络组件初始化失败"))
    }
    fn instance(svc: &AppService) -> Arc<Self> {
        static INSTANCES: OnceLock<Mutex<HashMap<String, Weak<Live>>>> = OnceLock::new();
        let mut all = INSTANCES
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        all.retain(|_, entry| entry.strong_count() > 0);
        if let Some(current) = all.get(svc.workspace_id()).and_then(Weak::upgrade) {
            return current;
        }
        let live = Arc::new(Self {
            svc: svc.clone(),
            client: OnceLock::new(),
            db: OnceCell::new(),
            sync_index: Default::default(),
            writer: AsyncMutex::new(()),
            sessions: Default::default(),
            engine_limit: Arc::new(Semaphore::new(6)),
            software_limit: Arc::new(Semaphore::new(1)),
            probes: Semaphore::new(3),
            downloads: Semaphore::new(4),
            openings: Semaphore::new(12),
            logos: Semaphore::new(6),
            recording_jobs: Mutex::default(),
            wake: Arc::new(Notify::new()),
        });
        let weak = Arc::downgrade(&live);
        all.insert(svc.workspace_id().into(), weak.clone());
        let shutdown = svc.vision_shutdown();
        let wake = live.wake.clone();
        let buffer_dir = svc.data_dir().join("live-cache");
        tokio::spawn(async move {
            let _ = tokio::task::spawn_blocking(move || cache::reclaim(buffer_dir)).await;
            let mut first = true;
            let mut refresh_at = 0;
            loop {
                {
                    let Some(live) = weak.upgrade() else { break };
                    if shutdown.is_cancelled() {
                        break;
                    }
                    live.sessions.cleanup();
                    match live.recordings(first).await {
                        Ok(()) => first = false,
                        Err(e) => tracing::warn!("检查直播预约失败: {}", e.code()),
                    }
                    if now() >= refresh_at {
                        refresh_at = now() + 60;
                        if let Ok(book) = live.book().await {
                            let due: Vec<_> = book
                                .sources
                                .iter()
                                .filter(|s| {
                                    s.enabled
                                        && !s.url.is_empty()
                                        && s.refresh_hours > 0
                                        && now().saturating_sub(s.checked_at)
                                            >= i64::from(s.refresh_hours) * 3600
                                })
                                .cloned()
                                .collect();
                            let q = weak.clone();
                            let closing = shutdown.clone();
                            if !due.is_empty() {
                                tokio::spawn(async move {
                                    for source in due {
                                        let Some(l) = q.upgrade() else { break };
                                        if !l.book().await.is_ok_and(|b| {
                                            b.source(&source.id).is_ok_and(|s| {
                                                s.version == source.version && s.enabled
                                            })
                                        }) {
                                            continue;
                                        }
                                        tokio::select! {
                                            _=closing.cancelled()=>break,
                                            _=l.reload(source)=>{}
                                        }
                                    }
                                });
                            }
                        }
                    }
                }
                tokio::select! {
                    _=shutdown.cancelled()=>break,
                    _=wake.notified()=>{},
                    _=tokio::time::sleep(Duration::from_secs(2))=>{}
                }
            }
        });
        live
    }
    async fn devices(&self) -> Result<Vec<Value>> {
        let pool = self.svc.pool();
        // The loopback desktop does not own the LAN listener's token store.
        // Only read display fields from the shared private database.
        let exists:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('share_devices') WHERE name='access_policy')").fetch_one(pool).await?;
        if !exists {
            return Ok(vec![]);
        }
        let rows: Vec<(String, String, String)> =
            sqlx::query_as("SELECT id,name,access_policy FROM share_devices ORDER BY created_at")
                .fetch_all(pool)
                .await?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, name, s)| {
                let access = serde_json::from_str::<DeviceAccess>(&s).ok()?;
                (!access.restricted()).then(|| json!({"id":id,"name":name}))
            })
            .collect())
    }
}

async fn catalog(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
) -> ApiResult<Value> {
    let host = owner(&who);
    let book = live.book().await?;
    let devices = if host { live.devices().await? } else { vec![] };
    let sources = if host {
        book.sources.iter().map(|s| s.view()).collect::<Vec<_>>()
    } else {
        vec![]
    };
    let recordings: Vec<_> = book
        .recordings
        .iter()
        .rev()
        .filter(|r| r.visible(&book, &who))
        .collect();
    Ok(Json(
        json!({"admin":host,"workspaceId":live.svc.workspace_id(),"settings":book.settings,
        "sources":sources,"channels":book.channels_for(&who),"recordings":recordings,"devices":devices,
        "ffmpeg":live.svc.ffmpeg().is_some()}),
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Guide {
    channel_id: String,
}
async fn guide(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiQuery(q): ApiQuery<Guide>,
) -> ApiResult<Value> {
    let book = live.book().await?;
    let catchup = book.channel(&q.channel_id)?.lines.iter().any(|l| {
        !l.entry.catchup.is_empty() && book.source(&l.source_id).is_ok_and(|s| s.allowed(&who))
    });
    let rows = live.programmes(&book, &who, &q.channel_id).await?;
    let clock = now();
    let programs: Vec<_> = rows
        .into_iter()
        .map(|p| {
            json!({"title":p.title,"description":p.description,
        "start":p.start,"end":p.end,"catchup":catchup && p.end<=clock && p.start>=clock-7*86400})
        })
        .collect();
    Ok(Json(json!({"programs":programs})))
}

async fn logo(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(cid): Path<String>,
) -> std::result::Result<Response, ApiError> {
    let book = live.book().await?;
    let (source, line) = book.select(&who, &cid, "")?;
    let u = network::http(&line.entry.logo, source.lan)?;
    let _permit = live.logos.acquire().await.map_err(|_| catalog::missing())?;
    let (_, data) = network::download(live.client()?, u, 2 * 1024 * 1024).await?;
    let mime = if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if data.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if data.starts_with(b"GIF89a") || data.starts_with(b"GIF87a") {
        "image/gif"
    } else {
        return Err(bad("无法读取台标").into());
    };
    Ok(([(header::CONTENT_TYPE, mime)], data).into_response())
}
async fn privacy(req: Request, next: Next) -> Response {
    let mut r = next.run(req).await;
    let h = r.headers_mut();
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    r
}
pub(crate) fn routes(svc: &AppService) -> (Router<AppState>, Router<AppState>) {
    let live = Live::instance(svc);
    let listener = playback::Listener(Arc::new(()));
    let api = Router::new()
        .route("/api/live/catalog", get(catalog))
        .route("/api/live/guide", get(guide))
        .route("/api/live/logo/{id}", get(logo))
        .route("/api/live/sources", post(sources::create))
        .route(
            "/api/live/sources/{id}",
            put(sources::update).delete(sources::remove),
        )
        .route("/api/live/sources/{id}/refresh", post(sources::refresh))
        .route(
            "/api/live/channels/{id}",
            put(sources::channel).delete(sources::delete_channel),
        )
        .route("/api/live/settings", put(sources::settings))
        .route("/api/live/export", get(sources::export))
        .route("/api/live/play", post(playback::play))
        .route("/api/live/stop", post(playback::stop))
        .route("/api/live/probe", post(playback::probe))
        .route("/api/live/recordings", post(recordings::schedule))
        .route("/api/live/recordings/{id}/stop", post(recordings::stop))
        .route("/api/live/recordings/{id}", delete(recordings::delete))
        .layer(DefaultBodyLimit::max(20 * 1024 * 1024))
        .layer(Extension(live.clone()))
        .layer(Extension(listener.clone()))
        .layer(middleware::from_fn(privacy));
    let media = Router::new()
        .route("/api/live/stream/{ticket}/{file}", get(playback::media))
        .layer(Extension(live))
        .layer(Extension(listener))
        .layer(middleware::from_fn(privacy));
    (api, media)
}
