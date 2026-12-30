//! Workspace-scoped manual file index: lifecycle, persistence and query state.

pub(crate) mod catalog;
#[cfg(all(feature = "everything", windows))]
pub(crate) mod everything;
pub(crate) mod query;
pub(crate) mod watch;

mod commit;
mod control;
mod policy;
mod scan;
mod storage;

use crate::error::CoreError;
use crate::models::{FileIndexCommand, FileIndexStatus};
use crate::service::AppService;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use tokio_util::sync::CancellationToken;

const MAX_CATALOG_MEMORY_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct ActiveIndex {
    pub(crate) canonical: PathBuf,
    pub(crate) logical: String,
    pub(crate) kinds: Vec<String>,
    pub(crate) catalog: Arc<RwLock<catalog::Catalog>>,
    pub(crate) dirty: Arc<AtomicBool>,
}

impl ActiveIndex {
    #[cfg(any(feature = "library", test))]
    pub(super) fn accepts_file(&self, name: &str) -> bool {
        policy::accepts_file(&self.kinds, name)
    }
}

pub(crate) struct FileIndexState {
    lifecycle: tokio::sync::Mutex<LifecycleState>,
    restore_gate: tokio::sync::Mutex<()>,
    snapshot_lock: tokio::sync::Mutex<()>,
    restore_attempted: AtomicBool,
    manual_paused: AtomicBool,
    next_job_id: AtomicU64,
}

impl Default for FileIndexState {
    fn default() -> Self {
        Self {
            lifecycle: tokio::sync::Mutex::new(LifecycleState::default()),
            restore_gate: tokio::sync::Mutex::new(()),
            snapshot_lock: tokio::sync::Mutex::new(()),
            restore_attempted: AtomicBool::new(false),
            manual_paused: AtomicBool::new(false),
            next_job_id: AtomicU64::new(0),
        }
    }
}

#[derive(Default)]
pub(super) struct LifecycleState {
    active: Option<ActiveEntry>,
    running: Option<RunningIndex>,
    error: Option<String>,
    last_visited: u64,
    persisted_bytes: u64,
}

pub(super) struct ActiveEntry {
    index: ActiveIndex,
    built_at: Option<i64>,
    skipped: u64,
    #[cfg(any(feature = "library", test))]
    visited: u64,
    persistent: bool,
    #[cfg(any(feature = "library", test))]
    watch_requested: bool,
    #[cfg(any(feature = "library", test))]
    volume_confirmed: bool,
    guard: Option<watch::Guard>,
}

#[derive(Clone)]
pub(super) struct RunningIndex {
    id: u64,
    source: policy::ResolvedIndexSource,
    persistent: bool,
    watch: bool,
    cancel: CancellationToken,
    progress: Arc<BuildProgress>,
}

#[derive(Default)]
pub(super) struct BuildProgress {
    visited: AtomicU64,
}

struct ActiveStatus {
    index: ActiveIndex,
    built_at: Option<i64>,
    skipped: u64,
    persistent: bool,
}

pub(super) fn playback_paused(service: &AppService) -> bool {
    #[cfg(feature = "library")]
    {
        service.inner.media.playback_paused()
    }
    #[cfg(not(feature = "library"))]
    {
        let _ = service;
        false
    }
}

pub(super) fn index_paused(service: &AppService) -> bool {
    service
        .inner
        .file_index
        .manual_paused
        .load(Ordering::Acquire)
        || playback_paused(service)
}

impl AppService {
    pub async fn file_index_status(&self) -> Result<FileIndexStatus, CoreError> {
        self.ensure_file_index_restored().await;
        let everything_available = self.everything_available().await;
        Ok(self.file_index_status_now(everything_available).await)
    }

    pub async fn file_index_command(
        &self,
        cmd: FileIndexCommand,
    ) -> Result<FileIndexStatus, CoreError> {
        control::handle_file_index_command(self, cmd).await
    }

    pub(crate) async fn active_file_index(&self) -> Option<ActiveIndex> {
        self.ensure_file_index_restored().await;
        self.inner
            .file_index
            .lifecycle
            .lock()
            .await
            .active
            .as_ref()
            .map(|entry| entry.index.clone())
    }

    #[cfg(any(feature = "library", test))]
    pub(crate) async fn checkpoint_file_index(
        &self,
        active: &ActiveIndex,
    ) -> Result<(), CoreError> {
        storage::checkpoint_file_index(self, active).await
    }

    pub(super) async fn ensure_file_index_restored(&self) {
        if self
            .inner
            .file_index
            .restore_attempted
            .load(Ordering::Acquire)
        {
            return;
        }
        let _gate = self.inner.file_index.restore_gate.lock().await;
        self.restore_file_index_locked().await;
    }

    pub(super) async fn restore_file_index_locked(&self) {
        if self
            .inner
            .file_index
            .restore_attempted
            .load(Ordering::Acquire)
        {
            return;
        }
        let already_present = {
            let state = self.inner.file_index.lifecycle.lock().await;
            state.active.is_some() || state.running.is_some()
        };
        if already_present {
            self.inner
                .file_index
                .restore_attempted
                .store(true, Ordering::Release);
            return;
        }
        let service = self.clone();
        let loaded = tokio::task::spawn_blocking(move || {
            match storage::load_snapshot(&service.inner.config.data_dir, &service.inner.root) {
                Ok(Some(snapshot)) => {
                    let disk_bytes = snapshot.disk_bytes;
                    match policy::validate_restored_snapshot(&service, &snapshot.meta) {
                        Ok(source) => Ok::<_, (String, u64)>(Some((snapshot, source))),
                        Err(error) => Err((error, disk_bytes)),
                    }
                }
                Ok(None) => Ok(None),
                Err(error) => Err((
                    format!("无法读取目录索引快照：{error}"),
                    storage::snapshot_disk_bytes(
                        &service.inner.config.data_dir,
                        &service.inner.root,
                    ),
                )),
            }
        })
        .await;
        let outcome = match loaded {
            Ok(result) => result,
            Err(error) => Err((
                format!("目录索引快照恢复任务异常：{error}"),
                storage::snapshot_disk_bytes(&self.inner.config.data_dir, &self.inner.root),
            )),
        };
        match outcome {
            Ok(Some((snapshot, source))) => {
                let index = ActiveIndex {
                    canonical: source.canonical.clone(),
                    logical: source.logical.clone(),
                    kinds: source.kinds.clone(),
                    catalog: Arc::new(RwLock::new(snapshot.catalog)),
                    dirty: Arc::new(AtomicBool::new(true)),
                };
                let watch_requested = snapshot.meta.watch;
                let entry = ActiveEntry {
                    index: index.clone(),
                    built_at: snapshot.meta.built_at,
                    skipped: snapshot.meta.skipped,
                    #[cfg(any(feature = "library", test))]
                    visited: snapshot.meta.visited,
                    persistent: true,
                    #[cfg(any(feature = "library", test))]
                    watch_requested,
                    #[cfg(any(feature = "library", test))]
                    volume_confirmed: source.volume_confirmed,
                    guard: None,
                };
                {
                    let mut state = self.inner.file_index.lifecycle.lock().await;
                    if state.active.is_none() && state.running.is_none() {
                        state.active = Some(entry);
                        state.persisted_bytes = snapshot.disk_bytes;
                        state.last_visited = snapshot.meta.visited;
                    }
                }
                if watch_requested {
                    match watch::start(self, index.clone()) {
                        Ok(guard) => {
                            let mut state = self.inner.file_index.lifecycle.lock().await;
                            if let Some(active) = state.active.as_mut() {
                                if Arc::ptr_eq(&active.index.catalog, &index.catalog) {
                                    active.guard = Some(guard);
                                }
                            }
                        }
                        Err(error) => {
                            let mut state = self.inner.file_index.lifecycle.lock().await;
                            if state.active.as_ref().is_some_and(|active| {
                                Arc::ptr_eq(&active.index.catalog, &index.catalog)
                            }) {
                                state.error = Some(format!("文件监听不可用：{error}"));
                            }
                        }
                    }
                }
            }
            Ok(None) => {}
            Err((error, disk_bytes)) => {
                let mut state = self.inner.file_index.lifecycle.lock().await;
                state.error = Some(format!("目录索引快照恢复失败，请重新构建：{error}"));
                state.persisted_bytes = disk_bytes;
            }
        }
        self.inner
            .file_index
            .restore_attempted
            .store(true, Ordering::Release);
    }

    async fn file_index_status_now(&self, everything_available: bool) -> FileIndexStatus {
        let (
            active,
            running_visited,
            last_visited,
            persisted_bytes,
            watching,
            watcher_error,
            state_error,
        ) = {
            let state = self.inner.file_index.lifecycle.lock().await;
            let active = state.active.as_ref().map(|entry| ActiveStatus {
                index: entry.index.clone(),
                built_at: entry.built_at,
                skipped: entry.skipped,
                persistent: entry.persistent,
            });
            let watching = state
                .active
                .as_ref()
                .is_some_and(|entry| entry.guard.as_ref().is_some_and(|guard| guard.watching()));
            let watcher_error = state
                .active
                .as_ref()
                .and_then(|entry| entry.guard.as_ref())
                .and_then(|guard| guard.error());
            let running_visited = state
                .running
                .as_ref()
                .map(|running| running.progress.visited.load(Ordering::Relaxed));
            (
                active,
                running_visited,
                state.last_visited,
                state.persisted_bytes,
                watching,
                watcher_error,
                state.error.clone(),
            )
        };
        let (files, directories, memory_bytes, dirty) = if let Some(active) = active.as_ref() {
            let catalog = active
                .index
                .catalog
                .read()
                .unwrap_or_else(|error| error.into_inner());
            let (files, directories) = catalog.counts();
            (
                files,
                directories,
                catalog.memory_bytes(),
                active.index.dirty.load(Ordering::Acquire),
            )
        } else {
            (0, 0, 0, false)
        };
        let playback_paused = playback_paused(self);
        let manual_paused = self.inner.file_index.manual_paused.load(Ordering::Acquire);
        let persistent = active.as_ref().is_some_and(|active| active.persistent);
        FileIndexStatus {
            ready: active.is_some(),
            path: active
                .as_ref()
                .map(|active| active.index.logical.clone())
                .unwrap_or_default(),
            persistent,
            kinds: active
                .as_ref()
                .map(|active| active.index.kinds.clone())
                .unwrap_or_default(),
            running: running_visited.is_some(),
            paused: manual_paused || playback_paused,
            playback_paused,
            visited: running_visited.unwrap_or(last_visited),
            files,
            directories,
            memory_bytes,
            disk_bytes: persisted_bytes,
            built_at: active.as_ref().and_then(|active| active.built_at),
            dirty,
            watching,
            watch_supported: cfg!(feature = "library"),
            skipped: active.as_ref().map(|active| active.skipped).unwrap_or(0),
            error: state_error.or(watcher_error),
            everything_compiled: cfg!(all(feature = "everything", windows)),
            everything_available,
        }
    }

    async fn everything_available(&self) -> bool {
        #[cfg(all(feature = "everything", windows))]
        {
            tokio::task::spawn_blocking(everything::available)
                .await
                .unwrap_or(false)
        }
        #[cfg(not(all(feature = "everything", windows)))]
        {
            let _ = self;
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_index_exposes_shared_file_kind_filter() {
        let index = ActiveIndex {
            canonical: PathBuf::new(),
            logical: String::new(),
            kinds: vec!["video".to_string(), "document".to_string()],
            catalog: Arc::new(RwLock::new(catalog::Catalog::new())),
            dirty: Arc::new(AtomicBool::new(false)),
        };
        assert!(index.accepts_file("clip.MP4"));
        assert!(index.accepts_file("report.docx"));
        assert!(!index.accepts_file("song.mp3"));

        let all = ActiveIndex {
            kinds: Vec::new(),
            ..index
        };
        assert!(all.accepts_file("anything.bin"));
    }
}
