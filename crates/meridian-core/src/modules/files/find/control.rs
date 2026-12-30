use super::catalog::Catalog;
use super::policy;
use super::scan::scan_tree;
use super::storage;
use super::{commit, index_paused, BuildProgress, RunningIndex};
use crate::error::CoreError;
use crate::models::{FileIndexCommand, FileIndexStatus};
use crate::service::AppService;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const GATE_POLL: Duration = Duration::from_millis(25);

pub(super) struct BuildOutput {
    pub(super) catalog: Catalog,
    pub(super) visited: u64,
    pub(super) skipped: u64,
}

pub(super) enum ScanStop {
    Aborted,
    Failed(String),
}

pub(super) fn wait_gate_blocking(
    service: &AppService,
    cancel: &CancellationToken,
) -> Result<(), ScanStop> {
    loop {
        if service.inner.shutdown.is_cancelled() || cancel.is_cancelled() {
            return Err(ScanStop::Aborted);
        }
        if !index_paused(service) {
            return Ok(());
        }
        std::thread::sleep(GATE_POLL);
    }
}

pub(super) async fn wait_gate_async(
    service: &AppService,
    cancel: &CancellationToken,
) -> Result<(), ScanStop> {
    loop {
        if service.inner.shutdown.is_cancelled() || cancel.is_cancelled() {
            return Err(ScanStop::Aborted);
        }
        if !index_paused(service) {
            return Ok(());
        }
        tokio::select! {
            _ = service.inner.shutdown.cancelled() => return Err(ScanStop::Aborted),
            _ = cancel.cancelled() => return Err(ScanStop::Aborted),
            _ = tokio::time::sleep(GATE_POLL) => {}
        }
    }
}

pub(super) async fn finish_aborted(service: &AppService, job_id: u64, visited: u64) -> bool {
    let mut state = service.inner.file_index.lifecycle.lock().await;
    let matched = state
        .running
        .as_ref()
        .is_some_and(|running| running.id == job_id);
    if matched {
        state.running = None;
        state.last_visited = visited;
    }
    drop(state);
    if matched {
        service.publish("files");
    }
    matched
}

pub(super) async fn finish_failed(
    service: &AppService,
    job_id: u64,
    visited: u64,
    message: String,
) {
    let mut state = service.inner.file_index.lifecycle.lock().await;
    if !state
        .running
        .as_ref()
        .is_some_and(|running| running.id == job_id)
    {
        return;
    }
    state.running = None;
    state.last_visited = visited;
    state.error = Some(message);
    drop(state);
    service.publish("files");
}

pub(super) async fn handle_file_index_command(
    service: &AppService,
    cmd: FileIndexCommand,
) -> Result<FileIndexStatus, CoreError> {
    service.ensure_running()?;
    let action = cmd.action.trim().to_ascii_lowercase();
    match action.as_str() {
        "build" => start_build(service, &cmd).await,
        "pause" => {
            let changed = !service
                .inner
                .file_index
                .manual_paused
                .swap(true, Ordering::AcqRel);
            if changed {
                service.publish("files");
            }
            service.file_index_status().await
        }
        "resume" => {
            let changed = service
                .inner
                .file_index
                .manual_paused
                .swap(false, Ordering::AcqRel);
            if changed {
                service.publish("files");
            }
            service.file_index_status().await
        }
        "cancel" => {
            let mut changed = false;
            {
                let state = service.inner.file_index.lifecycle.lock().await;
                if let Some(running) = state.running.as_ref() {
                    running.cancel.cancel();
                    changed = true;
                }
            }
            if service
                .inner
                .file_index
                .manual_paused
                .swap(false, Ordering::AcqRel)
            {
                changed = true;
            }
            if changed {
                service.publish("files");
            }
            service.file_index_status().await
        }
        "clear" => clear_index(service).await,
        _ => Err(CoreError::bad_request(
            "无效的目录索引操作，仅支持 build、pause、resume、cancel、clear",
        )),
    }
}

async fn start_build(
    service: &AppService,
    cmd: &FileIndexCommand,
) -> Result<FileIndexStatus, CoreError> {
    let kinds = policy::normalize_filter_kinds(&cmd.kinds)?;
    if cmd.watch && !cmd.persistent {
        return Err(CoreError::bad_request("文件监听仅支持明确勾选的持久索引"));
    }
    {
        let _restore_gate = service.inner.file_index.restore_gate.lock().await;
        service.restore_file_index_locked().await;
    }
    service.ensure_running()?;
    let resolver_service = service.clone();
    let raw_path = cmd.path.clone();
    let confirm_volume = cmd.confirm_volume;
    let watch = cmd.watch;
    let source = tokio::task::spawn_blocking(move || {
        policy::resolve_index_source(&resolver_service, &raw_path, confirm_volume, watch, kinds)
    })
    .await
    .map_err(|error| CoreError::conflict(format!("目录索引路径校验任务异常：{error}")))??;
    service.ensure_running()?;
    let (job_id, job) = {
        let mut state = service.inner.file_index.lifecycle.lock().await;
        if state.running.is_some() {
            return Err(CoreError::conflict(
                "已有目录索引任务正在运行，请先取消或等待完成",
            ));
        }
        let job_id = service
            .inner
            .file_index
            .next_job_id
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1);
        let job = RunningIndex {
            id: job_id,
            source,
            persistent: cmd.persistent,
            watch: cmd.watch,
            cancel: CancellationToken::new(),
            progress: std::sync::Arc::new(BuildProgress::default()),
        };
        state.running = Some(job.clone());
        state.error = None;
        (job_id, job)
    };
    let task_service = service.clone();
    tokio::spawn(async move {
        run_build(task_service, job_id, job).await;
    });
    service.publish("files");
    service.file_index_status().await
}

async fn run_build(service: AppService, job_id: u64, job: RunningIndex) {
    let scan_service = service.clone();
    let scan_source = job.source.clone();
    let scan_cancel = job.cancel.clone();
    let scan_progress = job.progress.clone();
    let scanned = tokio::task::spawn_blocking(move || {
        scan_tree(&scan_service, &scan_source, &scan_cancel, &scan_progress)
    })
    .await;
    let output = match scanned {
        Ok(Ok(output)) => output,
        Ok(Err(ScanStop::Aborted)) => {
            finish_aborted(
                &service,
                job_id,
                job.progress.visited.load(Ordering::Relaxed),
            )
            .await;
            return;
        }
        Ok(Err(ScanStop::Failed(message))) => {
            finish_failed(
                &service,
                job_id,
                job.progress.visited.load(Ordering::Relaxed),
                message,
            )
            .await;
            return;
        }
        Err(error) => {
            finish_failed(
                &service,
                job_id,
                job.progress.visited.load(Ordering::Relaxed),
                format!("目录索引扫描任务异常：{error}"),
            )
            .await;
            return;
        }
    };
    if job.persistent {
        commit::commit_persistent(service, job_id, job, output).await;
    } else {
        commit::commit_temporary(service, job_id, job, output).await;
    }
}

async fn clear_index(service: &AppService) -> Result<FileIndexStatus, CoreError> {
    let _restore_gate = service.inner.file_index.restore_gate.lock().await;
    service
        .inner
        .file_index
        .restore_attempted
        .store(true, Ordering::Release);
    if let Some(cancel) = {
        let state = service.inner.file_index.lifecycle.lock().await;
        state.running.as_ref().map(|running| running.cancel.clone())
    } {
        cancel.cancel();
    }
    let snapshot_guard = service.inner.file_index.snapshot_lock.lock().await;
    let mut state = service.inner.file_index.lifecycle.lock().await;
    if let Some(running) = state.running.take() {
        running.cancel.cancel();
    }
    service
        .inner
        .file_index
        .next_job_id
        .fetch_add(1, Ordering::AcqRel);
    let old = state.active.take();
    state.error = None;
    state.last_visited = 0;
    service
        .inner
        .file_index
        .manual_paused
        .store(false, Ordering::Release);
    match storage::remove_workspace_snapshot(&service.inner.config.data_dir, &service.inner.root) {
        Ok(()) => {
            state.persisted_bytes = 0;
        }
        Err(error) => {
            let message = format!("清除目录索引快照失败：{error}");
            state.error = Some(message);
            state.persisted_bytes =
                storage::snapshot_disk_bytes(&service.inner.config.data_dir, &service.inner.root);
            drop(state);
            drop(snapshot_guard);
            drop(old);
            service.publish("files");
            return Err(CoreError::Io(error));
        }
    }
    drop(state);
    drop(snapshot_guard);
    drop(old);
    service.publish("files");
    service.file_index_status().await
}
