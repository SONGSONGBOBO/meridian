//! One coalesced scan job per invalidation, with stable IDs and differential writes.
mod incremental;
mod scan_policy;

use crate::modules::files::{
    access,
    listing::bracket_tokens,
    paths::{file_key, file_kind_from_name},
};
use crate::{models::*, AppService, CoreError};
use scan_policy::{
    dedupe_physical_roots, is_filesystem_root, is_hidden_metadata, is_hidden_name,
    is_link_or_reparse, normalize_logical_prefix, ScanRoot,
};
use sqlx::{Connection, QueryBuilder, Row, Sqlite};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

const SCAN_MAX_DEPTH: usize = 16;
const BATCH_SIZE: usize = 400;
const MAX_COALESCED_PASSES: usize = 2;
const SCAN_CHECK_ITEMS: usize = 32;
const SCAN_SQL_BUSY_TIMEOUT_MS: i64 = 50;
const GATE_POLL_INTERVAL: Duration = Duration::from_millis(25);
const COALESCE_DELAY: Duration = Duration::from_millis(180);

fn is_sqlite_busy(error: &sqlx::Error) -> bool {
    let sqlx::Error::Database(database) = error else {
        return false;
    };
    if let Some(code) = database.code().and_then(|code| code.parse::<i32>().ok()) {
        if code & 0xff == 5 || code & 0xff == 6 {
            return true;
        }
    }
    let message = database.message().to_ascii_lowercase();
    message.contains("database is locked") || message.contains("database table is locked")
}

fn is_busy_core_error(error: &CoreError) -> bool {
    matches!(error, CoreError::Database(error) if is_sqlite_busy(error))
}

fn library_category_for_kind(kind: &str) -> &'static str {
    match kind {
        "video" => "video",
        "image" => "image",
        "audio" => "audio",
        _ => "other",
    }
}

struct ScannedFile {
    path: String,
    file_name: String,
    category: String,
    file_kind: String,
    size: i64,
    modified_at: i64,
}

struct ScanPass {
    roots: u32,
    truncated: bool,
}

struct ScanPlan {
    roots: Vec<ScanRoot>,
    config: Option<MediaSourceConfig>,
    recursive: bool,
}

impl ScanPlan {
    fn allows_category(&self, category: &str) -> bool {
        self.config
            .as_ref()
            .is_none_or(|config| config.allows_category(category))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanAbort {
    Cancelled,
    Shutdown,
    Superseded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanGate {
    Continue,
    Paused,
    Abort(ScanAbort),
}

enum WalkOutcome {
    Complete(ScanPass),
    Aborted(ScanAbort),
}

enum PassOutcome {
    Complete(LibraryScanResult),
    Aborted(ScanAbort),
}

enum BatchWrite {
    Written(bool),
    Aborted(ScanAbort),
}

fn scanned_file(path: String, name: String, meta: &std::fs::Metadata) -> ScannedFile {
    let file_kind = file_kind_from_name(&name);
    let category = library_category_for_kind(&file_kind);
    scanned_file_with_kind(path, name, file_kind, category, meta)
}

fn scanned_file_with_kind(
    path: String,
    name: String,
    file_kind: String,
    category: &str,
    meta: &std::fs::Metadata,
) -> ScannedFile {
    let modified_at = super::library::modified_ms(meta);
    ScannedFile {
        path,
        file_name: name,
        category: category.to_string(),
        file_kind,
        size: meta.len().min(i64::MAX as u64) as i64,
        modified_at,
    }
}

fn gate_now(svc: &AppService, cancel_epoch: u64) -> ScanGate {
    if svc.inner.shutdown.is_cancelled() {
        return ScanGate::Abort(ScanAbort::Shutdown);
    }
    if svc.inner.media.cancel_epoch() != cancel_epoch {
        return ScanGate::Abort(ScanAbort::Cancelled);
    }
    if svc.inner.media.paused() {
        return ScanGate::Paused;
    }
    if svc.inner.library_dirty.load(Ordering::Acquire) {
        return ScanGate::Abort(ScanAbort::Superseded);
    }
    ScanGate::Continue
}

fn wait_blocking_gate(svc: &AppService, cancel_epoch: u64) -> Result<(), ScanAbort> {
    loop {
        match gate_now(svc, cancel_epoch) {
            ScanGate::Continue => return Ok(()),
            ScanGate::Paused => std::thread::sleep(GATE_POLL_INTERVAL),
            ScanGate::Abort(abort) => return Err(abort),
        }
    }
}

async fn wait_async_gate(svc: &AppService, cancel_epoch: u64) -> Result<(), ScanAbort> {
    loop {
        match gate_now(svc, cancel_epoch) {
            ScanGate::Continue => return Ok(()),
            ScanGate::Paused => tokio::time::sleep(GATE_POLL_INTERVAL).await,
            ScanGate::Abort(abort) => return Err(abort),
        }
    }
}

fn scan_roots_blocking(
    plan: ScanPlan,
    skip_keys: HashSet<String>,
    skip_source_ids: HashSet<String>,
    svc: &AppService,
    id: u64,
    cancel_epoch: u64,
    sender: tokio::sync::mpsc::Sender<Vec<ScannedFile>>,
) -> WalkOutcome {
    let mut files = Vec::with_capacity(BATCH_SIZE);
    let mut discovered = 0usize;
    let mut last = Instant::now();
    let mut visited = 0usize;
    let mut since_check = 0usize;
    let mut truncated = false;
    let scanned_roots = plan.roots.len() as u32;
    let mut queue: VecDeque<_> = plan
        .roots
        .iter()
        .map(|root| (root.canonical.clone(), root.logical_prefix.clone(), 0usize))
        .collect();
    while let Some((dir, logical_dir, depth)) = queue.pop_front() {
        if sender.is_closed() {
            return WalkOutcome::Aborted(ScanAbort::Superseded);
        }
        if let Err(abort) = wait_blocking_gate(svc, cancel_epoch) {
            return WalkOutcome::Aborted(abort);
        }
        let read_dir = match std::fs::read_dir(&dir) {
            Ok(read_dir) => read_dir,
            Err(_) => {
                truncated = true;
                continue;
            }
        };
        for item in read_dir {
            since_check += 1;
            if since_check >= SCAN_CHECK_ITEMS {
                since_check = 0;
                if let Err(abort) = wait_blocking_gate(svc, cancel_epoch) {
                    return WalkOutcome::Aborted(abort);
                }
                if sender.is_closed() {
                    return WalkOutcome::Aborted(ScanAbort::Superseded);
                }
                if files.len() >= BATCH_SIZE || last.elapsed() >= Duration::from_millis(150) {
                    svc.report_discovery(id, visited, discovered, false);
                    if !files.is_empty()
                        && sender
                            .blocking_send(std::mem::replace(
                                &mut files,
                                Vec::with_capacity(BATCH_SIZE),
                            ))
                            .is_err()
                    {
                        return WalkOutcome::Aborted(ScanAbort::Superseded);
                    }
                    std::thread::yield_now();
                    last = Instant::now();
                }
            }
            let Ok(item) = item else {
                truncated = true;
                continue;
            };
            let name = item.file_name().to_string_lossy().to_string();
            if (logical_dir.is_empty() && access::reserved(&name)) || is_hidden_name(&name) {
                continue;
            }
            let Ok(file_type) = item.file_type() else {
                truncated = true;
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let is_dir = file_type.is_dir();
            let mut ordinary_file = None;
            if file_type.is_file() {
                let kind = file_kind_from_name(&name);
                let category = library_category_for_kind(&kind);
                if !plan.allows_category(category) {
                    continue;
                }
                let path = access::join_logical(&logical_dir, &name);
                if skip_keys.contains(&file_key(&path)) {
                    continue;
                }
                let stem = Path::new(&name)
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or(&name);
                if !skip_source_ids.is_empty()
                    && bracket_tokens(stem)
                        .into_iter()
                        .any(|token| skip_source_ids.contains(&token.to_lowercase()))
                {
                    continue;
                }
                ordinary_file = Some((path, kind, category));
            } else if is_dir {
                if !plan.recursive {
                    continue;
                }
            } else {
                continue;
            }
            visited += 1;
            let Ok(meta) = item.metadata() else {
                truncated = true;
                continue;
            };
            if is_link_or_reparse(&meta) || is_hidden_metadata(&meta) {
                continue;
            }
            if meta.is_dir() {
                if !plan.recursive {
                    continue;
                }
                if depth < SCAN_MAX_DEPTH {
                    let logical_child = access::join_logical(&logical_dir, &name);
                    queue.push_back((item.path(), logical_child, depth + 1));
                } else {
                    truncated = true;
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let Some((path, kind, category)) = ordinary_file else {
                continue;
            };
            let file = scanned_file_with_kind(path, name, kind, category, &meta);
            discovered += 1;
            files.push(file);
            if files.len() >= BATCH_SIZE {
                if let Err(abort) = wait_blocking_gate(svc, cancel_epoch) {
                    return WalkOutcome::Aborted(abort);
                }
                svc.report_discovery(id, visited, discovered, false);
                if sender
                    .blocking_send(std::mem::replace(
                        &mut files,
                        Vec::with_capacity(BATCH_SIZE),
                    ))
                    .is_err()
                {
                    return WalkOutcome::Aborted(ScanAbort::Superseded);
                }
                std::thread::yield_now();
                last = Instant::now();
                since_check = 0;
            }
        }
        std::thread::yield_now();
    }
    if let Err(abort) = wait_blocking_gate(svc, cancel_epoch) {
        return WalkOutcome::Aborted(abort);
    }
    if sender.is_closed() {
        return WalkOutcome::Aborted(ScanAbort::Superseded);
    }
    svc.report_discovery(id, visited, discovered, true);
    if !files.is_empty() && sender.blocking_send(files).is_err() {
        return WalkOutcome::Aborted(ScanAbort::Superseded);
    }
    WalkOutcome::Complete(ScanPass {
        roots: scanned_roots,
        truncated,
    })
}

impl AppService {
    fn canonical_scan_roots(roots: Vec<(PathBuf, String)>) -> Result<Vec<ScanRoot>, CoreError> {
        let mut canonical = Vec::with_capacity(roots.len());
        for (path, prefix) in roots {
            let prefix = normalize_logical_prefix(&prefix);
            let canonical_path = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if is_filesystem_root(&path) || is_filesystem_root(&canonical_path) {
                return Err(CoreError::forbidden("不允许扫描或监视文件系统根目录"));
            }
            canonical.push((canonical_path, prefix));
        }
        Ok(dedupe_physical_roots(canonical)
            .into_iter()
            .map(|(canonical, logical_prefix)| ScanRoot {
                canonical,
                logical_prefix,
            })
            .collect())
    }

    fn legacy_scan_roots(&self) -> Result<Vec<ScanRoot>, CoreError> {
        let primary =
            std::fs::canonicalize(&self.inner.root).unwrap_or_else(|_| self.inner.root.clone());
        let mut roots = vec![(primary, String::new())];
        let remote_roots = self
            .inner
            .remote_roots
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        for root in remote_roots {
            let canonical = std::fs::canonicalize(&root.path).unwrap_or(root.path);
            roots.push((
                canonical,
                format!("{}{}", access::REMOTE_ROOT_PREFIX, root.id),
            ));
        }
        Self::canonical_scan_roots(roots)
    }

    fn build_scan_plan(&self) -> Result<ScanPlan, CoreError> {
        let config = self.inner.media.config();
        let Some(config) = config else {
            return Ok(ScanPlan {
                roots: self.legacy_scan_roots()?,
                config: None,
                recursive: true,
            });
        };
        if config.paths.is_empty() {
            return Err(CoreError::conflict("媒体索引已禁用"));
        }
        let roots = Self::canonical_scan_roots(self.resolve_sources(&config)?)?;
        if roots.is_empty() {
            return Err(CoreError::bad_request("未找到可用的媒体来源目录"));
        }
        Ok(ScanPlan {
            roots,
            recursive: config.recursive,
            config: Some(config),
        })
    }

    pub(crate) fn media_watch_roots(&self) -> Result<Vec<PathBuf>, CoreError> {
        let Some(config) = self.inner.media.config() else {
            return Ok(Vec::new());
        };
        if config.paths.is_empty() {
            return Ok(Vec::new());
        }
        let roots = Self::canonical_scan_roots(self.resolve_sources(&config)?)?;
        Ok(roots.into_iter().map(|root| root.canonical).collect())
    }

    pub fn library_scan_progress(&self) -> LibraryScanProgress {
        self.inner.library_scan.borrow().clone()
    }

    /// Claim a scan before returning to HTTP. Other callers join the same job,
    /// including requests arriving before the worker has been polled.
    pub fn request_library_scan(&self, force: bool) -> Result<LibraryScanProgress, CoreError> {
        self.ensure_running()?;
        let config = self.inner.media.config();
        if config
            .as_ref()
            .is_some_and(|config| config.paths.is_empty())
        {
            return Ok(self.library_scan_progress());
        }
        let previous = self.library_scan_progress();
        if previous.running {
            return Ok(previous);
        }
        let previous_dirty = self.inner.library_dirty.load(Ordering::Acquire);
        let mut start = None;
        let mut blocked_busy = false;
        let mut cancel_epoch = 0;
        self.inner.library_scan.send_if_modified(|state| {
            if self.inner.shutdown.is_cancelled() || state.running {
                return false;
            }
            let auto_trigger = match config.as_ref() {
                None => {
                    self.inner.library_dirty.load(Ordering::Acquire)
                        || state.last_result.is_none()
                        || state.error.is_some()
                }
                Some(config) if config.mode == "watch" => {
                    self.inner.library_dirty.load(Ordering::Acquire)
                        || state.last_result.is_none()
                        || state.error.is_some()
                }
                Some(_) => false,
            };
            if !force && !auto_trigger {
                return false;
            }
            if self.inner.media.busy() {
                blocked_busy = true;
                return false;
            }
            cancel_epoch = self.inner.media.cancel_epoch();
            self.inner.library_dirty.store(false, Ordering::Release);
            *state = LibraryScanProgress {
                run_id: state.run_id + 1,
                revision: state.revision + 1,
                content_revision: state.content_revision,
                running: true,
                last_result: state.last_result.take(),
                ..Default::default()
            };
            start = Some(state.clone());
            true
        });
        if blocked_busy {
            return Err(CoreError::conflict("媒体来源配置或维护操作正在进行"));
        }
        let Some(progress) = start else {
            self.ensure_running()?;
            return Ok(self.library_scan_progress());
        };
        let rollback_claim = |id: u64| {
            self.inner.library_scan.send_if_modified(|state| {
                if !state.running || state.run_id != id {
                    return false;
                }
                *state = previous.clone();
                true
            });
            if previous_dirty {
                self.inner.library_dirty.store(true, Ordering::Release);
            }
        };
        let scan_guard = match self.inner.library_scan_lock.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                rollback_claim(progress.run_id);
                return Err(CoreError::conflict("另一个资料库操作正在进行"));
            }
        };
        if self.inner.media.busy() {
            drop(scan_guard);
            rollback_claim(progress.run_id);
            return Err(CoreError::conflict("媒体来源配置或维护操作正在进行"));
        }
        drop(scan_guard);
        let svc = self.clone();
        let id = progress.run_id;
        self.publish("library-scan");
        tokio::spawn(async move {
            svc.run_library_scan(id, cancel_epoch).await;
        });
        Ok(progress)
    }

    async fn completed_scan_result(&self) -> Result<LibraryScanResult, CoreError> {
        let (files, media_files) = self.media_count_snapshot().await?;
        let progress = self.library_scan_progress();
        let mut result = progress.last_result.unwrap_or(LibraryScanResult {
            roots: 0,
            files: 0,
            media_files: 0,
            truncated: false,
            scanned_at: 0,
        });
        result.files = files as u32;
        result.media_files = media_files as u32;
        Ok(result)
    }

    // Synchronous consumers and older HTTP clients continue to wait for completion.
    pub async fn scan_library(&self) -> Result<LibraryScanResult, CoreError> {
        let before = self.library_scan_progress();
        self.request_library_scan(true)?;
        let after = self.library_scan_progress();
        if !after.running && after.run_id == before.run_id {
            return self.completed_scan_result().await;
        }
        self.wait_for_index().await
    }

    pub async fn ensure_library_scanned(&self) -> Result<LibraryScanResult, CoreError> {
        let before = self.library_scan_progress();
        self.request_library_scan(false)?;
        let after = self.library_scan_progress();
        if !after.running && after.run_id == before.run_id {
            return self.completed_scan_result().await;
        }
        self.wait_for_index().await
    }

    pub(crate) async fn drain_library_scan(&self) {
        let mut rx = self.inner.library_scan.subscribe();
        let _ = rx.wait_for(|state| !state.running).await;
    }

    async fn wait_for_index(&self) -> Result<LibraryScanResult, CoreError> {
        let mut rx = self.inner.library_scan.subscribe();
        let status = rx
            .wait_for(|state| !state.running)
            .await
            .map_err(|_| CoreError::conflict("资料库扫描已停止"))?;
        self.ensure_running()?;
        if let Some(message) = &status.error {
            return Err(CoreError::conflict(message.clone()));
        }
        status
            .last_result
            .clone()
            .ok_or_else(|| CoreError::conflict("资料库扫描已停止"))
    }

    fn report_discovery(&self, id: u64, visited: usize, discovered: usize, finished: bool) {
        if self.inner.library_scan.send_if_modified(|state| {
            if !state.running || state.run_id != id {
                return false;
            }
            state.visited = visited as u32;
            state.discovered = discovered as u32;
            if finished {
                state.total_files = Some(state.discovered);
            }
            state.revision += 1;
            true
        }) && (finished || discovered == 0)
        {
            self.publish("library-scan");
        }
    }

    fn start_followup_pass(&self, id: &mut u64) {
        *id += 1;
        let next_id = *id;
        self.inner.library_scan.send_modify(|state| {
            state.revision += 1;
            *state = LibraryScanProgress {
                run_id: next_id,
                revision: state.revision,
                content_revision: state.content_revision,
                running: true,
                last_result: state.last_result.take(),
                ..Default::default()
            };
        });
        self.publish("library-scan");
    }

    fn finish_aborted(&self, abort: ScanAbort) {
        let message = match abort {
            ScanAbort::Shutdown => Some("资料库扫描因服务关闭而中断".to_string()),
            ScanAbort::Cancelled | ScanAbort::Superseded => None,
        };
        self.inner.library_scan.send_modify(|state| {
            state.revision += 1;
            state.running = false;
            state.retry_after = None;
            state.error = message;
        });
        self.publish("library-scan");
        self.publish("library");
    }

    fn finish_error(&self, error: CoreError) {
        tracing::warn!(%error, "library scan interrupted");
        self.inner.library_scan.send_modify(|state| {
            state.revision += 1;
            state.running = false;
            state.retry_after = None;
            state.error = Some("资料库扫描无法完成，已保留现有索引记录。".to_string());
        });
        self.publish("library-scan");
        self.publish("library");
    }

    fn finish_success(&self, result: LibraryScanResult) {
        self.inner.library_scan.send_modify(|state| {
            state.revision += 1;
            state.running = false;
            state.retry_after = None;
            state.error = None;
            state.content_revision = state.revision;
            state.last_result = Some(result);
        });
        self.publish("library-scan");
        self.publish("library");
    }

    async fn coalesce_delay(&self, cancel_epoch: u64) -> Result<(), ScanAbort> {
        let started = Instant::now();
        while started.elapsed() < COALESCE_DELAY {
            if self.inner.shutdown.is_cancelled() {
                return Err(ScanAbort::Shutdown);
            }
            if self.inner.media.cancel_epoch() != cancel_epoch {
                return Err(ScanAbort::Cancelled);
            }
            let remaining = COALESCE_DELAY.saturating_sub(started.elapsed());
            tokio::time::sleep(remaining.min(GATE_POLL_INTERVAL)).await;
        }
        Ok(())
    }

    async fn run_library_scan(&self, mut id: u64, cancel_epoch: u64) {
        let mut passes = 0usize;
        loop {
            passes += 1;
            let outcome = tokio::select! {
                biased;
                _ = self.inner.shutdown.cancelled() => Ok(PassOutcome::Aborted(ScanAbort::Shutdown)),
                pass = self.scan_pass(id, cancel_epoch) => pass,
            };
            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(error) => {
                    self.finish_error(error);
                    return;
                }
            };
            match outcome {
                PassOutcome::Aborted(abort) => match abort {
                    ScanAbort::Superseded if passes < MAX_COALESCED_PASSES => {
                        self.start_followup_pass(&mut id);
                        if let Err(abort) = self.coalesce_delay(cancel_epoch).await {
                            self.finish_aborted(abort);
                            return;
                        }
                        self.inner.library_dirty.store(false, Ordering::Release);
                    }
                    abort => {
                        self.finish_aborted(abort);
                        return;
                    }
                },
                PassOutcome::Complete(result) => {
                    let dirty = self.inner.library_dirty.swap(false, Ordering::AcqRel);
                    if dirty && passes < MAX_COALESCED_PASSES {
                        self.start_followup_pass(&mut id);
                        if let Err(abort) = self.coalesce_delay(cancel_epoch).await {
                            self.finish_aborted(abort);
                            return;
                        }
                        self.inner.library_dirty.store(false, Ordering::Release);
                        continue;
                    }
                    let mut result = result;
                    if dirty {
                        self.inner.library_dirty.store(true, Ordering::Release);
                        result.truncated = true;
                    }
                    if let Err(error) = self.persist_media_scan(&result).await {
                        self.finish_error(error);
                        return;
                    }
                    if dirty {
                        self.inner.library_dirty.store(true, Ordering::Release);
                    }
                    self.finish_success(result);
                    return;
                }
            }
        }
    }

    async fn recv_batch(
        &self,
        receiver: &mut tokio::sync::mpsc::Receiver<Vec<ScannedFile>>,
        cancel_epoch: u64,
    ) -> Result<Option<Vec<ScannedFile>>, ScanAbort> {
        loop {
            wait_async_gate(self, cancel_epoch).await?;
            tokio::select! {
                biased;
                _ = self.inner.shutdown.cancelled() => return Err(ScanAbort::Shutdown),
                _ = tokio::time::sleep(GATE_POLL_INTERVAL) => continue,
                batch = receiver.recv() => {
                    wait_async_gate(self, cancel_epoch).await?;
                    return Ok(batch);
                }
            }
        }
    }

    async fn finish_walker(
        walk: tokio::task::JoinHandle<WalkOutcome>,
        receiver: tokio::sync::mpsc::Receiver<Vec<ScannedFile>>,
    ) -> Result<WalkOutcome, CoreError> {
        drop(receiver);
        walk.await
            .map_err(|error| CoreError::bad_request(format!("资料库目录遍历任务失败：{error}")))
    }

    async fn scan_pass(&self, id: u64, cancel_epoch: u64) -> Result<PassOutcome, CoreError> {
        let plan_service = self.clone();
        let plan = match tokio::task::spawn_blocking(move || plan_service.build_scan_plan())
            .await
            .map_err(|error| CoreError::bad_request(format!("资料库来源解析任务失败：{error}")))?
        {
            Ok(plan) => plan,
            Err(error)
                if self
                    .inner
                    .media
                    .config()
                    .is_some_and(|config| config.paths.is_empty()) =>
            {
                let _ = error;
                return Ok(PassOutcome::Aborted(ScanAbort::Superseded));
            }
            Err(error) => return Err(error),
        };
        let mut conn = self.inner.pool.acquire().await?.detach();
        sqlx::query(&format!("PRAGMA busy_timeout = {SCAN_SQL_BUSY_TIMEOUT_MS}"))
            .execute(&mut conn)
            .await?;
        let mut skip_keys: HashSet<String> = HashSet::new();
        let link_rows = sqlx::query(
            "SELECT file_key, file_rel FROM file_links WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_all(&mut conn)
        .await?;
        for row in link_rows {
            let key: String = row.try_get("file_key")?;
            let rel: String = row.try_get("file_rel")?;
            skip_keys.insert(key);
            skip_keys.insert(file_key(&rel));
        }
        let source_rows = sqlx::query(
            "SELECT source_id FROM videos WHERE source_id IS NOT NULL AND TRIM(source_id) <> ''",
        )
        .fetch_all(&mut conn)
        .await?;
        let mut skip_source_ids: HashSet<String> = HashSet::new();
        for row in source_rows {
            let source_id: String = row.try_get("source_id")?;
            skip_source_ids.insert(source_id.to_lowercase());
        }
        if let Err(abort) = wait_async_gate(self, cancel_epoch).await {
            return Ok(PassOutcome::Aborted(abort));
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel::<Vec<ScannedFile>>(2);
        let svc = self.clone();
        let walk = tokio::task::spawn_blocking(move || {
            scan_roots_blocking(
                plan,
                skip_keys,
                skip_source_ids,
                &svc,
                id,
                cancel_epoch,
                sender,
            )
        });
        sqlx::query(
            "CREATE TEMP TABLE IF NOT EXISTS scan_seen(path TEXT PRIMARY KEY) WITHOUT ROWID",
        )
        .execute(&mut conn)
        .await?;
        sqlx::query("DELETE FROM temp.scan_seen")
            .execute(&mut conn)
            .await?;
        let mut indexed = 0u32;
        let mut media_files = 0u32;
        let mut last_notice = None::<Instant>;
        loop {
            let batch = match self.recv_batch(&mut receiver, cancel_epoch).await {
                Ok(Some(batch)) => batch,
                Ok(None) => break,
                Err(abort) => {
                    let _ = Self::finish_walker(walk, receiver).await;
                    return Ok(PassOutcome::Aborted(abort));
                }
            };
            let changed = match self
                .write_scan_batch(&mut conn, &batch, id, cancel_epoch)
                .await?
            {
                BatchWrite::Written(changed) => changed,
                BatchWrite::Aborted(abort) => {
                    let _ = Self::finish_walker(walk, receiver).await;
                    return Ok(PassOutcome::Aborted(abort));
                }
            };
            let mut keys =
                QueryBuilder::<Sqlite>::new("INSERT OR IGNORE INTO temp.scan_seen(path) ");
            keys.push_values(&batch, |mut builder, file| {
                builder.push_bind(&file.path);
            });
            keys.build().execute(&mut conn).await?;
            for file in batch {
                if file.category != "other" {
                    media_files += 1;
                }
                indexed += 1;
            }
            self.inner.library_scan.send_if_modified(|state| {
                if !state.running || state.run_id != id {
                    return false;
                }
                state.indexed = indexed;
                state.media_files = media_files;
                state.revision += 1;
                if changed {
                    state.content_revision = state.revision;
                }
                true
            });
            if last_notice.is_none_or(|at: Instant| at.elapsed() >= Duration::from_millis(120)) {
                self.publish("library-scan");
                last_notice = Some(Instant::now());
            }
            tokio::task::yield_now().await;
        }
        let walk = match walk
            .await
            .map_err(|error| CoreError::bad_request(format!("资料库目录遍历任务失败：{error}")))?
        {
            WalkOutcome::Complete(pass) => pass,
            WalkOutcome::Aborted(abort) => {
                return Ok(PassOutcome::Aborted(abort));
            }
        };
        if let Err(abort) = wait_async_gate(self, cancel_epoch).await {
            return Ok(PassOutcome::Aborted(abort));
        }
        if !walk.truncated {
            loop {
                if let Err(abort) = wait_async_gate(self, cancel_epoch).await {
                    return Ok(PassOutcome::Aborted(abort));
                }
                let guard = self.inner.library_scan_lock.lock().await;
                match gate_now(self, cancel_epoch) {
                    ScanGate::Continue => {}
                    ScanGate::Paused => {
                        drop(guard);
                        if let Err(abort) = wait_async_gate(self, cancel_epoch).await {
                            return Ok(PassOutcome::Aborted(abort));
                        }
                        continue;
                    }
                    ScanGate::Abort(abort) => {
                        return Ok(PassOutcome::Aborted(abort));
                    }
                }
                let mut tx = match conn.begin_with("BEGIN IMMEDIATE").await {
                    Ok(tx) => tx,
                    Err(error) if is_sqlite_busy(&error) => {
                        drop(guard);
                        tokio::time::sleep(GATE_POLL_INTERVAL).await;
                        continue;
                    }
                    Err(error) => return Err(error.into()),
                };
                match gate_now(self, cancel_epoch) {
                    ScanGate::Continue => {}
                    ScanGate::Paused => {
                        let _ = tx.rollback().await;
                        drop(guard);
                        continue;
                    }
                    ScanGate::Abort(abort) => {
                        let _ = tx.rollback().await;
                        return Ok(PassOutcome::Aborted(abort));
                    }
                }
                let deleted = sqlx::query(
                    "DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root)
                     AND path NOT IN (SELECT path FROM temp.scan_seen)",
                )
                .execute(&mut *tx)
                .await;
                if let Err(error) = deleted {
                    let _ = tx.rollback().await;
                    if is_sqlite_busy(&error) {
                        drop(guard);
                        tokio::time::sleep(GATE_POLL_INTERVAL).await;
                        continue;
                    }
                    return Err(error.into());
                }
                if let Err(error) = self.prune_unshared_library_roots(&mut tx).await {
                    let _ = tx.rollback().await;
                    if is_busy_core_error(&error) {
                        drop(guard);
                        tokio::time::sleep(GATE_POLL_INTERVAL).await;
                        continue;
                    }
                    return Err(error);
                }
                match gate_now(self, cancel_epoch) {
                    ScanGate::Continue => match tx.commit().await {
                        Ok(()) => break,
                        Err(error) if is_sqlite_busy(&error) => {
                            drop(guard);
                            tokio::time::sleep(GATE_POLL_INTERVAL).await;
                            continue;
                        }
                        Err(error) => return Err(error.into()),
                    },
                    ScanGate::Paused => {
                        let _ = tx.rollback().await;
                        drop(guard);
                        continue;
                    }
                    ScanGate::Abort(abort) => {
                        let _ = tx.rollback().await;
                        return Ok(PassOutcome::Aborted(abort));
                    }
                }
            }
        }
        let _ = sqlx::query("DROP TABLE IF EXISTS temp.scan_seen")
            .execute(&mut conn)
            .await;
        Ok(PassOutcome::Complete(LibraryScanResult {
            roots: walk.roots,
            files: indexed,
            media_files,
            truncated: walk.truncated,
            scanned_at: now_ms(),
        }))
    }

    pub(crate) async fn prune_unshared_library_roots(
        &self,
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), CoreError> {
        let allowed = self
            .remote_root_infos()
            .into_iter()
            .map(|root| format!("@root/{}/", root.id))
            .collect::<Vec<_>>();
        sqlx::query(
            "DELETE FROM library_files
             WHERE root_id=(SELECT id FROM active_root)
               AND path >= '@root/' AND path < '@root0'
               AND NOT EXISTS (
                 SELECT 1 FROM json_each(?) AS allowed
                 WHERE substr(library_files.path,1,length(allowed.value))=allowed.value
               )",
        )
        .bind(serde_json::to_string(&allowed)?)
        .execute(conn)
        .await?;
        Ok(())
    }

    async fn media_count_snapshot(&self) -> Result<(i64, i64), CoreError> {
        Ok(sqlx::query_as(
            "SELECT COALESCE(SUM(n),0),
                    COALESCE(SUM(CASE WHEN category IN ('video','audio','image') THEN n ELSE 0 END),0)
             FROM library_counts WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_one(&self.inner.pool)
        .await?)
    }

    async fn refresh_progress_counts(
        &self,
        conn: &mut sqlx::SqliteConnection,
        before_run_id: u64,
    ) -> Result<(), CoreError> {
        let (files, media): (i64, i64) = sqlx::query_as(
            "SELECT COALESCE(SUM(n),0),
                    COALESCE(SUM(CASE WHEN category IN ('video','audio','image') THEN n ELSE 0 END),0)
             FROM library_counts WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_one(&mut *conn)
        .await?;
        self.inner.library_scan.send_if_modified(|state| {
            if state.running || state.run_id != before_run_id {
                return false;
            }
            state.revision += 1;
            state.content_revision = state.revision;
            state.indexed = files as u32;
            state.media_files = media as u32;
            state.total_files = Some(state.indexed);
            state.discovered = state.indexed;
            if let Some(last) = &mut state.last_result {
                last.files = state.indexed;
                last.media_files = state.media_files;
            }
            true
        });
        Ok(())
    }

    async fn write_scan_batch(
        &self,
        conn: &mut sqlx::SqliteConnection,
        batch: &[ScannedFile],
        id: u64,
        cancel_epoch: u64,
    ) -> Result<BatchWrite, CoreError> {
        loop {
            if let Err(abort) = wait_async_gate(self, cancel_epoch).await {
                return Ok(BatchWrite::Aborted(abort));
            }
            let guard = self.inner.library_scan_lock.lock().await;
            match gate_now(self, cancel_epoch) {
                ScanGate::Continue => {}
                ScanGate::Paused => {
                    drop(guard);
                    continue;
                }
                ScanGate::Abort(abort) => return Ok(BatchWrite::Aborted(abort)),
            }
            let stale = {
                let progress = self.inner.library_scan.borrow();
                !progress.running || progress.run_id != id
            };
            if stale {
                return Ok(BatchWrite::Aborted(ScanAbort::Superseded));
            }
            let mut tx = match conn.begin_with("BEGIN IMMEDIATE").await {
                Ok(tx) => tx,
                Err(error) if is_sqlite_busy(&error) => {
                    drop(guard);
                    tokio::time::sleep(GATE_POLL_INTERVAL).await;
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            match gate_now(self, cancel_epoch) {
                ScanGate::Continue => {}
                ScanGate::Paused => {
                    let _ = tx.rollback().await;
                    drop(guard);
                    continue;
                }
                ScanGate::Abort(abort) => {
                    let _ = tx.rollback().await;
                    return Ok(BatchWrite::Aborted(abort));
                }
            }
            let changed = match self.upsert_scanned_files(&mut tx, batch).await {
                Ok(changed) => changed,
                Err(error) if is_busy_core_error(&error) => {
                    let _ = tx.rollback().await;
                    drop(guard);
                    tokio::time::sleep(GATE_POLL_INTERVAL).await;
                    continue;
                }
                Err(error) => return Err(error),
            };
            match gate_now(self, cancel_epoch) {
                ScanGate::Continue => {}
                ScanGate::Paused => {
                    let _ = tx.rollback().await;
                    drop(guard);
                    continue;
                }
                ScanGate::Abort(abort) => {
                    let _ = tx.rollback().await;
                    return Ok(BatchWrite::Aborted(abort));
                }
            }
            match tx.commit().await {
                Ok(()) => return Ok(BatchWrite::Written(changed)),
                Err(error) if is_sqlite_busy(&error) => {
                    drop(guard);
                    tokio::time::sleep(GATE_POLL_INTERVAL).await;
                }
                Err(error) => {
                    return Err(error.into());
                }
            }
        }
    }

    async fn upsert_scanned_files(
        &self,
        conn: &mut sqlx::SqliteConnection,
        batch: &[ScannedFile],
    ) -> Result<bool, CoreError> {
        if batch.is_empty() {
            return Ok(false);
        }
        let mut query =
            QueryBuilder::<Sqlite>::new("WITH b(path,name,category,kind,size,mtime,search) AS (");
        query.push_values(batch, |mut builder, file| {
            builder
                .push_bind(&file.path)
                .push_bind(&file.file_name)
                .push_bind(&file.category)
                .push_bind(&file.file_kind)
                .push_bind(file.size)
                .push_bind(file.modified_at)
                .push_bind(file.path.to_lowercase());
        });
        query
            .push(
                ") INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,modified_at,scanned_at,search_text)
                 SELECT (SELECT id FROM active_root), b.path,b.name,b.category,b.kind,b.size,b.mtime,",
            )
            .push_bind(now_ms())
            .push(
                ",b.search FROM b
                 LEFT JOIN library_files f ON f.root_id=(SELECT id FROM active_root) AND f.path=b.path
                 WHERE f.id IS NULL OR f.size<>b.size OR f.modified_at<>b.mtime
                    OR f.search_text<>b.search OR f.file_kind<>b.kind OR f.category<>b.category
                 ON CONFLICT(root_id,path) DO UPDATE SET file_name=excluded.file_name,
                    category=excluded.category,file_kind=excluded.file_kind,size=excluded.size,
                    modified_at=excluded.modified_at,scanned_at=excluded.scanned_at,
                    search_text=excluded.search_text",
            );
        Ok(query.build().execute(conn).await?.rows_affected() > 0)
    }
}
