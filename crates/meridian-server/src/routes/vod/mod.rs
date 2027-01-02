//! On-demand media catalogues. One state per HTTP listener. Source rows
//! live in the host's workspace, never in the client or discovery records.
mod catalog;
pub(crate) mod collection;
mod media;
mod play;
mod quality;
mod search;
mod shelf;
mod sources;
pub(crate) mod sync;
use super::sync_public;
#[cfg(test)]
mod tests;
mod webm;
mod xml;

use crate::http::AppState;
use axum::{
    extract::{DefaultBodyLimit, Extension, Request},
    http::{header, HeaderValue},
    middleware::{self, Next},
    response::Response,
    routing::{get, post, put},
    Router,
};
use meridian_core::{models::ClientIdentity, AppService, CoreError};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, Semaphore};
use uuid::Uuid;

type Result<T> = std::result::Result<T, CoreError>;
type Service = Arc<Vod>;
const MAX_BYTES: usize = 4 * 1024 * 1024;
fn bad(message: impl Into<String>) -> CoreError {
    CoreError::bad_request(message)
}
fn gone() -> CoreError {
    CoreError::not_found("片源已更新、未授权或结果已过期，请重新搜索")
}
fn busy() -> CoreError {
    CoreError::conflict("正在处理其他片源，请稍后重试")
}
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
fn host(who: &ClientIdentity) -> bool {
    who.local && who.device_id.is_none()
}
fn admin(who: &ClientIdentity) -> Result<()> {
    if !host(who) {
        return Err(CoreError::forbidden("只能在主机管理影视源"));
    }
    Ok(())
}
fn client_id(who: &ClientIdentity) -> String {
    match &who.device_id {
        Some(v) => format!("device/{v}"),
        None if host(who) => "local".into(),
        _ => "remote".into(),
    }
}
fn upstream(e: media::Error) -> CoreError {
    match e.0 {
        "network" => bad("无法连接片源，请检查网络、证书或来源的域名配置"),
        "address" => bad("来源地址不受支持，请检查 HTTPS 地址和允许的媒体域名"),
        "rate" => CoreError::conflict(e.1),
        "expired" => gone(),
        _ => bad(e.1),
    }
}

// Entries are partitioned by client as well as by listener. Bound both
// object count and retained bytes, not just the number of sessions.
struct Slot<T> {
    client: String,
    added: Instant,
    size: usize,
    data: Arc<T>,
}
struct Cache<T> {
    items: Mutex<HashMap<String, Slot<T>>>,
    ttl: Duration,
    limit: usize,
    budget: usize,
}
impl<T> Cache<T> {
    fn new(seconds: u64, limit: usize, mb: usize) -> Self {
        Self {
            items: Mutex::default(),
            ttl: Duration::from_secs(seconds),
            limit,
            budget: mb * 1024 * 1024,
        }
    }
    fn put(&self, who: &ClientIdentity, item: T, size: usize) -> Result<String> {
        if size > self.budget {
            return Err(bad("片单过大，请分批导入"));
        }
        let client = client_id(who);
        let mut all = self.items.lock().unwrap_or_else(|p| p.into_inner());
        all.retain(|_, s| s.added.elapsed() < self.ttl);
        while all.len() >= self.limit
            || all.values().map(|s| s.size).sum::<usize>() + size > self.budget
        {
            let oldest = all
                .iter()
                .filter(|(_, s)| s.client == client)
                .min_by_key(|(_, s)| s.added)
                .map(|(k, _)| k.clone())
                .ok_or_else(busy)?;
            all.remove(&oldest);
        }
        let key = id();
        all.insert(
            key.clone(),
            Slot {
                client,
                added: Instant::now(),
                size,
                data: Arc::new(item),
            },
        );
        Ok(key)
    }
    fn get(&self, key: &str, who: Option<&ClientIdentity>) -> Result<Arc<T>> {
        let mut all = self.items.lock().unwrap_or_else(|p| p.into_inner());
        all.retain(|_, s| s.added.elapsed() < self.ttl);
        let slot = all.get(key).ok_or_else(gone)?;
        if who.is_some_and(|w| client_id(w) != slot.client) {
            return Err(gone());
        }
        Ok(slot.data.clone())
    }
    fn stop(&self, key: &str, who: &ClientIdentity) {
        let mut all = self.items.lock().unwrap_or_else(|p| p.into_inner());
        if all.get(key).is_some_and(|s| s.client == client_id(who)) {
            all.remove(key);
        }
    }
}

struct Vod {
    svc: AppService,
    root: OnceCell<String>,
    hits: Cache<search::Batch>,
    series: Cache<search::Book>,
    sessions: Cache<play::Session>,
    covers: search::Covers,
    queries: Semaphore,
    probes: Semaphore,
    transfers: Arc<Semaphore>,
}
impl Vod {
    fn new(svc: &AppService) -> Self {
        Self {
            svc: svc.clone(),
            root: OnceCell::new(),
            hits: Cache::new(1800, 256, 48),
            series: Cache::new(14400, 64, 32),
            sessions: Cache::new(7200, 32, 64),
            covers: search::Covers::new(),
            queries: Semaphore::new(12),
            probes: Semaphore::new(6),
            transfers: Arc::new(Semaphore::new(24)),
        }
    }

    async fn root(&self) -> Result<&String> {
        self.root
            .get_or_try_init(|| sources::initialize(&self.svc))
            .await
    }
}
async fn privacy(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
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
    res
}
pub(crate) fn routes(svc: &AppService) -> (Router<AppState>, Router<AppState>) {
    let vod = Arc::new(Vod::new(svc));
    let api = Router::new()
        .route("/api/vod/sources", get(sources::list).post(sources::create))
        .route("/api/vod/sources/check", post(sources::check))
        .route(
            "/api/vod/sources/{id}",
            put(sources::update)
                .delete(sources::remove)
                .get(sources::edit),
        )
        .route("/api/vod/sources/{id}/refresh", post(sources::refresh))
        .route("/api/vod/search", post(search::search))
        .route("/api/vod/shelf", get(shelf::list))
        .route("/api/vod/mark", post(shelf::mark))
        .route("/api/vod/revisit", post(shelf::revisit))
        .route("/api/vod/forget", post(shelf::forget))
        .route("/api/vod/open", post(search::open))
        .route("/api/vod/poster/{batch}/{index}", get(search::poster))
        .route("/api/vod/probe", post(play::probe))
        .route("/api/vod/play", post(play::play))
        .route("/api/vod/feedback", post(play::feedback))
        .route("/api/vod/stop", post(play::stop))
        .layer(DefaultBodyLimit::max(2 * MAX_BYTES + 16384))
        .layer(Extension(vod.clone()))
        .layer(middleware::from_fn(privacy));
    let stream = Router::new()
        .route("/api/vod/stream/{ticket}/{file}", get(play::stream))
        .layer(Extension(vod))
        .layer(middleware::from_fn(privacy));
    (api, stream)
}
