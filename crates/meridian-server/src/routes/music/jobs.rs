//! A resumable transport for provider-approved originals. No provider URLs or
//! credentials are written to the job log. Publishing reuses the guarded file API.
use super::{bad, local, media, network, Music, Result};
use crate::{
    error::{ApiError, ApiJson, ApiResult},
    http::AppState,
};
use axum::{
    extract::{Extension, Path, State},
    http::header::{CONTENT_RANGE, ETAG, LAST_MODIFIED},
    routing::{get, post},
    Json, Router,
};
use meridian_core::{
    models::{now_ms, AccessScope, ClientIdentity},
    modules::{
        files::{
            ensure_directory, manage::MAX_UPLOAD_BYTES, normalize_rel, validate_directory_component,
        },
        music::audio_extension,
    },
    platform::share::DevicePermissions,
    AppService, CoreError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{sqlite::SqliteRow, Row};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    fs,
    io::AsyncWriteExt,
    sync::{Mutex, Semaphore},
};
use tokio_util::sync::CancellationToken;

pub(super) struct Tasks {
    // Leave capacity for ordinary transfers and foreground streaming.
    permits: Semaphore,
    bandwidth: Bandwidth,
    active: Mutex<HashMap<String, CancellationToken>>,
    initialized: tokio::sync::OnceCell<()>,
}
impl Default for Tasks {
    fn default() -> Self {
        Self {
            permits: Semaphore::new(2),
            bandwidth: Bandwidth::default(),
            active: Default::default(),
            initialized: Default::default(),
        }
    }
}
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/music/jobs", get(list).post(start))
        .route(
            "/api/music/jobs/bandwidth",
            get(get_bandwidth).post(set_bandwidth),
        )
        .route("/api/music/jobs/{id}/{action}", post(control))
}
// One scheduler per running workspace, shared by its music jobs only. Each
// reservation is short so a new limit, pause or cancellation takes effect promptly.
#[derive(Default)]
struct Bandwidth {
    kib: AtomicU32,
    next: Mutex<Option<tokio::time::Instant>>,
}
impl Bandwidth {
    async fn pace(&self, mut bytes: usize) {
        let slack = Duration::from_millis(40);
        while bytes > 0 {
            let kib = self.kib.load(Ordering::Relaxed);
            if kib == 0 {
                return;
            }
            let part = bytes.min(16 * 1024);
            bytes -= part;
            let until = {
                let mut next = self.next.lock().await;
                let now = tokio::time::Instant::now();
                let base = next
                    .unwrap_or(now)
                    .max(now.checked_sub(slack).unwrap_or(now));
                let end = base + Duration::from_secs_f64(part as f64 / (kib as f64 * 1024.));
                *next = Some(end);
                end
            };
            if until.saturating_duration_since(tokio::time::Instant::now()) >= slack {
                tokio::time::sleep_until(until).await;
            }
        }
    }
}
#[derive(Deserialize)]
struct Limit {
    kib: u32,
}
async fn get_bandwidth(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(c): Extension<ClientIdentity>,
) -> ApiResult<Value> {
    super::admin(&c)?;
    m.tasks.init(&state.service).await?;
    Ok(Json(
        json!({"kib": m.tasks.bandwidth.kib.load(Ordering::Relaxed)}),
    ))
}
async fn set_bandwidth(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(c): Extension<ClientIdentity>,
    ApiJson(Limit { kib }): ApiJson<Limit>,
) -> ApiResult<Value> {
    super::admin(&c)?;
    if !matches!(
        kib,
        0 | 64 | 128 | 256 | 512 | 1024 | 2048 | 4096 | 8192 | 16384
    ) {
        return Err(bad("请选择可用的音乐下载限速").into());
    }
    let _guard = m.changes.lock().await;
    let s = &state.service;
    m.tasks.init(s).await?;
    sqlx::query(
        "INSERT INTO music_bandwidth(root_id,kib) VALUES((SELECT id FROM active_root),?)
        ON CONFLICT(root_id) DO UPDATE SET kib = excluded.kib",
    )
    .bind(i64::from(kib))
    .execute(s.pool())
    .await
    .map_err(CoreError::from)?;
    m.tasks.bandwidth.kib.store(kib, Ordering::Relaxed);
    *m.tasks.bandwidth.next.lock().await = None;
    s.publish("music-jobs");
    Ok(Json(json!({"kib":kib})))
}

struct Owner {
    id: String,
    admin: bool,
    delegated: Option<crate::groups::Watch>,
}
impl Owner {
    fn from(c: ClientIdentity, watch: Option<Extension<crate::groups::Watch>>) -> Self {
        let admin = local(&c);
        let id = if admin {
            "host".to_owned()
        } else if let Some(id) = c.device_id {
            format!("{}:{id}", if watch.is_some() { "group" } else { "device" })
        } else {
            "server".to_owned()
        };
        Self {
            id,
            admin,
            delegated: watch.map(|v| v.0),
        }
    }
    async fn check(&self, state: &AppState) -> Result<()> {
        if state.service.music_shutdown().is_cancelled() {
            return Err(CoreError::conflict("服务已停止"));
        }
        let allowed = |p: DevicePermissions| p.downloads && p.write;
        if self.admin || self.id == "server" {
            return Ok(());
        }
        let store = state.auth.share_devices.as_deref().ok_or_else(revoked)?;
        if let Some(w) = &self.delegated {
            let d = crate::groups::resolve(store, &w.0)
                .await
                .ok_or_else(revoked)?;
            if self.id == format!("group:{}", d.user.id) && allowed(d.user.permissions) {
                return Ok(());
            }
        } else if store.list().into_iter().any(|d| {
            self.id == format!("device:{}", d.id)
                && !d.access.restricted()
                && allowed(d.permissions)
        }) {
            return Ok(());
        }
        Err(revoked())
    }
}
fn revoked() -> CoreError {
    CoreError::forbidden("设备授权已变更，未保存文件")
}
fn absent() -> CoreError {
    CoreError::not_found("下载任务不存在")
}
#[derive(Deserialize)]
struct Start {
    source: String,
    id: String,
    version: String,
    directory: String,
}
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    source: String,
    provider_id: String,
    revision: String,
    title: String,
    artist: String,
    quality: String,
    state: String,
    directory: String,
    done: u64,
    total: Option<u64>,
    path: Option<String>,
    error: Option<String>,
    changed: i64,
    #[serde(skip)]
    validator: Option<String>,
}
impl Job {
    fn row(r: SqliteRow) -> Self {
        Self {
            id: r.get("id"),
            source: r.get("source"),
            provider_id: r.get("provider_id"),
            revision: r.get("revision"),
            title: r.get("title"),
            artist: r.get("artist"),
            quality: r.get("quality"),
            directory: r.get("directory"),
            state: r.get("state"),
            done: r.get::<i64, _>("done").max(0) as u64,
            total: r.get::<Option<i64>, _>("total").map(|v| v as u64),
            validator: r.get("validator"),
            path: r.get("path"),
            error: r.get("error"),
            changed: r.get("changed"),
        }
    }
    fn part(&self, s: &AppService) -> PathBuf {
        s.data_dir()
            .join("music-parts")
            .join(format!("{}.part", self.id))
    }
}
impl Tasks {
    async fn init(&self, s: &AppService) -> Result<()> {
        self.initialized.get_or_try_init(||async{
            sqlx::query("UPDATE music_jobs SET state='paused',error='服务已重启，请确认后继续'
                WHERE root_id=(SELECT id FROM active_root) AND runtime<>? AND state IN ('running','saving','queued')")
                .bind(s.workspace_id()).execute(s.pool()).await?;
            let kib:Option<i64> = sqlx::query_scalar("SELECT kib FROM music_bandwidth WHERE root_id=(SELECT id FROM active_root)")
                .fetch_optional(s.pool()).await?;
            self.bandwidth.kib.store(kib.filter(|v| (64..=16384).contains(v)).unwrap_or(0) as u32, Ordering::Relaxed);
            Ok::<(),CoreError>(())
        }).await?;
        Ok(())
    }
}

async fn list(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(c): Extension<ClientIdentity>,
    watch: Option<Extension<crate::groups::Watch>>,
) -> ApiResult<Vec<Job>> {
    let s = &state.service;
    m.tasks.init(s).await?;
    let owner = Owner::from(c, watch);
    let jobs = sqlx::query(
        "SELECT * FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND owner=?
        ORDER BY state IN ('queued','running','paused','saving') DESC, changed DESC LIMIT 200",
    )
    .bind(&owner.id)
    .fetch_all(s.pool())
    .await
    .map_err(CoreError::from)?;
    Ok(Json(jobs.into_iter().map(Job::row).collect()))
}
async fn start(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(c): Extension<ClientIdentity>,
    watch: Option<Extension<crate::groups::Watch>>,
    ApiJson(input): ApiJson<Start>,
) -> ApiResult<Value> {
    let s = &state.service;
    m.tasks.init(s).await?;
    let owner = Owner::from(c, watch);
    let directory = normalize_rel(&input.directory)?;
    if directory.starts_with('@') || directory.len() > 600 || directory.split('/').count() > 24 {
        return Err(ApiError(bad("请选择主共享目录内的文件夹")));
    }
    if !directory.is_empty() {
        for d in directory.split('/') {
            validate_directory_component(d)?;
        }
    }
    let src = m
        .source(s, &input.source, owner.admin, Some(&input.version))
        .await?;
    if !src.config.downloads {
        return Err(ApiError(CoreError::forbidden("该来源未启用下载")));
    }
    let entry = m
        .resolve(&src, &input.id, super::provider::Lookup::Browse)
        .await?;
    if entry.download.is_none() {
        return Err(ApiError(CoreError::forbidden("该录音未开放下载")));
    }
    let song = entry.row.song;
    let mut map = m.tasks.active.lock().await;
    let count:i64=sqlx::query_scalar("SELECT count(*) FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND state IN ('queued','running','paused','saving')")
        .fetch_one(s.pool()).await.map_err(CoreError::from)?;
    if count >= 100 {
        return Err(ApiError(CoreError::conflict(
            "音乐任务已满，请完成或取消一些任务",
        )));
    }
    let previous:Option<String>=sqlx::query_scalar("SELECT path FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND source=? AND provider_id=?
        AND directory=? AND quality=? AND state='done' ORDER BY changed DESC LIMIT 1")
        .bind(&input.source).bind(&input.id).bind(&directory).bind(&song.quality).fetch_optional(s.pool()).await.map_err(CoreError::from)?;
    if let Some(p) = previous {
        if s.resolve_file_for_read(&p).await.is_ok() {
            return Err(ApiError(CoreError::conflict("所选版本已保存在该目录")));
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let row=sqlx::query("INSERT OR IGNORE INTO music_jobs(id,root_id,owner,source,provider_id,revision,title,artist,directory,quality,state,done,changed,runtime)
          VALUES(?,(SELECT id FROM active_root),?,?,?,?,?,?,?,?,'queued',0,?,?) RETURNING *")
        .bind(&id).bind(&owner.id).bind(&input.source).bind(&input.id).bind(&input.version).bind(song.title).bind(song.artist)
        .bind(directory).bind(song.quality).bind(now_ms()).bind(s.workspace_id()).fetch_optional(s.pool()).await.map_err(CoreError::from)?
        .ok_or_else(||CoreError::conflict("该版本已在下载队列中"))?;
    spawn(&mut map, state, m.clone(), owner, Job::row(row));
    Ok(Json(json!({"id":id})))
}

async fn control(
    State(state): State<AppState>,
    Extension(m): Extension<Arc<Music>>,
    Extension(c): Extension<ClientIdentity>,
    watch: Option<Extension<crate::groups::Watch>>,
    Path((id, action)): Path<(String, String)>,
) -> ApiResult<Value> {
    let owner = Owner::from(c, watch);
    let s = &state.service;
    m.tasks.init(s).await?;
    let mut map = m.tasks.active.lock().await;
    let row = sqlx::query(
        "SELECT * FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND owner=? AND id=?",
    )
    .bind(&owner.id)
    .bind(&id)
    .fetch_optional(s.pool())
    .await
    .map_err(CoreError::from)?
    .ok_or_else(absent)?;
    let mut job = Job::row(row);
    let status = match (action.as_str(), job.state.as_str()) {
        ("pause", "queued" | "running") => "paused",
        ("cancel", "paused" | "queued" | "running" | "error") => "cancelled",
        ("resume", "paused" | "error") => "queued",
        ("forget", "done" | "cancelled" | "error") if !map.contains_key(&id) => {
            sqlx::query(
                "DELETE FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND id=?",
            )
            .bind(&id)
            .execute(s.pool())
            .await
            .map_err(CoreError::from)?;
            let _ = fs::remove_file(job.part(s)).await;
            s.publish("music-jobs");
            return Ok(Json(json!({"removed":true})));
        }
        _ => return Err(ApiError(CoreError::conflict("任务状态已变化，请刷新"))),
    };
    if status == "queued" && map.contains_key(&id) {
        return Err(ApiError(CoreError::conflict(
            "仍在停止上一次下载，请稍候重试",
        )));
    }
    let applied=sqlx::query("UPDATE OR IGNORE music_jobs SET state=?,error=NULL,runtime=?,changed=? WHERE id=? AND root_id=(SELECT id FROM active_root) AND state=?")
        .bind(status).bind(s.workspace_id()).bind(now_ms()).bind(&id).bind(&job.state).execute(s.pool()).await.map_err(CoreError::from)?;
    if applied.rows_affected() != 1 {
        return Err(ApiError(CoreError::conflict("已有同版本任务或状态已改变")));
    }
    if let Some(token) = map.get(&id) {
        token.cancel()
    } else if status == "cancelled" {
        let _ = fs::remove_file(job.part(s)).await;
    }
    s.publish("music-jobs");
    if status == "queued" {
        job.state = status.into();
        spawn(&mut map, state, m.clone(), owner, job)
    }
    Ok(Json(json!({"id":id,"state":status})))
}

fn spawn(
    map: &mut HashMap<String, CancellationToken>,
    state: AppState,
    m: Arc<Music>,
    owner: Owner,
    job: Job,
) {
    let cancel = state.service.music_shutdown().child_token();
    map.insert(job.id.clone(), cancel.clone());
    state.service.publish("music-jobs");
    tokio::spawn(async move {
        let result = run(&state, &m, &owner, &job, &cancel).await;
        let s = &state.service;
        let mut map = m.tasks.active.lock().await;
        if let Err(e) = result {
            let message = match e {
                CoreError::BadRequest(v)
                | CoreError::Forbidden(v)
                | CoreError::Conflict(v)
                | CoreError::NotFound(v)
                | CoreError::ToolUnavailable(v) => v,
                _ => "文件传输失败，请检查网络及保存位置".to_owned(),
            };
            let _=sqlx::query("UPDATE music_jobs SET state=?,error=?,changed=? WHERE root_id=(SELECT id FROM active_root)
                AND id=? AND runtime=? AND state IN ('running','queued','saving')")
                .bind(if cancel.is_cancelled(){"paused"}else{"error"}).bind(message).bind(now_ms())
                .bind(&job.id).bind(s.workspace_id()).execute(s.pool()).await;
        }
        let status: Option<String> =
            sqlx::query_scalar("SELECT state FROM music_jobs WHERE id=? AND runtime=?")
                .bind(&job.id)
                .bind(s.workspace_id())
                .fetch_optional(s.pool())
                .await
                .unwrap_or_default();
        if matches!(status.as_deref(), Some("cancelled" | "done")) {
            let _ = fs::remove_file(job.part(s)).await;
        }
        map.remove(&job.id);
        s.publish("music-jobs");
    });
}

fn stopped() -> CoreError {
    CoreError::conflict("下载已停止")
}
async fn run(
    state: &AppState,
    m: &Music,
    owner: &Owner,
    job: &Job,
    cancel: &CancellationToken,
) -> Result<()> {
    let s = &state.service;
    let _slot = tokio::select! {
        slot=m.tasks.permits.acquire()=>slot.map_err(|_|stopped())?,
        _=cancel.cancelled()=>return Err(stopped()),
    };
    let (track, ext, bytes) = tokio::select! {
        v=transfer(state,m,owner,job)=>v?,
        _=cancel.cancelled()=>return Err(stopped()),
    };
    owner.check(state).await?;
    let active = m.tasks.active.lock().await;
    let guard = m.changes.lock().await;
    // Commit only after both the original authority and source revision are still valid.
    let src = m
        .source(s, &job.source, owner.admin, Some(&job.revision))
        .await?;
    if !src.config.downloads || cancel.is_cancelled() {
        return Err(stopped());
    }
    let changed=sqlx::query("UPDATE music_jobs SET state='saving',done=?,total=? WHERE id=? AND runtime=? AND state='running'")
        .bind(bytes as i64).bind(bytes as i64).bind(&job.id).bind(s.workspace_id()).execute(s.pool()).await?;
    drop(active);
    if changed.rows_affected() != 1 {
        return Err(stopped());
    }
    let root = s.root().to_path_buf();
    let dir = job.directory.clone();
    let dir = tokio::task::spawn_blocking(move || ensure_directory(&root, &dir))
        .await
        .map_err(|_| bad("创建音乐目录失败"))??;
    let filename = media::name(&track, ext);
    let original = fs::File::open(job.part(s)).await?;
    let published = s
        .upload_stream_scoped(AccessScope::Remote, &dir, &filename, false, original)
        .await?;
    drop(guard);
    let note = s
        .music_register_saved(&published.path, &track.song)
        .await
        .err()
        .map(|_| "音频已保存，索引失败，可更新音乐目录");
    sqlx::query("UPDATE music_jobs SET state='done',path=?,changed=?,error=? WHERE id=? AND runtime=? AND state='saving'")
        .bind(&published.path).bind(now_ms()).bind(note).bind(&job.id).bind(s.workspace_id()).execute(s.pool()).await?;
    Ok(())
}

fn validator(r: &reqwest::Response) -> Option<String> {
    r.headers()
        .get(ETAG)
        .filter(|v| v.as_bytes().starts_with(b"\""))
        .or_else(|| r.headers().get(LAST_MODIFIED))
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty() && v.len() <= 256)
        .map(str::to_owned)
}
fn valid_resume(r: &reqwest::Response, offset: u64, job: &Job) -> bool {
    if offset == 0 || r.status() != 206 || validator(r) != job.validator {
        return false;
    }
    let Some(value) = r.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(total) = job.total else { return false };
    total > offset && value == format!("bytes {offset}-{}/{total}", total - 1)
}
async fn transfer(
    state: &AppState,
    m: &Music,
    owner: &Owner,
    job: &Job,
) -> Result<(meridian_core::modules::music::Track, &'static str, u64)> {
    let s = &state.service;
    let limit = s.settings().await?.max_concurrent_downloads.clamp(1, 8) as i64;
    loop {
        let capacity = m.tasks.active.lock().await;
        let busy:i64=sqlx::query_scalar("SELECT
            (SELECT count(*) FROM download_jobs WHERE transfer_root=(SELECT id FROM active_root) AND status IN ('downloading','processing','verifying','resuming','pausing'))
            +(SELECT count(*) FROM music_jobs WHERE root_id=(SELECT id FROM active_root) AND state IN ('running','saving'))")
            .fetch_one(s.pool()).await?;
        if busy < limit {
            if sqlx::query("UPDATE music_jobs SET state='running',changed=? WHERE id=? AND runtime=? AND state='queued'")
                .bind(now_ms()).bind(&job.id).bind(s.workspace_id()).execute(s.pool()).await?.rows_affected()==0{return Err(stopped())}
            break;
        }
        drop(capacity);
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    owner.check(state).await?;
    let src = m
        .source(s, &job.source, owner.admin, Some(&job.revision))
        .await?;
    let e = m
        .resolve(&src, &job.provider_id, super::provider::Lookup::Original)
        .await?;
    let url = e
        .download
        .ok_or_else(|| CoreError::forbidden("此来源没有允许下载的原件"))?;
    if e.row.song.title != job.title
        || e.row.song.artist != job.artist
        || e.row.song.quality != job.quality
    {
        return Err(CoreError::conflict("来源曲目或音质已变化，请重新选择"));
    }
    let path = job.part(s);
    fs::create_dir_all(path.parent().ok_or_else(stopped)?).await?;
    let mut offset = fs::metadata(&path).await.map(|v| v.len()).unwrap_or(0);
    if job.validator.is_none() || job.total.is_none_or(|t| offset >= t) {
        offset = 0
    }
    let client = m.client()?;
    let range = (offset > 0).then(|| format!("bytes={offset}-"));
    let mut response = network::get(
        &client,
        url.clone(),
        src.jamendo(),
        range.as_deref(),
        range.as_ref().and(job.validator.as_deref()),
    )
    .await?;
    if !valid_resume(&response, offset, job) {
        if response.status() != 200 {
            response = network::get(&client, url, src.jamendo(), None, None).await?
        }
        if response.status() != 200 {
            return Err(bad("音乐源未提供完整音频"));
        }
        offset = 0;
    }
    let _ = media::audio_type(response.headers())?;
    let total = if offset > 0 {
        job.total
    } else {
        response.content_length()
    };
    if total.is_some_and(|n| n == 0 || n > MAX_UPLOAD_BYTES as u64) {
        return Err(bad("音频为空或超过 256 MiB"));
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(&path)
        .await?;
    sqlx::query("UPDATE music_jobs SET done=?,total=?,validator=? WHERE id=? AND runtime=? AND state='running'")
        .bind(offset as i64).bind(total.map(|n|n as i64)).bind(validator(&response)).bind(&job.id).bind(s.workspace_id()).execute(s.pool()).await?;
    let mut last = Instant::now();
    let mut checked = last;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| bad("下载中断，可重试继续"))?
    {
        offset += chunk.len() as u64;
        if offset > total.unwrap_or(MAX_UPLOAD_BYTES as u64) {
            return Err(bad("音频长度超出范围"));
        }
        m.tasks.bandwidth.pace(chunk.len()).await;
        if checked.elapsed() >= Duration::from_secs(5) {
            owner.check(state).await?;
            let current = m
                .source(s, &job.source, owner.admin, Some(&job.revision))
                .await?;
            if !current.config.downloads {
                return Err(stopped());
            }
            checked = Instant::now();
        }
        file.write_all(&chunk).await?;
        if last.elapsed() >= Duration::from_millis(750) {
            file.flush().await?;
            sqlx::query(
                "UPDATE music_jobs SET done=? WHERE id=? AND runtime=? AND state='running'",
            )
            .bind(offset as i64)
            .bind(&job.id)
            .bind(s.workspace_id())
            .execute(s.pool())
            .await?;
            last = Instant::now();
        }
    }
    file.flush().await?;
    drop(file);
    if offset == 0 || total.is_some_and(|v| v != offset) {
        return Err(bad("收到的文件不完整"));
    }
    let ext = tokio::task::spawn_blocking(move || audio_extension(&path))
        .await
        .map_err(|_| bad("音频校验失败"))?
        .ok_or_else(|| bad("文件无法识别为有效音频，未写入共享目录"))?;
    Ok((e.row, ext, offset))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn two_transfers_share_the_music_budget() {
        let limit = Bandwidth::default();
        limit.kib.store(128, Ordering::Relaxed);
        let start = Instant::now();
        tokio::join!(limit.pace(32 * 1024), limit.pace(32 * 1024));
        assert!(start.elapsed() >= Duration::from_millis(410));
        limit.kib.store(0, Ordering::Relaxed);
        limit.pace(64 * 1024 * 1024).await;
    }
}
