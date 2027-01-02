//! Native filesystem watch for configured media sources.

use crate::modules::files::paths::is_link_or_reparse;
use crate::modules::files::{access, listing::skip_entry_name, paths::file_kind_from_name};
use crate::{models::MediaSourceConfig, AppService};
use notify::{
    event::{CreateKind, Event, EventKind, ModifyKind, RemoveKind, RenameMode},
    Config, RecommendedWatcher, RecursiveMode, Watcher,
};
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

#[cfg(target_os = "macos")]
mod macos;

const WATCH_CHANNEL_CAPACITY: usize = 256;
const WATCH_PENDING_LIMIT: usize = 2048;
const WATCH_DEBOUNCE: Duration = Duration::from_millis(180);
const WATCH_TICK: Duration = Duration::from_millis(200);
const WATCH_RETRY_BASE: Duration = Duration::from_secs(3);
const WATCH_RETRY_MAX: Duration = Duration::from_secs(60);
const WATCH_HEALTHY_RESET: Duration = Duration::from_secs(30);
const WATCH_MAX_DEPTH: usize = 17;
const WATCH_ERROR_MAX_CHARS: usize = 240;
const WATCH_OVERFLOW_MESSAGE: &str = "文件监听事件过多，部分变更待手动扫描校验";
const WATCH_ROOT_LOST_MESSAGE: &str = "媒体来源目录暂时不可访问或已变化，正在重新建立监听";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum PathIntent {
    #[default]
    Content,
    Created,
    Removed,
    Renamed,
}

impl PathIntent {
    fn merge(self, other: Self) -> Self {
        fn rank(intent: PathIntent) -> u8 {
            match intent {
                PathIntent::Content => 0,
                PathIntent::Created => 1,
                PathIntent::Removed => 2,
                PathIntent::Renamed => 3,
            }
        }
        if rank(other) >= rank(self) {
            other
        } else {
            self
        }
    }
}

#[derive(Default)]
struct PendingChanges {
    paths: BTreeMap<PathBuf, PathIntent>,
    directory_changed: bool,
    rescan_requested: bool,
    overflowed: bool,
}

impl PendingChanges {
    fn touch(&mut self, path: PathBuf, intent: PathIntent) {
        if self.overflowed {
            return;
        }
        if let Some(existing) = self.paths.get_mut(&path) {
            *existing = existing.merge(intent);
            return;
        }
        if self.paths.len() >= WATCH_PENDING_LIMIT {
            self.overflowed = true;
            return;
        }
        self.paths.insert(path, intent);
    }

    fn mark_incomplete(&mut self) {
        self.paths.clear();
        self.directory_changed = false;
        self.rescan_requested = true;
    }

    fn take_overflow(&mut self) -> bool {
        let overflow = self.overflowed || self.rescan_requested;
        self.overflowed = false;
        self.rescan_requested = false;
        if overflow {
            self.paths.clear();
            self.directory_changed = false;
        }
        overflow
    }

    fn take_directory_changed(&mut self) -> bool {
        std::mem::take(&mut self.directory_changed)
    }
}

fn restore_pending(
    pending: &mut PendingChanges,
    current: (PathBuf, PathIntent),
    rest: impl Iterator<Item = (PathBuf, PathIntent)>,
) {
    pending.touch(current.0, current.1);
    for (path, intent) in rest {
        pending.touch(path, intent);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PathState {
    File,
    Directory,
    Symlink,
    Missing,
    Unreadable,
    Unsafe,
    RootUnavailable,
}

struct WatchParts {
    watcher: RecommendedWatcher,
    events: mpsc::Receiver<notify::Result<Event>>,
    overflow: Arc<AtomicBool>,
    roots: Vec<PathBuf>,
}

struct ActiveWatch {
    _watcher: RecommendedWatcher,
    events: mpsc::Receiver<notify::Result<Event>>,
    overflow: Arc<AtomicBool>,
    roots: Vec<PathBuf>,
    config: MediaSourceConfig,
}

enum WatchExit {
    Shutdown,
    RevisionChanged,
    Retry(String),
}

enum BatchOutcome {
    Continue,
    Interrupted,
    RevisionChanged,
    RootLost,
}

fn bounded_error(prefix: &str, error: impl std::fmt::Display) -> String {
    format!("{prefix}：{error}")
        .chars()
        .take(WATCH_ERROR_MAX_CHARS)
        .collect()
}

fn is_hidden_metadata(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0 {
            return true;
        }
    }
    let _ = metadata;
    false
}

fn is_whole_disk_root(path: &Path) -> bool {
    path.parent().is_none()
}

fn root_is_safe_directory(root: &Path) -> bool {
    std::fs::symlink_metadata(root)
        .is_ok_and(|metadata| metadata.is_dir() && !is_link_or_reparse(&metadata))
}

fn prepare_watcher(roots: Vec<PathBuf>, recursive: bool) -> Result<WatchParts, String> {
    if roots.len() > 32 {
        return Err("媒体来源数量超过监听上限".into());
    }
    let mut normalized = Vec::new();
    #[cfg(target_os = "macos")]
    let mut identities = macos::RootIdentities::default();
    for root in roots {
        let metadata = std::fs::symlink_metadata(&root)
            .map_err(|error| bounded_error("无法访问媒体来源目录", error))?;
        if is_link_or_reparse(&metadata) {
            return Err("媒体来源目录不能是符号链接或别名目录".into());
        }
        if !metadata.is_dir() {
            return Err("媒体来源必须是目录".into());
        }
        let canonical = std::fs::canonicalize(&root)
            .map_err(|error| bounded_error("无法解析媒体来源目录", error))?;
        if is_whole_disk_root(&canonical) {
            return Err("媒体来源不能监听磁盘或文件系统根目录".into());
        }
        if !normalized.contains(&canonical) {
            #[cfg(target_os = "macos")]
            identities.record(&canonical, &metadata);
            normalized.push(canonical);
        }
    }
    if normalized.is_empty() {
        return Err("没有可监听的媒体来源目录".into());
    }
    normalized.sort_by(|left, right| {
        left.components()
            .count()
            .cmp(&right.components().count())
            .then_with(|| left.cmp(right))
    });
    for (index, root) in normalized.iter().enumerate() {
        if normalized[..index]
            .iter()
            .any(|parent| root.starts_with(parent))
        {
            return Err("媒体来源监听目录不能重复或相互包含".into());
        }
    }

    let (event_tx, events) = mpsc::channel(WATCH_CHANNEL_CAPACITY);
    let overflow = Arc::new(AtomicBool::new(false));
    let callback_tx = event_tx.clone();
    let callback_overflow = Arc::clone(&overflow);
    let config = Config::default().with_follow_symlinks(false);
    let mut watcher = RecommendedWatcher::new(
        move |result: notify::Result<Event>| {
            #[cfg(target_os = "macos")]
            let result = match result {
                Ok(event) => match identities.classify(event) {
                    Some(event) => Ok(event),
                    None => return,
                },
                Err(error) => Err(error),
            };
            if let Err(error) = callback_tx.try_send(result) {
                if matches!(error, mpsc::error::TrySendError::Full(_)) {
                    callback_overflow.store(true, Ordering::Release);
                }
            }
        },
        config,
    )
    .map_err(|error| bounded_error("无法创建文件监听器", error))?;
    drop(event_tx);
    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    for root in &normalized {
        watcher
            .watch(root, mode)
            .map_err(|error| bounded_error("无法监听媒体来源目录", error))?;
    }
    Ok(WatchParts {
        watcher,
        events,
        overflow,
        roots: normalized,
    })
}

fn watchable_config(service: &AppService) -> Option<MediaSourceConfig> {
    service
        .inner
        .media
        .config()
        .filter(|config| config.mode == "watch" && !config.paths.is_empty())
}

fn ignored_component(name: &str) -> bool {
    name.is_empty() || name.starts_with('.') || skip_entry_name(name) || access::reserved(name)
}

fn library_category(name: &str) -> &'static str {
    match file_kind_from_name(name).as_str() {
        "video" => "video",
        "image" => "image",
        "audio" => "audio",
        _ => "other",
    }
}

fn path_is_indexable(config: &MediaSourceConfig, root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    if relative.as_os_str().is_empty() {
        return false;
    }
    let mut depth = 0usize;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return false;
        };
        if ignored_component(&name.to_string_lossy()) {
            return false;
        }
        depth += 1;
    }
    if depth > WATCH_MAX_DEPTH {
        return false;
    }
    let Some(name) = path.file_name() else {
        return false;
    };
    let name = name.to_string_lossy();
    config.allows_category(library_category(&name))
}

fn matching_root<'a>(path: &Path, roots: &'a [PathBuf], recursive: bool) -> Option<&'a PathBuf> {
    let root = roots
        .iter()
        .filter(|root| path.starts_with(root))
        .max_by_key(|root| root.components().count())?;
    let relative = path.strip_prefix(root).ok()?;
    if !recursive {
        let depth = relative.components().count();
        if depth > 1 {
            return None;
        }
    }
    Some(root)
}

fn inspect_path(root: &Path, path: &Path) -> PathState {
    if !root_is_safe_directory(root) {
        return PathState::RootUnavailable;
    }
    if path == root {
        return PathState::Directory;
    }
    let Ok(relative) = path.strip_prefix(root) else {
        return PathState::Unsafe;
    };
    let components: Vec<_> = relative.components().collect();
    if components.is_empty() {
        return PathState::Directory;
    }
    let component_count = components.len();
    let mut current = root.to_path_buf();
    for (index, component) in components.into_iter().enumerate() {
        let Component::Normal(name) = component else {
            return PathState::Unsafe;
        };
        current.push(name);
        let last = index + 1 == component_count;
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if is_link_or_reparse(&metadata) => {
                return if last {
                    PathState::Symlink
                } else {
                    PathState::Unsafe
                };
            }
            Ok(metadata) if is_hidden_metadata(&metadata) => return PathState::Unsafe,
            Ok(metadata) if !last && !metadata.is_dir() => return PathState::Unsafe,
            Ok(metadata) if last && metadata.is_file() => return PathState::File,
            Ok(metadata) if last && metadata.is_dir() => return PathState::Directory,
            Ok(_) if !last => {}
            Ok(_) => return PathState::Unsafe,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return PathState::Missing;
            }
            Err(_) => return PathState::Unreadable,
        }
    }
    PathState::Missing
}

impl ActiveWatch {
    fn ingest(&mut self, event: Event, pending: &mut PendingChanges) -> bool {
        if event.need_rescan() {
            pending.mark_incomplete();
            return true;
        }
        let kind = event.kind;
        let in_scope =
            |path: &Path| matching_root(path, &self.roots, self.config.recursive).is_some();
        match kind {
            EventKind::Access(_) => return false,
            EventKind::Any | EventKind::Other => {
                if event.paths.is_empty() || event.paths.iter().any(|path| in_scope(path)) {
                    pending.mark_incomplete();
                    return true;
                }
                return false;
            }
            EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder) => {
                if event.paths.iter().any(|path| in_scope(path)) {
                    pending.directory_changed = true;
                    return true;
                }
                return false;
            }
            EventKind::Create(CreateKind::Other)
            | EventKind::Remove(RemoveKind::Other)
            | EventKind::Modify(ModifyKind::Other)
            | EventKind::Modify(ModifyKind::Name(RenameMode::Other)) => {
                if event.paths.iter().any(|path| in_scope(path)) {
                    pending.mark_incomplete();
                    return true;
                }
                return false;
            }
            _ => {}
        }
        let intent = match kind {
            EventKind::Create(CreateKind::File | CreateKind::Any) => PathIntent::Created,
            EventKind::Remove(RemoveKind::File | RemoveKind::Any) => PathIntent::Removed,
            EventKind::Modify(ModifyKind::Data(_))
            | EventKind::Modify(ModifyKind::Metadata(_))
            | EventKind::Modify(ModifyKind::Any) => PathIntent::Content,
            EventKind::Modify(ModifyKind::Name(
                RenameMode::Any | RenameMode::From | RenameMode::To | RenameMode::Both,
            )) => PathIntent::Renamed,
            _ => {
                if event.paths.is_empty() || event.paths.iter().any(|path| in_scope(path)) {
                    pending.mark_incomplete();
                    return true;
                }
                return false;
            }
        };
        let mut matched = false;
        for path in event.paths {
            if in_scope(&path) {
                pending.touch(path, intent);
                matched = true;
            }
        }
        matched
    }
}

impl AppService {
    async fn mark_media_watch_stale(&self) -> bool {
        let was_dirty = self.inner.library_dirty.load(Ordering::Acquire);
        let _ = self.mark_library_scan_stale().await;
        !was_dirty
    }

    async fn start_media_watch(&self, config: MediaSourceConfig) -> Result<ActiveWatch, String> {
        let recursive = config.recursive;
        let service = self.clone();
        let parts = tokio::task::spawn_blocking(move || {
            let roots = service
                .media_watch_roots()
                .map_err(|error| bounded_error("无法解析媒体来源", error))?;
            prepare_watcher(roots, recursive)
        })
        .await
        .map_err(|error| bounded_error("文件监听启动失败", error))??;
        Ok(ActiveWatch {
            _watcher: parts.watcher,
            events: parts.events,
            overflow: parts.overflow,
            roots: parts.roots,
            config,
        })
    }

    async fn wait_for_media_watch_revision(&self, revision: u64) {
        while !self.inner.shutdown.is_cancelled() && self.inner.media.watch_revision() == revision {
            tokio::select! {
                _ = self.inner.shutdown.cancelled() => break,
                _ = tokio::time::sleep(WATCH_TICK) => {}
            }
        }
    }

    async fn wait_for_media_watch_retry(&self, revision: u64, deadline: Instant) -> bool {
        loop {
            if self.inner.shutdown.is_cancelled() {
                return true;
            }
            if self.inner.media.watch_revision() != revision {
                return false;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            tokio::select! {
                _ = self.inner.shutdown.cancelled() => return true,
                _ = tokio::time::sleep(remaining.min(WATCH_TICK)) => {}
            }
        }
    }

    async fn report_watch_overflow(&self) {
        let _ = self.mark_media_watch_stale().await;
        self.inner
            .media
            .watch_status(false, Some(WATCH_OVERFLOW_MESSAGE.to_string()));
        self.publish("library-scan");
    }

    async fn apply_pending_batch(
        &self,
        session: &ActiveWatch,
        revision: u64,
        pending: &mut PendingChanges,
    ) -> BatchOutcome {
        let mut iter = std::mem::take(&mut pending.paths).into_iter();
        let mut applied = false;
        let mut outcome = BatchOutcome::Continue;
        let mut dirty_changed = false;
        let mut logged_failure = false;
        let mut logged_unavailable = false;

        while let Some((path, intent)) = iter.next() {
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            if self.inner.media.watch_revision() != revision {
                outcome = BatchOutcome::RevisionChanged;
                break;
            }
            if self.inner.media.paused() || self.inner.media.busy() {
                restore_pending(pending, (path, intent), iter);
                outcome = BatchOutcome::Interrupted;
                break;
            }

            let Some(root) = matching_root(&path, &session.roots, session.config.recursive) else {
                continue;
            };
            if !path_is_indexable(&session.config, root, &path) {
                continue;
            }
            let inspect_root = root.clone();
            let inspect_target = path.clone();
            let state = match tokio::task::spawn_blocking(move || {
                inspect_path(&inspect_root, &inspect_target)
            })
            .await
            {
                Ok(state) => state,
                Err(error) => {
                    dirty_changed |= self.mark_media_watch_stale().await;
                    if !logged_unavailable {
                        tracing::warn!(%error, "watched path inspection failed");
                        logged_unavailable = true;
                    }
                    continue;
                }
            };
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            if self.inner.media.watch_revision() != revision {
                outcome = BatchOutcome::RevisionChanged;
                break;
            }
            if self.inner.media.paused() || self.inner.media.busy() {
                restore_pending(pending, (path, intent), iter);
                outcome = BatchOutcome::Interrupted;
                break;
            }
            let removed = match state {
                PathState::Unsafe => continue,
                PathState::RootUnavailable => {
                    dirty_changed |= self.mark_media_watch_stale().await;
                    outcome = BatchOutcome::RootLost;
                    break;
                }
                PathState::Unreadable => {
                    dirty_changed |= self.mark_media_watch_stale().await;
                    if !logged_unavailable {
                        tracing::warn!(path = %path.display(), "watched path is temporarily unavailable");
                        logged_unavailable = true;
                    }
                    continue;
                }
                PathState::Directory => {
                    if intent == PathIntent::Content {
                        continue;
                    }
                    if path == *root {
                        dirty_changed |= self.mark_media_watch_stale().await;
                        outcome = BatchOutcome::RootLost;
                        break;
                    }
                    dirty_changed |= self.mark_media_watch_stale().await;
                    continue;
                }
                PathState::Symlink => true,
                PathState::Missing
                    if matches!(intent, PathIntent::Removed | PathIntent::Renamed) =>
                {
                    true
                }
                PathState::Missing => continue,
                PathState::File => false,
            };

            match self.index_file_change(&path, removed).await {
                Ok(changed) => {
                    if !changed {
                        dirty_changed |= self.mark_media_watch_stale().await;
                    }
                    applied |= changed;
                }
                Err(error) => {
                    dirty_changed |= self.mark_media_watch_stale().await;
                    if !logged_failure {
                        tracing::warn!(%error, path = %path.display(), "incremental library update failed");
                        logged_failure = true;
                    }
                }
            }
        }

        if applied {
            self.publish("files");
            self.publish("library");
        }
        if dirty_changed {
            self.publish("library-scan");
        }
        outcome
    }

    async fn run_active_media_watch(&self, revision: u64, mut session: ActiveWatch) -> WatchExit {
        let mut pending = PendingChanges::default();
        let mut last_event: Option<Instant> = None;
        let mut status_visible = !self.inner.media.paused();
        let mut overflow_hint = false;

        loop {
            if self.inner.shutdown.is_cancelled() {
                return WatchExit::Shutdown;
            }
            if self.inner.media.watch_revision() != revision {
                return WatchExit::RevisionChanged;
            }

            if session.overflow.swap(false, Ordering::AcqRel) {
                pending.mark_incomplete();
            }
            if pending.take_overflow() {
                if !overflow_hint {
                    overflow_hint = true;
                    status_visible = false;
                    self.report_watch_overflow().await;
                }
            } else if pending.take_directory_changed() && self.mark_media_watch_stale().await {
                self.publish("library-scan");
            }

            let paused = self.inner.media.paused();
            if paused {
                if status_visible {
                    status_visible = false;
                    self.inner.media.watch_status(false, None);
                    self.publish("library-scan");
                }
            } else if overflow_hint {
                if !self.inner.library_dirty.load(Ordering::Acquire) {
                    overflow_hint = false;
                    status_visible = true;
                    self.inner.media.watch_status(true, None);
                    self.publish("library-scan");
                }
            } else if !status_visible {
                status_visible = true;
                self.inner.media.watch_status(true, None);
                self.publish("library-scan");
            }

            let busy = self.inner.media.busy();
            let dirty = self.inner.library_dirty.load(Ordering::Acquire);
            let now = Instant::now();
            if !paused
                && !busy
                && !dirty
                && !pending.paths.is_empty()
                && last_event.is_none_or(|at| now.duration_since(at) >= WATCH_DEBOUNCE)
            {
                let outcome = self
                    .apply_pending_batch(&session, revision, &mut pending)
                    .await;
                match outcome {
                    BatchOutcome::RevisionChanged => {
                        return WatchExit::RevisionChanged;
                    }
                    BatchOutcome::RootLost => {
                        return WatchExit::Retry(WATCH_ROOT_LOST_MESSAGE.to_string());
                    }
                    BatchOutcome::Continue | BatchOutcome::Interrupted => {}
                }
                last_event = None;
                continue;
            }

            let wait = if paused || busy || dirty || pending.paths.is_empty() {
                WATCH_TICK
            } else {
                last_event
                    .map(|at| WATCH_DEBOUNCE.saturating_sub(at.elapsed()))
                    .unwrap_or(WATCH_TICK)
                    .min(WATCH_TICK)
                    .max(Duration::from_millis(10))
            };
            tokio::select! {
                biased;
                _ = self.inner.shutdown.cancelled() => return WatchExit::Shutdown,
                item = session.events.recv() => {
                    match item {
                        Some(Ok(event)) => {
                            if session.ingest(event, &mut pending) {
                                last_event = Some(Instant::now());
                            }
                        }
                        Some(Err(error)) => {
                            let message = bounded_error("文件监听失败", error);
                            tracing::warn!(%message, "media watcher reported an error");
                            return WatchExit::Retry(message);
                        }
                        None => {
                            return WatchExit::Retry("文件监听通道已关闭，正在重试".into());
                        }
                    }
                }
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }
}

impl AppService {
    pub(crate) async fn media_watch_loop(self) {
        let mut observed_revision = u64::MAX;
        let mut config: Option<MediaSourceConfig> = None;
        let mut retry_at = Instant::now();
        let mut retry_delay = WATCH_RETRY_BASE;
        let mut last_retry_message: Option<String> = None;
        let mut inactive_reported = false;

        loop {
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            let revision = self.inner.media.watch_revision();
            if observed_revision != revision {
                observed_revision = revision;
                config = watchable_config(&self);
                retry_at = Instant::now();
                retry_delay = WATCH_RETRY_BASE;
                last_retry_message = None;
                if config.is_none() && !inactive_reported {
                    inactive_reported = true;
                    self.inner.media.watch_status(false, None);
                    self.publish("library-scan");
                } else if config.is_some() {
                    inactive_reported = false;
                }
            }
            let Some(active_config) = config.clone() else {
                self.wait_for_media_watch_revision(revision).await;
                continue;
            };
            if Instant::now() < retry_at
                && self.wait_for_media_watch_retry(revision, retry_at).await
            {
                break;
            }
            if self.inner.media.watch_revision() != revision {
                continue;
            }

            match self.start_media_watch(active_config).await {
                Ok(session) => {
                    if self.inner.shutdown.is_cancelled() {
                        break;
                    }
                    if self.inner.media.watch_revision() != revision {
                        continue;
                    }
                    let paused = self.inner.media.paused();
                    if paused {
                        self.inner.media.watch_status(false, None);
                    } else {
                        self.inner.media.watch_status(true, None);
                    }
                    self.publish("library-scan");
                    last_retry_message = None;
                    let session_started = Instant::now();
                    match self.run_active_media_watch(revision, session).await {
                        WatchExit::Shutdown => break,
                        WatchExit::RevisionChanged => {}
                        WatchExit::Retry(message) => {
                            let dirty_changed = self.mark_media_watch_stale().await;
                            self.inner.media.watch_status(false, Some(message.clone()));
                            if dirty_changed {
                                self.publish("library-scan");
                            }
                            if session_started.elapsed() >= WATCH_HEALTHY_RESET {
                                retry_delay = WATCH_RETRY_BASE;
                            }
                            retry_at = Instant::now() + retry_delay;
                            retry_delay = (retry_delay * 2).min(WATCH_RETRY_MAX);
                            last_retry_message = Some(message);
                        }
                    }
                }
                Err(message) => {
                    if self.inner.shutdown.is_cancelled() {
                        break;
                    }
                    let _ = self.mark_media_watch_stale().await;
                    if last_retry_message.as_deref() != Some(message.as_str()) {
                        tracing::warn!(%message, "media watcher unavailable");
                        self.inner.media.watch_status(false, Some(message.clone()));
                        self.publish("library-scan");
                        last_retry_message = Some(message);
                    }
                    retry_at = Instant::now() + retry_delay;
                    retry_delay = (retry_delay * 2).min(WATCH_RETRY_MAX);
                }
            }
        }
        self.inner.media.watch_status(false, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(categories: &[&str], media_only: bool) -> MediaSourceConfig {
        MediaSourceConfig {
            paths: vec!["media".into()],
            mode: "watch".into(),
            media_only,
            recursive: true,
            categories: categories.iter().map(|item| item.to_string()).collect(),
        }
    }

    #[test]
    fn category_whitelist_matches_library_categories() {
        let root = Path::new("/share/media");
        let video_only = config(&["video"], true);
        assert!(path_is_indexable(&video_only, root, &root.join("a.mp4")));
        assert!(!path_is_indexable(&video_only, root, &root.join("a.mp3")));
        assert!(!path_is_indexable(&video_only, root, &root.join("a.jpg")));
        assert!(!path_is_indexable(
            &video_only,
            root,
            &root.join("notes.txt")
        ));

        let media = config(&[], true);
        assert!(path_is_indexable(&media, root, &root.join("a.mp4")));
        assert!(path_is_indexable(&media, root, &root.join("a.mp3")));
        assert!(path_is_indexable(&media, root, &root.join("a.jpg")));
        assert!(!path_is_indexable(&media, root, &root.join("notes.txt")));

        let all = config(&[], false);
        assert!(path_is_indexable(&all, root, &root.join("notes.txt")));
        assert!(!path_is_indexable(&all, root, &root.join(".DS_Store")));
    }

    #[test]
    fn pending_changes_coalesce_and_ignore_excluded_depths() {
        let root = PathBuf::from("/share/media");
        let nested = root.join("nested").join("deep.mp4");
        assert!(matching_root(&nested, std::slice::from_ref(&root), true).is_some());
        assert!(matching_root(&nested, std::slice::from_ref(&root), false).is_none());

        let mut pending = PendingChanges::default();
        let file = root.join("a.mp4");
        pending.touch(file.clone(), PathIntent::Content);
        pending.touch(file.clone(), PathIntent::Renamed);
        assert_eq!(pending.paths.get(&file), Some(&PathIntent::Renamed));
        assert_eq!(
            PathIntent::Content.merge(PathIntent::Removed),
            PathIntent::Removed
        );

        for index in 0..=WATCH_PENDING_LIMIT {
            pending.touch(root.join(format!("{index}.mp4")), PathIntent::Created);
        }
        assert!(pending.overflowed);
        assert_eq!(pending.paths.len(), WATCH_PENDING_LIMIT);
        pending.mark_incomplete();
        assert!(pending.take_overflow());
        assert!(pending.paths.is_empty());
    }
}
