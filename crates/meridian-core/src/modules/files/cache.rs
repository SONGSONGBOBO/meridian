//! Short-lived, per-service snapshots. No file contents or open handles.
//! The caller resolves the authorized directory again before each lookup.
use super::access::ResolvedDir;
use crate::error::CoreError;
use crate::models::{AccessScope, FileEntry};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::OnceCell;

#[derive(Debug, PartialEq)]
pub(super) struct PageKey {
    pub scope: AccessScope,
    pub dir: PathBuf,
    pub root: PathBuf,
    pub logical: String,
    pub order: &'static str,
    pub tag: Option<String>,
    pub author: Option<String>,
}

#[derive(Debug)]
pub(super) struct Snapshot {
    pub total: usize,
    pub entries: Vec<FileEntry>,
    pub previews: Vec<usize>,
    video_indices: OnceLock<Vec<usize>>,
    audio_indices: OnceLock<Vec<usize>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MediaFolderKind {
    Video,
    Audio,
}

impl MediaFolderKind {
    pub(super) fn parse(raw: &str) -> Result<Self, CoreError> {
        match raw {
            "video" => Ok(Self::Video),
            "audio" => Ok(Self::Audio),
            other => Err(CoreError::bad_request(format!("不支持的媒体类型：{other}"))),
        }
    }

    fn entry_kind(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Audio => "audio",
        }
    }
}

impl Snapshot {
    pub(super) fn new(total: usize, entries: Vec<FileEntry>, previews: Vec<usize>) -> Self {
        Self {
            total,
            entries,
            previews,
            video_indices: OnceLock::new(),
            audio_indices: OnceLock::new(),
        }
    }

    pub(super) fn media_indices(&self, kind: MediaFolderKind) -> &[usize] {
        let cache = match kind {
            MediaFolderKind::Video => &self.video_indices,
            MediaFolderKind::Audio => &self.audio_indices,
        };
        let entry_kind = kind.entry_kind();
        cache
            .get_or_init(|| {
                self.entries
                    .iter()
                    .enumerate()
                    .filter_map(|(index, entry)| {
                        (!entry.is_dir && entry.kind == entry_kind && entry.size > 0)
                            .then_some(index)
                    })
                    .collect()
            })
            .as_slice()
    }
}

#[derive(Debug)]
pub(super) struct SearchName {
    pub name: String,
    pub folded: String,
    pub kind: std::fs::FileType,
}

struct Slot<K, V> {
    key: K,
    modified: SystemTime,
    created: Instant,
    value: Arc<V>,
    cost: usize,
}

struct Pool<K, V> {
    entries: VecDeque<Slot<K, V>>,
    max_slots: usize,
    max_cost: usize,
}

impl<K: PartialEq, V> Pool<K, V> {
    fn new(max_slots: usize, max_cost: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            max_slots,
            max_cost,
        }
    }

    fn get(&mut self, key: &K, modified: SystemTime, refresh: bool) -> Option<Arc<V>> {
        let index = self.entries.iter().position(|s| s.key == *key)?;
        let slot = self.entries.remove(index)?;
        if refresh || slot.modified != modified || slot.created.elapsed() >= Duration::from_secs(8)
        {
            return None;
        }
        let value = slot.value.clone();
        self.entries.push_front(slot);
        Some(value)
    }

    fn put(&mut self, key: K, modified: SystemTime, value: Arc<V>, cost: usize) {
        self.entries.push_front(Slot {
            key,
            modified,
            created: Instant::now(),
            value,
            cost,
        });
        self.trim();
    }

    fn trim(&mut self) {
        let mut cost = 0;
        self.entries.retain(|s| {
            if cost + s.cost > self.max_cost {
                return false;
            }
            cost += s.cost;
            true
        });
        self.entries.truncate(self.max_slots);
    }
}

pub(super) type PageSlot = OnceCell<Snapshot>;
type NamePool = Pool<PathBuf, Vec<SearchName>>;

pub(crate) struct BrowseCache {
    pages: Mutex<Pool<PageKey, PageSlot>>,
    names: Mutex<NamePool>,
}

impl std::fmt::Debug for BrowseCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BrowseCache")
    }
}

impl Default for BrowseCache {
    fn default() -> Self {
        Self {
            pages: Mutex::new(Pool::new(6, 48 * 1024 * 1024)),
            names: Mutex::new(Pool::new(512, 16 * 1024 * 1024)),
        }
    }
}

impl BrowseCache {
    pub(crate) fn clear(&self) {
        self.pages.lock().unwrap().entries.clear();
        self.names.lock().unwrap().entries.clear();
    }

    pub(super) fn page(&self, key: PageKey, refresh: bool) -> Arc<PageSlot> {
        let Ok(stamp) = std::fs::metadata(&key.dir).and_then(|m| m.modified()) else {
            return Arc::default();
        };
        let mut pages = self.pages.lock().unwrap();
        if let Some(hit) = pages.get(&key, stamp, refresh) {
            return hit;
        }
        let cell = Arc::new(OnceCell::new());
        pages.put(key, stamp, cell.clone(), 0);
        cell
    }

    pub(super) fn account(&self, cell: &Arc<PageSlot>, cost: usize) {
        let mut pages = self.pages.lock().unwrap();
        if let Some(slot) = pages
            .entries
            .iter_mut()
            .find(|s| Arc::ptr_eq(&s.value, cell))
        {
            slot.cost = cost;
            pages.trim();
        }
    }

    // Only names and file types are reused. Directory traversal still checks
    // links and root confinement. Metadata is fetched only for actual hits.
    pub(super) fn names(
        &self,
        dir: &Path,
        remaining: usize,
    ) -> std::io::Result<Arc<Vec<SearchName>>> {
        let stamp = std::fs::metadata(dir)?.modified().ok();
        let path = dir.to_path_buf();
        if let Some(stamp) = stamp {
            if let Some(hit) = self.names.lock().unwrap().get(&path, stamp, false) {
                return Ok(hit);
            }
        }
        let mut names = Vec::new();
        let mut cost = 0;
        let mut cacheable = true;
        for item in std::fs::read_dir(dir)? {
            let Ok(item) = item else {
                cacheable = false;
                continue;
            };
            let Ok(kind) = item.file_type() else {
                cacheable = false;
                continue;
            };
            let name = item.file_name().to_string_lossy().into_owned();
            let folded = name.to_lowercase();
            cost += std::mem::size_of::<SearchName>() + name.capacity() + folded.capacity();
            names.push(SearchName { name, folded, kind });
            if names.len() > remaining {
                cacheable = false;
                break;
            }
        }
        let names = Arc::new(names);
        if let Some(stamp) = stamp.filter(|_| cacheable && names.len() >= 16) {
            let mut pool = self.names.lock().unwrap();
            if pool.get(&path, stamp, false).is_none() {
                pool.put(path, stamp, names.clone(), cost);
            }
        }
        Ok(names)
    }
}

impl PageKey {
    pub(super) fn new(
        scope: AccessScope,
        resolved: &ResolvedDir,
        order: &'static str,
        tag: Option<String>,
        author: Option<String>,
    ) -> Self {
        Self {
            scope,
            dir: resolved.canonical.clone().expect("concrete directory"),
            root: resolved.space_root.clone(),
            logical: resolved.logical.clone(),
            order,
            tag,
            author,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, kind: &str, is_dir: bool, size: u64) -> FileEntry {
        FileEntry {
            name: name.to_string(),
            path: name.to_string(),
            is_dir,
            size,
            modified_at: 0,
            kind: kind.to_string(),
            extension: None,
            tags: Vec::new(),
            video: None,
        }
    }

    #[test]
    fn media_indices_are_cached_per_kind_on_demand() {
        let snapshot = Snapshot::new(
            6,
            vec![
                entry("clip-1.mp4", "video", false, 10),
                entry("song.flac", "audio", false, 10),
                entry("empty.mp3", "audio", false, 0),
                entry("folder", "folder", true, 0),
                entry("clip-2.mkv", "video", false, 1),
                entry("empty.mp4", "video", false, 0),
            ],
            Vec::new(),
        );

        assert!(snapshot.video_indices.get().is_none());
        assert!(snapshot.audio_indices.get().is_none());
        assert_eq!(snapshot.media_indices(MediaFolderKind::Video), &[0, 4]);
        assert!(snapshot.video_indices.get().is_some());
        assert!(snapshot.audio_indices.get().is_none());
        assert_eq!(snapshot.media_indices(MediaFolderKind::Audio), &[1]);
        assert!(snapshot.audio_indices.get().is_some());
        assert_eq!(snapshot.media_indices(MediaFolderKind::Video), &[0, 4]);
    }
}
