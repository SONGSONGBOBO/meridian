use crate::models::{DownloadTask, DuplicateItem, DuplicateReport, FormatOption, ParsedInfo};
use crate::modules::files::listing::bracket_tokens;
use crate::modules::files::paths::{file_kind_from_name, is_media_kind, rel_from_final_path};
use crate::platform::tools::{probe_media, ProbeInfo};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::time::UNIX_EPOCH;
use tokio::sync::Mutex;
use unicode_normalization::UnicodeNormalization;

/// Maximum number of ffprobe results kept in memory (including negative cache entries).
pub const PROBE_CACHE_CAPACITY: usize = 512;

#[derive(Default)]
struct ProbeCacheState {
    entries: HashMap<String, Option<ProbeInfo>>,
    /// Least recently used keys first; the back is most recently used.
    order: VecDeque<String>,
}

/// Bounded LRU cache for ffprobe results. Prevents unbounded memory growth when
/// duplicate checks touch many historical or modified files over time.
pub struct ProbeCache {
    capacity: usize,
    state: Mutex<ProbeCacheState>,
}

impl Default for ProbeCache {
    fn default() -> Self {
        Self::new(PROBE_CACHE_CAPACITY)
    }
}

impl ProbeCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            state: Mutex::new(ProbeCacheState::default()),
        }
    }

    /// Return a cached result (`Some(None)` is a cached negative result) and
    /// refresh its recency.
    pub async fn get(&self, key: &str) -> Option<Option<ProbeInfo>> {
        let mut state = self.state.lock().await;
        let value = state.entries.get(key).cloned()?;
        if let Some(position) = state.order.iter().position(|item| item == key) {
            state.order.remove(position);
        }
        state.order.push_back(key.to_string());
        Some(value)
    }

    pub async fn insert(&self, key: String, value: Option<ProbeInfo>) {
        if self.capacity == 0 {
            return;
        }
        let mut state = self.state.lock().await;
        if state.entries.contains_key(&key) {
            state.entries.insert(key.clone(), value);
            if let Some(position) = state.order.iter().position(|item| item == &key) {
                state.order.remove(position);
            }
            state.order.push_back(key);
            return;
        }
        while state.entries.len() >= self.capacity {
            let Some(oldest) = state.order.pop_front() else {
                break;
            };
            state.entries.remove(&oldest);
        }
        state.entries.insert(key.clone(), value);
        state.order.push_back(key);
    }

    pub async fn len(&self) -> usize {
        self.state.lock().await.entries.len()
    }

    pub async fn is_empty(&self) -> bool {
        self.len().await == 0
    }
}

#[derive(Clone, Debug)]
pub struct MediaIdentity {
    pub title: String,
    pub uploader: Option<String>,
    pub extractor: String,
    pub source_id: String,
    pub duration_secs: Option<f64>,
    pub is_live: bool,
    pub url: String,
}

impl MediaIdentity {
    pub fn from_info(info: &ParsedInfo, url: &str) -> Self {
        Self {
            title: info.title.clone(),
            uploader: info.uploader.clone(),
            extractor: info.extractor.clone(),
            source_id: info.source_id.clone(),
            duration_secs: info.duration_secs,
            is_live: info.is_live,
            url: url.to_string(),
        }
    }

    pub fn from_task(task: &DownloadTask) -> Self {
        Self {
            title: task.title.clone(),
            uploader: task.uploader.clone(),
            extractor: task.extractor.clone(),
            source_id: task.source_id.clone(),
            duration_secs: task.duration_secs,
            is_live: false,
            url: task.url.clone(),
        }
    }
}

/// Ignore case, full/half width differences, whitespace and punctuation for title matching.
pub fn normalize_title(input: &str) -> String {
    input
        .nfkc()
        .flat_map(|c| c.to_lowercase())
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn title_candidates(identity: &MediaIdentity) -> Vec<String> {
    let mut out = vec![normalize_title(&identity.title)];
    if let Some(uploader) = identity
        .uploader
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        out.push(normalize_title(&format!("{uploader} - {}", identity.title)));
    }
    out.retain(|s| !s.is_empty());
    out.sort();
    out.dedup();
    out
}

/// Remove a trailing `[source-id]` (or similar bracket group) from a file stem.
pub fn strip_trailing_bracket(stem: &str) -> &str {
    let trimmed = stem.trim_end();
    if let Some(without_close) = trimmed.strip_suffix(']') {
        if let Some(pos) = without_close.rfind('[') {
            return without_close[..pos].trim_end();
        }
    }
    trimmed
}

/// `1s` for short clips, relaxed to `3s` at 15 minutes.
pub fn duration_tolerance(expected_secs: f64) -> f64 {
    if expected_secs >= 900.0 {
        3.0
    } else {
        1.0
    }
}

pub fn filename_has_source_id(file_name: &str, source_id: &str) -> bool {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let target = source_id.trim().to_lowercase();
    !target.is_empty()
        && bracket_tokens(stem)
            .iter()
            .any(|token| token.to_lowercase() == target)
}

fn probe_fields(item: &mut DuplicateItem, probe: Option<&ProbeInfo>) {
    if let Some(p) = probe {
        item.duration_secs = p.duration_secs;
        item.width = p.width;
        item.height = p.height;
        item.video_codec = p.video_codec.clone();
        item.audio_codec = p.audio_codec.clone();
    }
}

fn duplicate_item_shell(identity: &MediaIdentity, file_name: &str, path: &str) -> DuplicateItem {
    DuplicateItem {
        file_version: None,
        kind: "file".to_string(),
        confidence: "low".to_string(),
        reason_code: String::new(),
        reason: String::new(),
        file_name: Some(file_name.to_string()),
        path: Some(path.to_string()),
        job_id: None,
        title: identity.title.clone(),
        size_bytes: None,
        duration_secs: None,
        expected_duration_secs: identity.duration_secs,
        width: None,
        height: None,
        video_codec: None,
        audio_codec: None,
        modified_at: None,
    }
}

/// Decide whether an existing file is a duplicate of the parsed media.
///
/// * high   — the file carries the same `[source-id]`.
/// * medium — normalised title matches and the probed duration is within tolerance.
/// * low    — title matches but duration could not be checked.
/// * None   — no match, or same title with a clearly different duration.
pub fn classify_file_match(
    identity: &MediaIdentity,
    file_name: &str,
    probe: Option<&ProbeInfo>,
    probe_available: bool,
) -> Option<DuplicateItem> {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let mut item = duplicate_item_shell(identity, file_name, "");
    item.size_bytes = None;

    if filename_has_source_id(file_name, &identity.source_id) {
        item.confidence = "high".to_string();
        item.reason_code = "filename_source_id".to_string();
        item.reason = format!("文件名包含相同的来源 ID：{}", identity.source_id);
        probe_fields(&mut item, probe);
        return Some(item);
    }

    let base = normalize_title(strip_trailing_bracket(stem));
    if base.is_empty() || !title_candidates(identity).contains(&base) {
        return None;
    }

    if let Some(expected) = identity.duration_secs.filter(|d| *d > 0.0) {
        if !probe_available {
            item.confidence = "low".to_string();
            item.reason_code = "title_only".to_string();
            item.reason = "文件名标题相同，但 ffprobe 不可用，无法校验时长，请人工核对".to_string();
            return Some(item);
        }
        let actual = probe.and_then(|p| p.duration_secs);
        match actual {
            Some(actual) => {
                let tolerance = duration_tolerance(expected);
                if (actual - expected).abs() <= tolerance {
                    item.confidence = "medium".to_string();
                    item.reason_code = "title_and_duration".to_string();
                    item.reason = format!(
                        "标题相同，时长吻合（实际 {:.1} 秒 / 解析 {:.1} 秒）",
                        actual, expected
                    );
                    probe_fields(&mut item, probe);
                    return Some(item);
                }
                // Same title but clearly different runtime: likely a different edit/clip.
                return None;
            }
            None => {
                item.confidence = "low".to_string();
                item.reason_code = "title_only".to_string();
                item.reason = "文件名标题相同，但无法读取媒体时长，请人工核对".to_string();
                probe_fields(&mut item, probe);
                return Some(item);
            }
        }
    }

    item.confidence = "low".to_string();
    item.reason_code = "title_only".to_string();
    item.reason = "文件名标题相同，但解析结果缺少时长，请人工核对".to_string();
    probe_fields(&mut item, probe);
    Some(item)
}

fn cache_key(path: &Path, modified_at: i64, size: u64) -> String {
    format!("{}|{}|{}", path.to_string_lossy(), modified_at, size)
}

async fn cached_probe(
    path: &Path,
    modified_at: i64,
    size: u64,
    ffprobe: Option<&Path>,
    cache: &ProbeCache,
) -> Option<ProbeInfo> {
    let key = cache_key(path, modified_at, size);
    if let Some(hit) = cache.get(&key).await {
        return hit;
    }
    let probed = probe_media(path, ffprobe).await;
    cache.insert(key, probed.clone()).await;
    probed
}

/// Inspect top-level finished media files in `dir` (which must already be
/// canonical and inside `root`). Temporary `.part` files are ignored.
pub async fn find_file_duplicates(
    root: &Path,
    dir: &Path,
    identity: &MediaIdentity,
    ffprobe: Option<&Path>,
    cache: &ProbeCache,
) -> (Vec<DuplicateItem>, usize) {
    let mut out = Vec::new();
    let Ok(mut reader) = tokio::fs::read_dir(dir).await else {
        return (out, 0);
    };
    let candidates = title_candidates(identity);
    let mut checked_files = 0usize;
    while let Ok(Some(entry)) = reader.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if lower.ends_with(".part")
            || lower.ends_with(".ytdl")
            || lower.ends_with(".temp")
            || lower.ends_with(".tmp")
        {
            continue;
        }
        let kind = file_kind_from_name(&name);
        if !is_media_kind(&kind) {
            continue;
        }
        checked_files += 1;
        let stem = Path::new(&name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&name);
        let is_source_id = filename_has_source_id(&name, &identity.source_id);
        let is_title_candidate = {
            let base = normalize_title(strip_trailing_bracket(stem));
            !base.is_empty() && candidates.contains(&base)
        };
        if !is_source_id && !is_title_candidate {
            continue;
        }
        let path = entry.path();
        let Ok(canonical) = tokio::fs::canonicalize(&path).await else {
            continue;
        };
        if !canonical.starts_with(root)
            || canonical != path
            || crate::modules::files::access::private_transfer(&canonical)
        {
            continue;
        }
        let Ok(meta) = tokio::fs::metadata(&canonical).await else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }

        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let size = meta.len();
        let probe = cached_probe(&canonical, modified_at, size, ffprobe, cache).await;
        let mut item = match classify_file_match(identity, &name, probe.as_ref(), ffprobe.is_some())
        {
            Some(item) => item,
            None => continue,
        };
        item.size_bytes = Some(size);
        item.modified_at = Some(modified_at);
        item.file_version = super::duplicate_actions::file_version(&path).ok();
        item.path = rel_from_final_path(root, &canonical)
            .or_else(|| Some(canonical.to_string_lossy().to_string()));
        out.push(item);
    }
    out.sort_by(|a, b| {
        confidence_rank(b).cmp(&confidence_rank(a)).then_with(|| {
            a.file_name
                .as_deref()
                .unwrap_or("")
                .cmp(b.file_name.as_deref().unwrap_or(""))
        })
    });
    (out, checked_files)
}

fn confidence_rank(item: &DuplicateItem) -> u8 {
    match item.confidence.as_str() {
        "high" => 3,
        "medium" => 2,
        _ => 1,
    }
}

pub fn highest_confidence(items: &[DuplicateItem]) -> Option<String> {
    items
        .iter()
        .max_by_key(|i| confidence_rank(i))
        .map(|i| i.confidence.clone())
}

/// Opaque confirmation token bound to the identity, directory, format and the
/// exact duplicate items that were shown to the user.
pub fn build_duplicate_token(
    identity: &MediaIdentity,
    dir: &str,
    format: &FormatOption,
    items: &[DuplicateItem],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"meridian-duplicate-v2\n");
    hasher.update(format!(
        "{}|{}|{}|{}|{}|{}|{:?}|{}\n",
        identity.source_id.to_lowercase(),
        identity.extractor.to_lowercase(),
        identity.title,
        identity.uploader.as_deref().unwrap_or(""),
        identity.url,
        dir,
        identity.duration_secs,
        format.key
    ));
    let mut keys: Vec<String> = items
        .iter()
        .map(|i| {
            format!(
                "{}|{}|{}|{}|{}|{}|{}|{:?}|{:?}|{:?}",
                i.kind,
                i.confidence,
                i.reason_code,
                i.file_name.as_deref().unwrap_or(""),
                i.job_id.as_deref().unwrap_or(""),
                i.size_bytes.unwrap_or(0),
                i.path.as_deref().unwrap_or(""),
                i.duration_secs,
                i.modified_at,
                i.file_version
            )
        })
        .collect();
    keys.sort();
    for key in keys {
        hasher.update(key.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

pub fn duplicate_report(
    identity: &MediaIdentity,
    dir: &str,
    format: &FormatOption,
    mut items: Vec<DuplicateItem>,
    probe_available: bool,
) -> DuplicateReport {
    items.sort_by(|a, b| {
        confidence_rank(b)
            .cmp(&confidence_rank(a))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.file_name.cmp(&b.file_name))
            .then_with(|| a.job_id.cmp(&b.job_id))
    });
    let token = build_duplicate_token(identity, dir, format, &items);
    let highest = highest_confidence(&items);
    DuplicateReport {
        items,
        token,
        highest_confidence: highest,
        checked_files: 0,
        probe_available,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::FormatOption;

    fn identity() -> MediaIdentity {
        MediaIdentity {
            title: "Me at the zoo — 4K!".to_string(),
            uploader: Some("Author".to_string()),
            extractor: "youtube".to_string(),
            source_id: "jNQXAC9IVRw".to_string(),
            duration_secs: Some(19.0),
            is_live: false,
            url: "https://example.com/watch?v=jNQXAC9IVRw".to_string(),
        }
    }

    fn format() -> FormatOption {
        FormatOption {
            key: "best-mp4".into(),
            label: "best".into(),
            detail: String::new(),
            selector: "best".into(),
            merge_ext: Some("mp4".into()),
            ext: Some("mp4".into()),
            kind: "video".into(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: true,
        }
    }

    #[test]
    fn normalizes_titles_and_strips_only_trailing_id() {
        assert_eq!(normalize_title("Me at the zoo — 4K!"), "meatthezoo4k");
        assert_eq!(normalize_title("ＭＥ　ＡＴ　ＴＨＥ　ＺＯＯ"), "meatthezoo");
        assert_eq!(
            strip_trailing_bracket("Author - Title [abc]"),
            "Author - Title"
        );
        assert_eq!(
            strip_trailing_bracket("Title [part] tail"),
            "Title [part] tail"
        );
    }

    #[test]
    fn source_id_wins_even_when_title_changed() {
        let id = identity();
        let item =
            classify_file_match(&id, "Different title [jNQXAC9IVRw].mp4", None, true).unwrap();
        assert_eq!(item.confidence, "high");
        assert_eq!(item.reason_code, "filename_source_id");
        assert!(filename_has_source_id(
            "Author - x [jnqxac9ivrw].webm",
            "jNQXAC9IVRw"
        ));
    }

    #[test]
    fn title_and_duration_rules() {
        let id = identity();
        let close = ProbeInfo {
            duration_secs: Some(19.6),
            width: Some(1920),
            height: Some(1080),
            video_codec: Some("h264".into()),
            audio_codec: Some("aac".into()),
        };
        let far = ProbeInfo {
            duration_secs: Some(22.0),
            ..close.clone()
        };
        // Author-prefixed filename after the [ID] was removed.
        let item =
            classify_file_match(&id, "Author - Me at the Zoo 4K.mp4", Some(&close), true).unwrap();
        assert_eq!(item.confidence, "medium");
        assert_eq!(item.reason_code, "title_and_duration");
        assert_eq!(item.height, Some(1080));
        // Title only, with no author prefix, also works.
        let item = classify_file_match(&id, "Me_at_the_zoo_4K.mkv", Some(&close), true).unwrap();
        assert_eq!(item.confidence, "medium");
        // Same title but runtime clearly differs -> not a duplicate.
        assert!(classify_file_match(&id, "Me at the zoo 4K.mp4", Some(&far), true).is_none());
        // No probe/output -> low confidence.
        let item = classify_file_match(&id, "Me at the zoo 4K.mp4", None, false).unwrap();
        assert_eq!(item.confidence, "low");
        assert_eq!(item.reason_code, "title_only");
        // Missing expected duration -> low confidence.
        let mut unknown = identity();
        unknown.duration_secs = None;
        let item = classify_file_match(&unknown, "Me at the zoo 4K.mp4", None, true).unwrap();
        assert_eq!(item.confidence, "low");
    }

    #[test]
    fn tolerance_is_one_second_then_three() {
        assert_eq!(duration_tolerance(19.0), 1.0);
        assert_eq!(duration_tolerance(899.9), 1.0);
        assert_eq!(duration_tolerance(900.0), 3.0);
        assert_eq!(duration_tolerance(3600.0), 3.0);
    }

    #[test]
    fn token_is_stable_and_changes_when_items_change() {
        let id = identity();
        let f = format();
        let mut a = classify_file_match(&id, "Me at the zoo 4K.mp4", None, false).unwrap();
        a.path = Some("Downloads/Me at the zoo 4K.mp4".into());
        let t1 = build_duplicate_token(&id, "Downloads", &f, &[a.clone()]);
        let t2 = build_duplicate_token(&id, "Downloads", &f, &[a.clone()]);
        assert_eq!(t1, t2);
        let t3 = build_duplicate_token(&id, "Other", &f, &[a.clone()]);
        assert_ne!(t1, t3);
        let mut other_format = f.clone();
        other_format.key = "best".into();
        assert_ne!(
            t1,
            build_duplicate_token(&id, "Downloads", &other_format, &[a.clone()])
        );
        let mut b = a.clone();
        b.confidence = "high".into();
        assert_ne!(t1, build_duplicate_token(&id, "Downloads", &f, &[a, b]));
    }

    #[tokio::test]
    async fn probe_cache_is_bounded_lru_including_negative_entries() {
        let cache = ProbeCache::new(2);
        cache.insert("a".into(), None).await;
        cache.insert("b".into(), None).await;
        assert_eq!(cache.len().await, 2);
        // Touching "a" makes "b" the least recently used entry.
        assert!(cache.get("a").await.is_some());
        cache.insert("c".into(), None).await;
        assert_eq!(cache.len().await, 2);
        assert!(
            cache.get("b").await.is_none(),
            "least recently used entry should be evicted"
        );
        assert!(cache.get("a").await.is_some());
        assert!(cache.get("c").await.is_some());
        // Updating an existing key does not grow the cache.
        let info = Some(ProbeInfo {
            duration_secs: Some(1.5),
            ..ProbeInfo::default()
        });
        cache.insert("a".into(), info).await;
        assert_eq!(cache.len().await, 2);
        let hit = cache.get("a").await.unwrap().unwrap();
        assert_eq!(hit.duration_secs, Some(1.5));
        // Capacity zero never retains entries.
        let zero = ProbeCache::new(0);
        zero.insert("x".into(), None).await;
        assert!(zero.is_empty().await);
    }
}
