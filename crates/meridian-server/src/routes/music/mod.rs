//! Optional music routes, scoped to one running AppService (desktop and LAN share it).
mod handoff;
#[cfg(feature = "downloads")]
mod jobs;
mod media;
mod network;
mod provider;
mod sources;
pub(crate) mod sync;
use super::sync_public;

use crate::{
    error::{ApiError, ApiJson, ApiQuery, ApiResult},
    http::AppState,
};
use axum::{
    extract::{DefaultBodyLimit, Extension, Path, State},
    routing::{delete, get, post},
    Json, Router,
};
use meridian_core::{
    models::ClientIdentity,
    modules::music::{Browse, Monitor, Page, Scan},
    AppService, CoreError,
};
use provider::Search;
use serde::Deserialize;
use serde_json::{json, Value};
use sources::Settings;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, OnceLock, Weak},
};
use tokio::sync::Semaphore;

type Result<T> = std::result::Result<T, CoreError>;
fn bad(s: &str) -> CoreError {
    CoreError::bad_request(s)
}
fn local(c: &ClientIdentity) -> bool {
    c.local && c.device_id.is_none()
}
fn admin(c: &ClientIdentity) -> Result<()> {
    if !local(c) {
        return Err(CoreError::forbidden("请在主机管理音乐源和目录"));
    }
    Ok(())
}

struct Music {
    scan: Scan,
    monitor: Monitor,
    #[cfg(feature = "downloads")]
    tasks: jobs::Tasks,
    transport: OnceLock<reqwest::Client>,
    requests: Semaphore,
    background_requests: Semaphore,
    art_slots: Semaphore,
    keys: Mutex<HashMap<String, String>>,
    offers: Mutex<HashMap<String, handoff::Offer>>,
    changes: tokio::sync::Mutex<()>,
    catalogs: provider::Catalogs,
    entries: Mutex<VecDeque<(std::time::Instant, provider::Entry)>>,
    artwork: Mutex<VecDeque<(String, Option<axum::body::Bytes>)>>,
}
impl Music {
    fn new() -> Self {
        Self {
            scan: Scan::default(),
            monitor: Monitor::default(),
            #[cfg(feature = "downloads")]
            tasks: Default::default(),
            transport: OnceLock::new(),
            requests: Semaphore::new(6),
            // Two slots remain available for an immediate play / seek even
            // when several authorized clients search at the same time.
            background_requests: Semaphore::new(4),
            art_slots: Semaphore::new(3),
            keys: Default::default(),
            offers: Default::default(),
            changes: Default::default(),
            catalogs: Default::default(),
            entries: Default::default(),
            artwork: Default::default(),
        }
    }
    fn client(&self) -> Result<reqwest::Client> {
        if let Some(c) = self.transport.get() {
            return Ok(c.clone());
        }
        let client = network::client()?;
        let _ = self.transport.set(client.clone());
        Ok(client)
    }
    fn runtime(service: &AppService) -> Arc<Self> {
        // A root switch creates a new workspace ID even if a previous server is still draining.
        static REGISTRY: OnceLock<Mutex<HashMap<String, Weak<Music>>>> = OnceLock::new();
        let mut map = REGISTRY
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.strong_count() > 0);
        if let Some(m) = map.get(service.workspace_id()).and_then(Weak::upgrade) {
            return m;
        }
        let m = Arc::new(Self::new());
        map.insert(service.workspace_id().to_string(), Arc::downgrade(&m));
        m
    }
}

pub(crate) fn routes(service: &AppService) -> Router<AppState> {
    let router = Router::new()
        .route("/api/music/library", get(library))
        .route("/api/music/handoff", post(handoff::handoff))
        .route("/api/music/tracks", get(tracks))
        .route("/api/music/folders", post(add_folder))
        .route("/api/music/folders/{id}", delete(remove_folder))
        .route("/api/music/scan", post(scan))
        .route("/api/music/watch", post(watch))
        .route("/api/music/sources", post(save_source))
        .route("/api/music/sources/{id}", delete(remove_source))
        .route("/api/music/sources/{id}/tracks", get(browse))
        .route("/api/music/media", get(media::media))
        .route("/api/music/lyrics", get(media::lyrics));
    #[cfg(feature = "downloads")]
    let router = router.merge(jobs::routes());
    router
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(Extension(Music::runtime(service)))
}

async fn library(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
) -> ApiResult<Value> {
    let host = local(&who);
    // Snapshot progress before reading counts. A completed status must never
    // be paired with counts sampled before the final batch committed.
    let progress = m.scan.status();
    let mut collection = state.service.music_collection(host).await?;
    let identity = crate::identity::load(&state.service).await?;
    collection.key = format!("{}:{}", identity.server_id.simple(), identity.root_id);
    let watch = m
        .monitor
        .configure(&state.service, &m.scan, &collection.folders, None)
        .await?;
    let sources = m.sources(&state.service, host).await?;
    Ok(Json(
        json!({"admin":host,"device":who.device_id,"workspaceId":state.service.workspace_id(),"collection":collection,"sources":sources,
        "scan":progress,"watch":watch,"downloads":cfg!(feature="downloads")}),
    ))
}
async fn tracks(State(state): State<AppState>, ApiQuery(q): ApiQuery<Browse>) -> ApiResult<Page> {
    Ok(Json(state.service.music_page(q).await?))
}
#[derive(Deserialize)]
struct AddFolder {
    path: String,
}
async fn add_folder(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<AddFolder>,
) -> ApiResult<Value> {
    admin(&who)?;
    let _lock = m.changes.lock().await;
    if m.scan.status().running {
        return Err(ApiError(CoreError::conflict(
            "请等本次扫描结束后再添加目录",
        )));
    }
    let id = state.service.music_add_folder(body.path).await?;
    m.scan.start(state.service.clone(), Some(id.clone()))?;
    m.monitor
        .configure(
            &state.service,
            &m.scan,
            &state.service.music_collection(true).await?.folders,
            None,
        )
        .await?;
    Ok(Json(json!({"id":id})))
}
async fn remove_folder(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    let _lock = m.changes.lock().await;
    if m.scan.status().running {
        return Err(ApiError(CoreError::conflict("请先停止音乐目录扫描")));
    }
    state.service.music_remove_folder(&id).await?;
    m.monitor
        .configure(
            &state.service,
            &m.scan,
            &state.service.music_collection(true).await?.folders,
            None,
        )
        .await?;
    Ok(Json(json!({"removed":true})))
}
#[derive(Deserialize)]
struct Command {
    cancel: bool,
}
async fn scan(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<Command>,
) -> ApiResult<Value> {
    admin(&who)?;
    let _lock = m.changes.lock().await;
    if body.cancel {
        m.scan.stop()
    } else {
        m.scan.start(state.service, None)?;
    }
    Ok(Json(json!(m.scan.status())))
}
#[derive(Deserialize)]
struct Watch {
    enabled: bool,
}
async fn watch(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<Watch>,
) -> ApiResult<Value> {
    admin(&who)?;
    let _lock = m.changes.lock().await;
    let outcome = m
        .monitor
        .configure(
            &state.service,
            &m.scan,
            &state.service.music_collection(true).await?.folders,
            Some(body.enabled),
        )
        .await?;
    state.service.publish("music");
    Ok(Json(json!(outcome)))
}

async fn save_source(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<Settings>,
) -> ApiResult<Value> {
    admin(&who)?;
    Ok(Json(
        json!({"id":m.save_source(&state.service,body).await?}),
    ))
}
async fn remove_source(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    m.remove_source(&state.service, &id).await?;
    Ok(Json(json!({"removed":true})))
}
async fn browse(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(who): Extension<ClientIdentity>,
    Path(id): Path<String>,
    ApiQuery(q): ApiQuery<Search>,
) -> ApiResult<Page> {
    let src = m.source(&state.service, &id, local(&who), None).await?;
    let page = m.browse(&src, q).await?;
    // A slow reply must not promote a previously shared or superseded source.
    m.source(&state.service, &id, local(&who), Some(&src.revision))
        .await?;
    Ok(Json(page))
}
