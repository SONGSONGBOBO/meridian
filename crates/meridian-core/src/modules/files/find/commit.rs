use super::control::{finish_aborted, finish_failed, wait_gate_async, BuildOutput};
use super::policy::{self, ResolvedIndexSource};
use super::storage::{self, SnapshotTarget};
use super::{index_paused, watch, ActiveEntry, ActiveIndex, RunningIndex};
use crate::models::now_ms;
use crate::service::AppService;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

async fn verify_source_current(
    service: &AppService,
    source: &ResolvedIndexSource,
) -> Result<(), String> {
    let verify_service = service.clone();
    let verify_source = source.clone();
    tokio::task::spawn_blocking(move || {
        policy::verify_source_stable(&verify_service, &verify_source)
    })
    .await
    .map_err(|error| format!("源目录校验任务异常：{error}"))?
}

pub(super) async fn commit_temporary(
    service: AppService,
    job_id: u64,
    job: RunningIndex,
    output: BuildOutput,
) {
    loop {
        if wait_gate_async(&service, &job.cancel).await.is_err() {
            finish_aborted(
                &service,
                job_id,
                job.progress.visited.load(Ordering::Relaxed),
            )
            .await;
            return;
        }
        if let Err(message) = verify_source_current(&service, &job.source).await {
            finish_failed(&service, job_id, output.visited, message).await;
            return;
        }
        let mut state = service.inner.file_index.lifecycle.lock().await;
        if !state
            .running
            .as_ref()
            .is_some_and(|running| running.id == job_id)
        {
            return;
        }
        if job.cancel.is_cancelled() || service.inner.shutdown.is_cancelled() {
            drop(state);
            finish_aborted(&service, job_id, output.visited).await;
            return;
        }
        if index_paused(&service) {
            drop(state);
            continue;
        }
        if let Err(message) = policy::verify_source_stable(&service, &job.source) {
            drop(state);
            finish_failed(&service, job_id, output.visited, message).await;
            return;
        }
        let active = ActiveIndex {
            canonical: job.source.canonical.clone(),
            logical: job.source.logical.clone(),
            kinds: job.source.kinds.clone(),
            catalog: Arc::new(RwLock::new(output.catalog)),
            dirty: Arc::new(AtomicBool::new(false)),
        };
        let old = state.active.take();
        state.active = Some(ActiveEntry {
            index: active,
            built_at: Some(now_ms()),
            skipped: output.skipped,
            #[cfg(any(feature = "library", test))]
            visited: output.visited,
            persistent: false,
            #[cfg(any(feature = "library", test))]
            watch_requested: false,
            #[cfg(any(feature = "library", test))]
            volume_confirmed: job.source.volume_confirmed,
            guard: None,
        });
        state.running = None;
        state.last_visited = output.visited;
        state.error = None;
        drop(state);
        drop(old);
        service.publish("files");
        return;
    }
}

pub(super) async fn commit_persistent(
    service: AppService,
    job_id: u64,
    job: RunningIndex,
    output: BuildOutput,
) {
    if wait_gate_async(&service, &job.cancel).await.is_err() {
        finish_aborted(&service, job_id, output.visited).await;
        return;
    }
    if let Err(message) = verify_source_current(&service, &job.source).await {
        finish_failed(&service, job_id, output.visited, message).await;
        return;
    }
    {
        let state = service.inner.file_index.lifecycle.lock().await;
        if !state
            .running
            .as_ref()
            .is_some_and(|running| running.id == job_id)
        {
            return;
        }
    }
    if job.cancel.is_cancelled() || service.inner.shutdown.is_cancelled() {
        finish_aborted(&service, job_id, output.visited).await;
        return;
    }
    let built_at = now_ms();
    let staged_target = SnapshotTarget {
        data_dir: service.inner.config.data_dir.clone(),
        primary_root: service.inner.root.clone(),
        logical: job.source.logical.clone(),
        canonical: job.source.canonical.clone(),
        kinds: job.source.kinds.clone(),
        watch: job.watch,
        volume_confirmed: job.source.volume_confirmed,
        built_at: Some(built_at),
        skipped: output.skipped,
        visited: output.visited,
    };
    let catalog = Arc::new(RwLock::new(output.catalog));
    let stage_catalog = catalog.clone();
    let staged = tokio::task::spawn_blocking(move || {
        storage::stage_snapshot(&staged_target, &stage_catalog)
    })
    .await;
    let staged = match staged {
        Ok(Ok(staged)) => staged,
        Ok(Err(error)) => {
            finish_failed(
                &service,
                job_id,
                output.visited,
                format!("无法写入目录索引快照：{error}"),
            )
            .await;
            return;
        }
        Err(error) => {
            finish_failed(
                &service,
                job_id,
                output.visited,
                format!("目录索引快照暂存任务异常：{error}"),
            )
            .await;
            return;
        }
    };
    loop {
        if wait_gate_async(&service, &job.cancel).await.is_err() {
            drop(staged);
            finish_aborted(&service, job_id, output.visited).await;
            return;
        }
        if let Err(message) = verify_source_current(&service, &job.source).await {
            drop(staged);
            finish_failed(&service, job_id, output.visited, message).await;
            return;
        }
        let snapshot_guard = service.inner.file_index.snapshot_lock.lock().await;
        let mut state = service.inner.file_index.lifecycle.lock().await;
        if !state
            .running
            .as_ref()
            .is_some_and(|running| running.id == job_id)
        {
            return;
        }
        if job.cancel.is_cancelled() || service.inner.shutdown.is_cancelled() {
            drop(state);
            drop(snapshot_guard);
            drop(staged);
            finish_aborted(&service, job_id, output.visited).await;
            return;
        }
        if index_paused(&service) {
            drop(state);
            drop(snapshot_guard);
            continue;
        }
        if let Err(message) = policy::verify_source_stable(&service, &job.source) {
            drop(state);
            drop(snapshot_guard);
            drop(staged);
            finish_failed(&service, job_id, output.visited, message).await;
            return;
        }
        if let Err(error) = storage::commit_staged(&staged) {
            drop(state);
            drop(snapshot_guard);
            drop(staged);
            finish_failed(
                &service,
                job_id,
                output.visited,
                format!("无法提交目录索引快照：{error}"),
            )
            .await;
            return;
        }
        let active = ActiveIndex {
            canonical: job.source.canonical.clone(),
            logical: job.source.logical.clone(),
            kinds: job.source.kinds.clone(),
            catalog,
            dirty: Arc::new(AtomicBool::new(false)),
        };
        let old = state.active.take();
        state.active = Some(ActiveEntry {
            index: active.clone(),
            built_at: Some(built_at),
            skipped: output.skipped,
            #[cfg(any(feature = "library", test))]
            visited: output.visited,
            persistent: true,
            #[cfg(any(feature = "library", test))]
            watch_requested: job.watch,
            #[cfg(any(feature = "library", test))]
            volume_confirmed: job.source.volume_confirmed,
            guard: None,
        });
        state.running = None;
        state.last_visited = output.visited;
        state.persisted_bytes = staged.bytes;
        state.error = None;
        if job.watch {
            match watch::start(&service, active) {
                Ok(guard) => {
                    if let Some(entry) = state.active.as_mut() {
                        entry.guard = Some(guard);
                    }
                }
                Err(error) => {
                    state.error = Some(format!("文件监听不可用：{error}"));
                }
            }
        }
        drop(state);
        drop(snapshot_guard);
        drop(staged);
        drop(old);
        service.publish("files");
        return;
    }
}
