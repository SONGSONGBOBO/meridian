use super::batch::{apply_batch, is_paused, mark_dirty, Pending, PendingHint};
use super::path::{bounded_error, classify_path, validate_root, Scope};
use super::schedule::{next_wake, CheckpointSchedule, DEBOUNCE, MAX_BATCH_DELAY};
use super::ActiveIndex;
use crate::platform::runtime::AppInner;
use crate::service::AppService;
use notify::{
    event::{CreateKind, Event, EventKind, ModifyKind, RemoveKind, RenameMode},
    Config, RecommendedWatcher, RecursiveMode, Watcher as NotifyWatcher, WatcherKind,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const EVENT_BUFFER: usize = 512;

pub(super) async fn run(
    weak: Weak<AppInner>,
    shutdown: CancellationToken,
    active: ActiveIndex,
    data_dir: PathBuf,
    cancel: CancellationToken,
    watching: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
) {
    if cancel.is_cancelled() || shutdown.is_cancelled() || !is_current(&weak, &active).await {
        return;
    }
    let root = active.canonical.clone();
    let setup_root = root.clone();
    let setup_data_dir = data_dir.clone();
    let setup =
        tokio::task::spawn_blocking(move || create_event_source(&setup_root, &setup_data_dir))
            .await;
    let event_source = match setup {
        Ok(Ok(source)) => source,
        Ok(Err(message)) => {
            startup_failed(&weak, &watching, &error, message);
            return;
        }
        Err(cause) => {
            startup_failed(
                &weak,
                &watching,
                &error,
                bounded_error("文件监听启动失败", cause),
            );
            return;
        }
    };
    if cancel.is_cancelled() || shutdown.is_cancelled() || !is_current(&weak, &active).await {
        return;
    }
    let EventSource {
        _watcher,
        mut events,
        overflow,
    } = event_source;
    watching.store(true, Ordering::Release);
    publish(&weak, "files");

    let mut needs_recheck = active.dirty.load(Ordering::Acquire);
    let mut pending = Pending::default();
    let mut last_event = None;
    let mut first_event = None;
    let mut schedule = CheckpointSchedule::default();

    loop {
        if cancel.is_cancelled() || shutdown.is_cancelled() {
            break;
        }
        let Some(paused) = current_paused(&weak) else {
            break;
        };
        if overflow.swap(false, Ordering::AcqRel) {
            pending.overflow();
        }
        if !paused && pending.dirty {
            pending.dirty = false;
            needs_recheck = true;
            if mark_dirty(&active) {
                publish(&weak, "files");
            }
        }

        let now = Instant::now();
        let batch_ready = !paused
            && !pending.is_empty()
            && (last_event.is_some_and(|at| now >= at + DEBOUNCE)
                || first_event.is_some_and(|at| now >= at + MAX_BATCH_DELAY));
        if batch_ready {
            if !is_current(&weak, &active).await {
                break;
            }
            let Some(inner) = weak.upgrade() else {
                break;
            };
            let batch = pending.take_batch();
            let batch_active = active.clone();
            let batch_root = root.clone();
            let batch_data_dir = data_dir.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                apply_batch(&inner, &batch_active, &batch_root, &batch_data_dir, batch)
            })
            .await;
            let result = match outcome {
                Ok(result) => result,
                Err(cause) => {
                    fail_watch(
                        &weak,
                        &active,
                        &watching,
                        &error,
                        bounded_error("文件索引增量批次失败", cause),
                    );
                    return;
                }
            };
            pending.restore(result.remaining);
            needs_recheck |= result.needs_recheck;
            let mut notify = result.dirty_changed;
            if result.changed {
                schedule.note_change(Instant::now());
                notify = true;
            }
            if notify {
                publish(&weak, "files");
            }
            if let Some(message) = result.fatal {
                fail_watch(&weak, &active, &watching, &error, message);
                return;
            }
            if pending.is_empty() && !result.deferred {
                last_event = None;
                first_event = None;
            } else if first_event.is_none() {
                first_event = Some(Instant::now());
            }
            continue;
        }

        let now = Instant::now();
        if !paused && schedule.due.is_some_and(|due| now >= due) {
            if !is_current(&weak, &active).await {
                break;
            }
            let check_root = root.clone();
            let check_data_dir = data_dir.clone();
            let checked =
                tokio::task::spawn_blocking(move || validate_root(&check_root, &check_data_dir))
                    .await;
            match checked {
                Ok(Ok(())) => {}
                Ok(Err(message)) => {
                    fail_watch(&weak, &active, &watching, &error, message);
                    return;
                }
                Err(cause) => {
                    fail_watch(
                        &weak,
                        &active,
                        &watching,
                        &error,
                        bounded_error("文件监听目录校验失败", cause),
                    );
                    return;
                }
            }
            match save_checkpoint(&weak, &active).await {
                SaveResult::Saved => {
                    schedule.saved(Instant::now());
                    set_error(&error, None);
                    if needs_recheck {
                        active.dirty.store(true, Ordering::Release);
                    } else {
                        active.dirty.store(false, Ordering::Release);
                    }
                    publish(&weak, "files");
                    continue;
                }
                SaveResult::Deferred => continue,
                SaveResult::Gone => break,
                SaveResult::Failed(message) => {
                    schedule.failed(Instant::now());
                    mark_dirty(&active);
                    set_error(&error, Some(message));
                    publish(&weak, "files");
                }
            }
        }

        let Some(paused) = current_paused(&weak) else {
            break;
        };
        let wake = next_wake(
            Instant::now(),
            paused,
            &pending,
            last_event,
            first_event,
            schedule.due,
        );
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = shutdown.cancelled() => break,
            item = events.recv() => {
                let Some(item) = item else {
                    fail_watch(
                        &weak,
                        &active,
                        &watching,
                        &error,
                        "文件监听通道已关闭，请重新建立索引".into(),
                    );
                    return;
                };
                match item {
                    Ok(event) => {
                        let Some(inner) = weak.upgrade() else {
                            break;
                        };
                        let paused = is_paused(&inner);
                        match ingest_event(event, &root, &data_dir, &mut pending) {
                            Ok(activity) => {
                                if activity {
                                    let now = Instant::now();
                                    last_event = Some(now);
                                    if first_event.is_none() {
                                        first_event = Some(now);
                                    }
                                }
                                drop(inner);
                                if pending.dirty && !paused {
                                    pending.dirty = false;
                                    needs_recheck = true;
                                    if mark_dirty(&active) {
                                        publish(&weak, "files");
                                    }
                                }
                            }
                            Err(message) => {
                                drop(inner);
                                fail_watch(&weak, &active, &watching, &error, message);
                                return;
                            }
                        }
                    }
                    Err(cause) => {
                        fail_watch(
                            &weak,
                            &active,
                            &watching,
                            &error,
                            bounded_error("文件监听失败", cause),
                        );
                        return;
                    }
                }
            }
            _ = wait_optional(wake) => {}
        }
    }
    watching.store(false, Ordering::Release);
}

struct EventSource {
    _watcher: RecommendedWatcher,
    events: mpsc::Receiver<notify::Result<Event>>,
    overflow: Arc<AtomicBool>,
}

fn create_event_source(root: &Path, data_dir: &Path) -> Result<EventSource, String> {
    validate_root(root, data_dir)?;
    if <RecommendedWatcher as NotifyWatcher>::kind() == WatcherKind::PollWatcher {
        return Err("当前平台没有可用的原生文件监听".into());
    }
    let (events_tx, events) = mpsc::channel(EVENT_BUFFER);
    let overflow = Arc::new(AtomicBool::new(false));
    let callback_tx = events_tx.clone();
    let callback_overflow = Arc::clone(&overflow);
    let mut watcher = <RecommendedWatcher as NotifyWatcher>::new(
        move |result| {
            if let Err(mpsc::error::TrySendError::Full(_)) = callback_tx.try_send(result) {
                callback_overflow.store(true, Ordering::Release);
            }
        },
        Config::default().with_follow_symlinks(false),
    )
    .map_err(|error| bounded_error("无法创建文件监听器", error))?;
    drop(events_tx);
    <RecommendedWatcher as NotifyWatcher>::watch(&mut watcher, root, RecursiveMode::Recursive)
        .map_err(|error| bounded_error("无法监听索引目录", error))?;
    Ok(EventSource {
        _watcher: watcher,
        events,
        overflow,
    })
}

fn ingest_event(
    event: Event,
    root: &Path,
    data_dir: &Path,
    pending: &mut Pending,
) -> Result<bool, String> {
    if event.need_rescan() {
        pending.dirty = true;
        return Ok(true);
    }
    let kind = event.kind;
    match kind {
        EventKind::Access(_) => return Ok(false),
        EventKind::Other
        | EventKind::Create(CreateKind::Folder | CreateKind::Other)
        | EventKind::Remove(RemoveKind::Folder | RemoveKind::Other)
        | EventKind::Modify(ModifyKind::Other)
        | EventKind::Modify(ModifyKind::Name(RenameMode::Other)) => {
            pending.dirty = true;
            return Ok(true);
        }
        EventKind::Any
        | EventKind::Create(CreateKind::Any | CreateKind::File)
        | EventKind::Remove(RemoveKind::Any | RemoveKind::File)
        | EventKind::Modify(
            ModifyKind::Any
            | ModifyKind::Data(_)
            | ModifyKind::Metadata(_)
            | ModifyKind::Name(
                RenameMode::Any | RenameMode::From | RenameMode::To | RenameMode::Both,
            ),
        ) => {}
    }
    if event.paths.is_empty() {
        pending.dirty = true;
        return Ok(true);
    }
    if matches!(kind, EventKind::Modify(ModifyKind::Name(RenameMode::Both))) {
        if event.paths.len() != 2 {
            pending.dirty = true;
            return Ok(true);
        }
        let mut paths = event.paths.into_iter();
        let from = paths.next().unwrap_or_default();
        let to = paths.next().unwrap_or_default();
        let first = add_scoped_path(root, data_dir, from, PendingHint::remove_only(), pending)?;
        let second = add_scoped_path(root, data_dir, to, PendingHint::upsert_only(), pending)?;
        return Ok(first || second);
    }
    let hint = match kind {
        EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
            PendingHint::remove_only()
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => PendingHint {
            unpaired_rename: true,
            ..PendingHint::upsert_only()
        },
        _ => PendingHint::upsert_only(),
    };
    let mut activity = false;
    for path in event.paths {
        activity |= add_scoped_path(root, data_dir, path, hint, pending)?;
    }
    Ok(activity)
}

fn add_scoped_path(
    root: &Path,
    data_dir: &Path,
    path: PathBuf,
    hint: PendingHint,
    pending: &mut Pending,
) -> Result<bool, String> {
    match classify_path(root, data_dir, &path) {
        Scope::Root => Err("监听目录本身发生变化，请重新建立索引".into()),
        Scope::Unsafe => {
            pending.dirty = true;
            Ok(true)
        }
        Scope::Inside => {
            pending.add(path, hint);
            Ok(true)
        }
        Scope::Ignored | Scope::Outside => Ok(false),
    }
}

enum SaveResult {
    Saved,
    Deferred,
    Gone,
    Failed(String),
}

async fn save_checkpoint(weak: &Weak<AppInner>, active: &ActiveIndex) -> SaveResult {
    let Some(inner) = weak.upgrade() else {
        return SaveResult::Gone;
    };
    let service = AppService {
        inner,
        directory_roots: None,
    };
    if is_paused(&service.inner) {
        return SaveResult::Deferred;
    }
    if !service
        .active_file_index()
        .await
        .as_ref()
        .is_some_and(|current| same_index(current, active))
    {
        return SaveResult::Gone;
    }
    match service.checkpoint_file_index(active).await {
        Ok(()) => SaveResult::Saved,
        Err(error) => {
            if !service
                .active_file_index()
                .await
                .as_ref()
                .is_some_and(|current| same_index(current, active))
            {
                SaveResult::Gone
            } else {
                SaveResult::Failed(bounded_error("保存文件索引快照失败", error))
            }
        }
    }
}

async fn is_current(weak: &Weak<AppInner>, active: &ActiveIndex) -> bool {
    let Some(inner) = weak.upgrade() else {
        return false;
    };
    let service = AppService {
        inner,
        directory_roots: None,
    };
    service
        .active_file_index()
        .await
        .as_ref()
        .is_some_and(|current| same_index(current, active))
}

fn same_index(left: &ActiveIndex, right: &ActiveIndex) -> bool {
    left.canonical == right.canonical
        && left.logical == right.logical
        && Arc::ptr_eq(&left.catalog, &right.catalog)
        && Arc::ptr_eq(&left.dirty, &right.dirty)
}

fn current_paused(weak: &Weak<AppInner>) -> Option<bool> {
    weak.upgrade().map(|inner| is_paused(&inner))
}

async fn wait_optional(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => {
            tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn publish(weak: &Weak<AppInner>, kind: &str) {
    if let Some(inner) = weak.upgrade() {
        let service = AppService {
            inner,
            directory_roots: None,
        };
        service.publish(kind);
    }
}

fn startup_failed(
    weak: &Weak<AppInner>,
    watching: &AtomicBool,
    error: &Mutex<Option<String>>,
    message: String,
) {
    watching.store(false, Ordering::Release);
    set_error(error, Some(message));
    publish(weak, "files");
}

fn fail_watch(
    weak: &Weak<AppInner>,
    active: &ActiveIndex,
    watching: &AtomicBool,
    error: &Mutex<Option<String>>,
    message: String,
) {
    active.dirty.store(true, Ordering::Release);
    watching.store(false, Ordering::Release);
    set_error(error, Some(message));
    publish(weak, "files");
}

fn set_error(error: &Mutex<Option<String>>, message: Option<String>) {
    *error.lock().unwrap_or_else(|error| error.into_inner()) = message;
}
