use super::path::{classify_path, inspect_path, relative_key, validate_root, PathState, Scope};
use crate::modules::files::find::ActiveIndex;
use crate::platform::runtime::AppInner;
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

const MAX_PENDING_PATHS: usize = 2048;
const MAX_BATCH_PATHS: usize = 128;

#[derive(Clone, Copy, Default)]
pub(super) struct PendingHint {
    pub(super) remove: bool,
    pub(super) upsert: bool,
}

impl PendingHint {
    pub(super) fn remove_only() -> Self {
        Self {
            remove: true,
            upsert: false,
        }
    }

    pub(super) fn upsert_only() -> Self {
        Self {
            remove: false,
            upsert: true,
        }
    }

    fn merge(&mut self, other: Self) {
        self.remove |= other.remove;
        self.upsert |= other.upsert;
    }
}

#[derive(Default)]
pub(super) struct Pending {
    paths: BTreeMap<PathBuf, PendingHint>,
    pub(super) dirty: bool,
}

impl Pending {
    pub(super) fn add(&mut self, path: PathBuf, hint: PendingHint) {
        if self.paths.len() >= MAX_PENDING_PATHS && !self.paths.contains_key(&path) {
            self.overflow();
            return;
        }
        self.paths
            .entry(path)
            .and_modify(|current| current.merge(hint))
            .or_insert(hint);
    }

    pub(super) fn restore(&mut self, items: impl IntoIterator<Item = (PathBuf, PendingHint)>) {
        for (path, hint) in items {
            self.add(path, hint);
        }
    }

    pub(super) fn overflow(&mut self) {
        self.paths.clear();
        self.dirty = true;
    }

    pub(super) fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }

    pub(super) fn take_batch(&mut self) -> Vec<(PathBuf, PendingHint)> {
        let mut batch = Vec::with_capacity(MAX_BATCH_PATHS);
        while batch.len() < MAX_BATCH_PATHS {
            let Some(path) = self.paths.keys().next().cloned() else {
                break;
            };
            let hint = self.paths.remove(&path).unwrap_or_default();
            batch.push((path, hint));
        }
        batch
    }
}

pub(super) struct BatchResult {
    pub(super) changed: bool,
    pub(super) dirty_changed: bool,
    pub(super) needs_recheck: bool,
    pub(super) deferred: bool,
    pub(super) fatal: Option<String>,
    pub(super) remaining: Vec<(PathBuf, PendingHint)>,
}

impl BatchResult {
    fn new() -> Self {
        Self {
            changed: false,
            dirty_changed: false,
            needs_recheck: false,
            deferred: false,
            fatal: None,
            remaining: Vec::new(),
        }
    }
}

struct RemovalWork {
    path: PathBuf,
    hint: PendingHint,
    relative: String,
}

struct UpsertWork {
    path: PathBuf,
    relative: String,
}

pub(super) fn apply_batch(
    inner: &AppInner,
    active: &ActiveIndex,
    root: &Path,
    data_dir: &Path,
    paths: Vec<(PathBuf, PendingHint)>,
) -> BatchResult {
    let mut result = BatchResult::new();
    if is_paused(inner) {
        result.deferred = true;
        result.remaining = paths;
        return result;
    }
    if let Err(message) = validate_root(root, data_dir) {
        result.fatal = Some(message);
        result.remaining = paths;
        return result;
    }

    let mut queue = VecDeque::from(paths);
    let mut removals: Vec<RemovalWork> = Vec::new();
    let mut upserts: Vec<UpsertWork> = Vec::new();
    while let Some((path, hint)) = queue.pop_front() {
        if is_paused(inner) {
            result.deferred = true;
            result.remaining.push((path, hint));
            result.remaining.extend(queue);
            result
                .remaining
                .extend(removals.into_iter().map(|work| (work.path, work.hint)));
            result.remaining.extend(
                upserts
                    .into_iter()
                    .map(|work| (work.path, PendingHint::upsert_only())),
            );
            return result;
        }
        match classify_path(root, data_dir, &path) {
            Scope::Root => {
                result.fatal = Some("监听目录本身发生变化，请重新建立索引".into());
                return result;
            }
            Scope::Unsafe => {
                result.dirty_changed |= mark_dirty(active);
                result.needs_recheck = true;
            }
            Scope::Ignored | Scope::Outside => {}
            Scope::Inside => {
                let state = inspect_path(root, &path);
                if matches!(state, PathState::Directory | PathState::Unsafe) {
                    result.dirty_changed |= mark_dirty(active);
                    result.needs_recheck = true;
                    continue;
                }
                let Some(relative) = relative_key(root, &path) else {
                    result.dirty_changed |= mark_dirty(active);
                    result.needs_recheck = true;
                    continue;
                };
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    result.dirty_changed |= mark_dirty(active);
                    result.needs_recheck = true;
                    continue;
                };
                if !active.accepts_file(name) {
                    continue;
                }
                match state {
                    PathState::Missing => removals.push(RemovalWork {
                        path,
                        hint,
                        relative,
                    }),
                    PathState::File => {
                        if hint.remove {
                            removals.push(RemovalWork {
                                path: path.clone(),
                                hint,
                                relative: relative.clone(),
                            });
                        }
                        if hint.upsert || !hint.remove {
                            upserts.push(UpsertWork { path, relative });
                        }
                    }
                    PathState::Directory | PathState::Unsafe => unreachable!(),
                }
            }
        }
    }

    let mut phase_one = VecDeque::from(removals);
    while let Some(work) = phase_one.pop_front() {
        if is_paused(inner) {
            result.deferred = true;
            result.remaining.push((work.path, work.hint));
            result
                .remaining
                .extend(phase_one.into_iter().map(|work| (work.path, work.hint)));
            result.remaining.extend(
                upserts
                    .into_iter()
                    .map(|work| (work.path, PendingHint::upsert_only())),
            );
            return result;
        }
        apply_change(active, &work.relative, false, &mut result);
    }

    let mut phase_two = VecDeque::from(upserts);
    while let Some(work) = phase_two.pop_front() {
        if is_paused(inner) {
            result.deferred = true;
            result
                .remaining
                .push((work.path, PendingHint::upsert_only()));
            result.remaining.extend(
                phase_two
                    .into_iter()
                    .map(|work| (work.path, PendingHint::upsert_only())),
            );
            return result;
        }
        apply_change(active, &work.relative, true, &mut result);
    }
    result
}

fn apply_change(active: &ActiveIndex, relative: &str, exists: bool, result: &mut BatchResult) {
    let applied = {
        let mut catalog = active
            .catalog
            .write()
            .unwrap_or_else(|error| error.into_inner());
        catalog.apply_change(relative, exists)
    };
    result.dirty_changed |= mark_dirty(active);
    if applied {
        result.changed = true;
    } else {
        result.dirty_changed = true;
        result.needs_recheck = true;
    }
}

pub(super) fn is_paused(inner: &AppInner) -> bool {
    inner.file_index.manual_paused.load(Ordering::Acquire) || inner.media.playback_paused()
}

pub(super) fn mark_dirty(active: &ActiveIndex) -> bool {
    !active.dirty.swap(true, Ordering::AcqRel)
}
