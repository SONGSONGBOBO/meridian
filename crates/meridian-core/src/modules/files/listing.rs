//! Directory listing, recursive search, sorting and metadata enrichment.

use super::cache::{BrowseCache, PageKey, PageSlot, Snapshot};
use crate::error::CoreError;
use crate::models::{
    AccessScope, AuthorFacet, DirEntry, DirListing, FileEntry, FileFacets, FileListing,
    SearchResponse, TagFacet, TagRef, VideoBrief,
};
use crate::modules::files::access::{self, AccessContext, SpaceKind};
use crate::modules::files::paths::{file_key, file_kind_from_name};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

pub const MAX_SEARCH_VISITED: usize = 50_000;
pub const MAX_SEARCH_DEPTH: usize = 8;

#[derive(Eq, PartialEq, Ord, PartialOrd)]
enum SortToken {
    Number(usize, String),
    Text(String),
}

fn natural_key(name: &str) -> (Vec<SortToken>, String, String) {
    let mut rest = name;
    let mut tokens = Vec::new();
    while !rest.is_empty() {
        let digit = rest.as_bytes()[0].is_ascii_digit();
        let end = rest
            .find(|c: char| c.is_ascii_digit() != digit)
            .unwrap_or(rest.len());
        let (token, next) = rest.split_at(end);
        if digit {
            let n = token.trim_start_matches('0');
            tokens.push(SortToken::Number(n.len(), n.to_owned()));
        } else {
            tokens.push(SortToken::Text(token.to_lowercase()));
        }
        rest = next;
    }
    (tokens, name.to_lowercase(), name.to_owned())
}

pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    natural_key(a).cmp(&natural_key(b))
}

fn sort_entries(entries: &mut [FileEntry], sort: SortMode) {
    match sort {
        SortMode::NameAsc => entries.sort_by_cached_key(|e| (!e.is_dir, natural_key(&e.name))),
        SortMode::NameDesc => {
            entries.sort_by_cached_key(|e| (!e.is_dir, std::cmp::Reverse(natural_key(&e.name))))
        }
        _ => {
            // Avoid rebuilding the natural key on every comparison when most
            // files have the same extension, length or timestamp.
            entries.sort_by(|a, b| compare_field(a, b, sort));
            for tied in entries.chunk_by_mut(|a, b| compare_field(a, b, sort).is_eq()) {
                if tied.len() > 1 {
                    tied.sort_by_cached_key(|e| (natural_key(&e.name), e.path.clone()));
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SortMode {
    NameAsc,
    NameDesc,
    MtimeDesc,
    MtimeAsc,
    SizeDesc,
    SizeAsc,
    TypeAsc,
    TypeDesc,
}

impl SortMode {
    pub fn parse(value: Option<&str>) -> Self {
        match value.unwrap_or("name-asc") {
            "name-desc" => Self::NameDesc,
            "mtime-desc" => Self::MtimeDesc,
            "mtime-asc" => Self::MtimeAsc,
            "size-desc" => Self::SizeDesc,
            "size-asc" => Self::SizeAsc,
            "type-asc" => Self::TypeAsc,
            "type-desc" => Self::TypeDesc,
            _ => Self::NameAsc,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::NameAsc => "name-asc",
            Self::NameDesc => "name-desc",
            Self::MtimeDesc => "mtime-desc",
            Self::MtimeAsc => "mtime-asc",
            Self::SizeDesc => "size-desc",
            Self::SizeAsc => "size-asc",
            Self::TypeAsc => "type-asc",
            Self::TypeDesc => "type-desc",
        }
    }
}

fn ext_of(entry: &FileEntry) -> &str {
    entry.extension.as_deref().unwrap_or("")
}

fn compare_field(a: &FileEntry, b: &FileEntry, sort: SortMode) -> Ordering {
    let dir_ord = b.is_dir.cmp(&a.is_dir);
    if dir_ord != Ordering::Equal {
        return dir_ord;
    }
    match sort {
        SortMode::NameAsc => natural_cmp(&a.name, &b.name),
        SortMode::NameDesc => natural_cmp(&b.name, &a.name),
        SortMode::MtimeDesc => b.modified_at.cmp(&a.modified_at),
        SortMode::MtimeAsc => a.modified_at.cmp(&b.modified_at),
        SortMode::SizeDesc => {
            if a.is_dir || b.is_dir {
                Ordering::Equal
            } else {
                b.size.cmp(&a.size)
            }
        }
        SortMode::SizeAsc => {
            if a.is_dir || b.is_dir {
                Ordering::Equal
            } else {
                a.size.cmp(&b.size)
            }
        }
        SortMode::TypeAsc => {
            if a.is_dir || b.is_dir {
                Ordering::Equal
            } else {
                ext_of(a).cmp(ext_of(b))
            }
        }
        SortMode::TypeDesc => {
            if a.is_dir || b.is_dir {
                Ordering::Equal
            } else {
                ext_of(b).cmp(ext_of(a))
            }
        }
    }
}

/// Extract every `[token]` group from a file stem. Used for `[source-id]` recognition.
pub fn bracket_tokens(stem: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut inside = false;
    for ch in stem.chars() {
        match ch {
            '[' => {
                if inside && !current.trim().is_empty() {
                    out.push(current.trim().to_string());
                }
                current.clear();
                inside = true;
            }
            ']' => {
                if inside && !current.trim().is_empty() {
                    out.push(current.trim().to_string());
                }
                current.clear();
                inside = false;
            }
            _ => {
                if inside {
                    current.push(ch);
                }
            }
        }
    }
    out
}

const ENRICHMENT_CHUNK_SIZE: usize = 400;

fn chunked<T>(items: &[T], size: usize) -> impl Iterator<Item = &[T]> {
    items.chunks(size.max(1))
}

fn push_in_clause(qb: &mut QueryBuilder<'static, Sqlite>, len: usize) {
    for index in 0..len {
        if index > 0 {
            qb.push(",");
        }
        qb.push("?");
    }
}

const SKIP_NAMES: &[&str] = &[
    ".meridian-downloads",
    "$recycle.bin",
    "system volume information",
    "pagefile.sys",
    "hiberfil.sys",
    "swapfile.sys",
    "dumpstack.log.tmp",
    ".git",
    "node_modules",
];

/// Hide OS bookkeeping and repository metadata from the browser, matching the
/// legacy lan-files behavior (important when sharing a whole drive root).
pub(crate) fn skip_entry_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(".meridian-uploads")
        || name.eq_ignore_ascii_case(".DS_Store")
        || name.starts_with("._")
        || name.starts_with(".meridian-upload-")
        || name.starts_with(".meridian-tmp-")
        || SKIP_NAMES
            .iter()
            .any(|skipped| name.eq_ignore_ascii_case(skipped))
}

fn read_entries_at(
    canonical: &Path,
    logical_dir: &str,
    space_root: &Path,
    kind: &SpaceKind,
) -> Result<Vec<FileEntry>, CoreError> {
    let mut entries = Vec::new();
    for item in std::fs::read_dir(canonical)? {
        let Ok(item) = item else { continue };
        let name = item.file_name().to_string_lossy().to_string();
        if name.is_empty()
            || skip_entry_name(&name)
            || (logical_dir.is_empty() && access::reserved(&name))
        {
            continue;
        }
        let Ok(mut meta) = item.metadata() else {
            continue;
        };
        if meta.file_type().is_symlink() {
            let Ok(real) = std::fs::canonicalize(item.path()) else {
                continue;
            };
            if access::private_transfer(&real)
                || (*kind != SpaceKind::LocalAbsolute && !real.starts_with(space_root))
            {
                continue;
            }
            let Ok(target) = std::fs::metadata(real) else {
                continue;
            };
            meta = target;
        }
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let extension = if is_dir {
            None
        } else {
            Path::new(&name)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_lowercase())
        };
        let kind = if is_dir {
            "folder".to_string()
        } else {
            file_kind_from_name(&name)
        };
        let path = access::join_logical(logical_dir, &name);
        entries.push(FileEntry {
            name,
            path,
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            modified_at,
            kind,
            extension,
            tags: Vec::new(),
            video: None,
        });
    }
    Ok(entries)
}

#[derive(Default)]
pub struct Enrichment {
    tags: HashMap<String, Vec<TagRef>>,
    links: HashMap<String, VideoBrief>,
    by_source: HashMap<String, VideoBrief>,
}

impl Enrichment {
    /// Load tags, file links and `[source-id]` video briefs only for the given
    /// entries. Queries are chunked to stay well below SQLite's bind limit.
    pub async fn for_entries(
        pool: &SqlitePool,
        entries: &[FileEntry],
    ) -> Result<Self, sqlx::Error> {
        let mut keys: Vec<String> = Vec::new();
        let mut key_seen: HashSet<String> = HashSet::new();
        let mut tokens: Vec<String> = Vec::new();
        let mut token_seen: HashSet<String> = HashSet::new();
        for entry in entries.iter().filter(|entry| !entry.is_dir) {
            let key = file_key(&entry.path);
            if key_seen.insert(key.clone()) {
                keys.push(key);
            }
            let stem = Path::new(&entry.name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&entry.name);
            for token in bracket_tokens(stem) {
                let lower = token.to_lowercase();
                if !lower.is_empty() && token_seen.insert(lower.clone()) {
                    tokens.push(lower);
                }
            }
        }

        let mut tags: HashMap<String, Vec<TagRef>> = HashMap::new();
        for chunk in chunked(&keys, ENRICHMENT_CHUNK_SIZE) {
            let mut qb = QueryBuilder::new(
                "SELECT ft.file_key AS file_key, t.name AS name, t.color AS color \
                 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.root_id=(SELECT id FROM active_root) AND ft.file_key IN (",
            );
            push_in_clause(&mut qb, chunk.len());
            qb.push(") ORDER BY ft.file_key ASC, t.key ASC");
            let mut query = qb.build();
            for key in chunk {
                query = query.bind(key.as_str());
            }
            let rows = query.fetch_all(pool).await?;
            for row in rows {
                let key: String = row.try_get("file_key")?;
                tags.entry(key).or_default().push(TagRef {
                    name: row.try_get("name")?,
                    color: row.try_get("color")?,
                });
            }
        }

        let mut links: HashMap<String, VideoBrief> = HashMap::new();
        for chunk in chunked(&keys, ENRICHMENT_CHUNK_SIZE) {
            let mut qb = QueryBuilder::new(
                "SELECT fl.file_key AS file_key, v.id AS id, v.source_id AS source_id, \
                        v.extractor AS extractor, v.title AS title, v.uploader AS uploader, \
                        v.duration_secs AS duration_secs \
                 FROM file_links fl JOIN videos v ON v.id = fl.video_id WHERE fl.root_id=(SELECT id FROM active_root) AND fl.file_key IN (",
            );
            push_in_clause(&mut qb, chunk.len());
            qb.push(")");
            let mut query = qb.build();
            for key in chunk {
                query = query.bind(key.as_str());
            }
            let rows = query.fetch_all(pool).await?;
            for row in rows {
                let key: String = row.try_get("file_key")?;
                links.insert(
                    key,
                    VideoBrief {
                        video_id: row.try_get("id")?,
                        source_id: row.try_get("source_id")?,
                        extractor: row.try_get("extractor")?,
                        title: row.try_get("title")?,
                        uploader: row.try_get("uploader")?,
                        duration_secs: row.try_get("duration_secs")?,
                    },
                );
            }
        }

        let mut by_source: HashMap<String, VideoBrief> = HashMap::new();
        if !tokens.is_empty() {
            let wanted: HashSet<&str> = tokens.iter().map(String::as_str).collect();
            for chunk in chunked(&tokens, ENRICHMENT_CHUNK_SIZE) {
                let mut qb = QueryBuilder::new(
                    "SELECT id, source_id, extractor, title, uploader, duration_secs FROM videos \
                     WHERE LOWER(source_id) IN (",
                );
                push_in_clause(&mut qb, chunk.len());
                qb.push(") ORDER BY last_parsed_at ASC, id ASC");
                let mut query = qb.build();
                for token in chunk {
                    query = query.bind(token.as_str());
                }
                let rows = query.fetch_all(pool).await?;
                for row in rows {
                    let source_id: String = row.try_get("source_id")?;
                    let lower = source_id.to_lowercase();
                    if !wanted.contains(lower.as_str()) {
                        continue;
                    }
                    by_source.insert(
                        lower,
                        VideoBrief {
                            video_id: row.try_get("id")?,
                            source_id,
                            extractor: row.try_get("extractor")?,
                            title: row.try_get("title")?,
                            uploader: row.try_get("uploader")?,
                            duration_secs: row.try_get("duration_secs")?,
                        },
                    );
                }
            }
        }

        Ok(Enrichment {
            tags,
            links,
            by_source,
        })
    }
}

pub async fn load_enrichment(
    pool: &SqlitePool,
    entries: &[FileEntry],
) -> Result<Enrichment, sqlx::Error> {
    Enrichment::for_entries(pool, entries).await
}

fn enrich_entry(entry: &mut FileEntry, enrichment: &Enrichment) {
    if entry.is_dir {
        return;
    }
    let key = file_key(&entry.path);
    if let Some(tags) = enrichment.tags.get(&key) {
        entry.tags = tags.clone();
    }
    if let Some(video) = enrichment.links.get(&key) {
        entry.video = Some(video.clone());
        return;
    }
    // Existing files that carry a `[source-id]` token are linked automatically.
    let stem = Path::new(&entry.name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&entry.name);
    for token in bracket_tokens(stem) {
        if let Some(video) = enrichment.by_source.get(&token.to_lowercase()) {
            entry.video = Some(video.clone());
            break;
        }
    }
}

pub(crate) async fn enrich_entries(
    pool: &SqlitePool,
    entries: &mut [FileEntry],
) -> Result<(), CoreError> {
    if entries.is_empty() {
        return Ok(());
    }
    let enrichment = load_enrichment(pool, entries).await?;
    for entry in entries.iter_mut() {
        enrich_entry(entry, &enrichment);
    }
    Ok(())
}

pub async fn list_files(
    pool: &SqlitePool,
    root: &Path,
    rel: &str,
    sort: Option<&str>,
    tag_filter: Option<&str>,
    author_filter: Option<&str>,
) -> Result<FileListing, CoreError> {
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let ctx = AccessContext::primary_only(AccessScope::Remote, &canonical_root);
    list_files_scoped(pool, &ctx, rel, sort, tag_filter, author_filter).await
}

pub async fn list_files_scoped(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    sort: Option<&str>,
    tag_filter: Option<&str>,
    author_filter: Option<&str>,
) -> Result<FileListing, CoreError> {
    list_page(
        pool,
        ctx,
        path,
        sort,
        tag_filter,
        author_filter,
        FilePage::default(),
    )
    .await
}

#[derive(Default, Clone)]
pub struct FilePage {
    pub around: Option<String>,
    pub refresh: bool,
    pub limit: Option<usize>,
    pub offset: usize,
    pub navigation: bool,
}
impl FilePage {
    fn apply(self, entries: &mut Vec<FileEntry>) {
        let start = self.offset.min(entries.len());
        entries.drain(..start);
        if let Some(limit) = self.limit {
            entries.truncate(limit.clamp(1, 500));
        }
    }
}

async fn enrich(
    pool: &SqlitePool,
    ctx: &AccessContext,
    entries: &mut [FileEntry],
) -> Result<(), CoreError> {
    let mut paths = Vec::new();
    for (i, entry) in entries.iter_mut().enumerate() {
        if access::is_local_absolute(&entry.path) {
            let native = Path::new(&entry.path);
            for root in
                std::iter::once(&ctx.primary_root).chain(ctx.remote_roots.iter().map(|r| &r.path))
            {
                let plain = crate::platform::settings::display_path(root);
                if let Ok(rel) = native.strip_prefix(&plain) {
                    if let Some(path) = access::managed_path(ctx, &root.join(rel)) {
                        paths.push((i, std::mem::replace(&mut entry.path, path)));
                    }
                    break;
                }
            }
        }
    }
    let mut info = load_enrichment(pool, entries).await?;
    if ctx.directories_only {
        // A filename containing a source ID must not expose the global media catalog.
        info.by_source.clear();
        info.links.clear();
    }
    for entry in entries.iter_mut() {
        enrich_entry(entry, &info);
    }
    for (i, path) in paths {
        entries[i].path = path;
    }
    Ok(())
}

struct SnapshotSpec<'a> {
    resolved: &'a access::ResolvedDir,
    canonical: &'a Path,
    sort_mode: SortMode,
    tag_filter: Option<String>,
    author_filter: Option<String>,
    refresh: bool,
}

async fn ensure_snapshot(
    pool: &SqlitePool,
    ctx: &AccessContext,
    spec: SnapshotSpec<'_>,
) -> Result<Arc<PageSlot>, CoreError> {
    let SnapshotSpec {
        resolved,
        canonical,
        sort_mode,
        tag_filter,
        author_filter,
        refresh,
    } = spec;
    let filtered = tag_filter.is_some() || author_filter.is_some();
    let key = PageKey::new(
        ctx.scope,
        resolved,
        sort_mode.as_str(),
        tag_filter.clone(),
        author_filter.clone(),
    );
    let slot = ctx.cache.page(key, refresh);
    slot.get_or_try_init(|| async {
        let logical_dir = resolved.logical.clone();
        let space_root = resolved.space_root.clone();
        let space_kind = resolved.kind.clone();
        let canonical = canonical.to_path_buf();
        let mut entries = tokio::task::spawn_blocking(move || {
            let mut entries = read_entries_at(&canonical, &logical_dir, &space_root, &space_kind)?;
            sort_entries(&mut entries, sort_mode);
            Ok::<_, CoreError>(entries)
        })
        .await
        .map_err(|e| CoreError::bad_request(format!("读取目录失败: {e}")))??;
        let total = entries.len();
        if filtered {
            enrich(pool, ctx, &mut entries).await?;
            entries.retain(|entry| {
                if entry.is_dir {
                    return false;
                }
                if let Some(tag) = &tag_filter {
                    if !entry.tags.iter().any(|t| {
                        crate::modules::files::tags::normalize_tag_input(&t.name).to_lowercase()
                            == *tag
                    }) {
                        return false;
                    }
                }
                if let Some(author) = &author_filter {
                    let matches = entry
                        .video
                        .as_ref()
                        .and_then(|v| v.uploader.as_deref())
                        .map(|u| u == author)
                        .unwrap_or(false);
                    if !matches {
                        return false;
                    }
                }
                true
            });
        }
        let previews: Vec<_> = entries
            .iter()
            .enumerate()
            .filter_map(|(i, e)| (!e.is_dir && super::paths::is_previewable(&e.kind)).then_some(i))
            .collect();
        let video_index_cost = {
            #[cfg(feature = "videos")]
            {
                entries
                    .iter()
                    .filter(|entry| !entry.is_dir && entry.kind == "video" && entry.size > 0)
                    .count()
                    * std::mem::size_of::<usize>()
            }
            #[cfg(not(feature = "videos"))]
            {
                0usize
            }
        };
        let cost = entries.capacity() * std::mem::size_of::<FileEntry>()
            + previews.capacity() * std::mem::size_of::<usize>()
            + entries
                .iter()
                .map(|e| {
                    e.name.len()
                        + e.path.len()
                        + e.kind.len()
                        + e.extension.as_ref().map_or(0, String::len)
                        + e.tags
                            .iter()
                            .map(|t| 48 + t.name.len() + t.color.len())
                            .sum::<usize>()
                        + e.video.as_ref().map_or(0, |v| {
                            v.title.len()
                                + v.source_id.len()
                                + v.extractor.len()
                                + v.uploader.as_ref().map_or(0, String::len)
                        })
                })
                .sum::<usize>()
            + video_index_cost;
        ctx.cache.account(&slot, cost);
        Ok::<_, CoreError>(Snapshot::new(total, entries, previews))
    })
    .await?;
    Ok(slot)
}

pub async fn list_page(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    sort: Option<&str>,
    tag_filter: Option<&str>,
    author_filter: Option<&str>,
    page: FilePage,
) -> Result<FileListing, CoreError> {
    let resolved = access::resolve_dir_path(ctx, path)?;
    let sort_mode = SortMode::parse(sort);
    if resolved.kind == SpaceKind::Locations {
        let mut entries: Vec<FileEntry> = access::location_entries(ctx)
            .into_iter()
            .map(|entry| FileEntry {
                name: entry.name,
                path: entry.path,
                is_dir: true,
                size: 0,
                modified_at: entry.modified_at,
                kind: "folder".to_string(),
                extension: None,
                tags: Vec::new(),
                video: None,
            })
            .collect();
        let total = entries.len();
        sort_entries(&mut entries, sort_mode);
        page.apply(&mut entries);
        return Ok(FileListing {
            path: resolved.logical,
            parent: resolved.parent,
            breadcrumbs: resolved.breadcrumbs,
            entries,
            total,
            matched: total,
            preview_paths: None,
            preview_index: None,
            preview_total: None,
            filtered: false,
            sort: sort_mode.as_str().to_string(),
            root_name: resolved.root_name,
            writable: false,
        });
    }
    let canonical = resolved
        .canonical
        .clone()
        .ok_or_else(|| CoreError::not_found("目录不存在或无法访问"))?;
    let writable = access::is_writable_path(ctx, &canonical);
    let tag_filter = tag_filter
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(crate::modules::files::tags::tag_key_from_input);
    let tag_filter = match tag_filter {
        Some(Ok(key)) => Some(key),
        Some(Err(e)) => return Err(e),
        None => None,
    };
    let author_filter = author_filter
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let filtered = tag_filter.is_some() || author_filter.is_some();

    let slot = ensure_snapshot(
        pool,
        ctx,
        SnapshotSpec {
            resolved: &resolved,
            canonical: &canonical,
            sort_mode,
            tag_filter,
            author_filter,
            refresh: page.refresh,
        },
    )
    .await?;
    let snapshot = slot.get().expect("snapshot initialized");
    let total = snapshot.total;
    let matched = snapshot.entries.len();
    let start = page.offset.min(matched);
    let count = page.limit.map_or(matched, |n| n.clamp(1, 500));
    let mut entries = snapshot.entries[start..start.saturating_add(count).min(matched)].to_vec();
    let mut preview_index = None;
    let mut preview_total = None;
    let preview_paths = page.navigation.then(|| {
        let indices = &snapshot.previews;
        let path_at = |idx: usize| snapshot.entries[indices[idx]].path.clone();
        if let Some(anchor) = page.around.as_deref() {
            preview_total = Some(indices.len());
            preview_index = indices
                .iter()
                .position(|&i| snapshot.entries[i].path == anchor);
            // Place the anchor in the middle. Wrap in directory order.
            let Some(pos) = preview_index else {
                return Vec::new();
            };
            let n = indices.len();
            let radius = 16.min(n / 2);
            return (0..n.min(33))
                .map(|i| path_at((pos + n + i - radius) % n))
                .collect();
        }
        (0..indices.len()).map(path_at).collect()
    });
    if !filtered {
        enrich(pool, ctx, &mut entries).await?;
    }
    Ok(FileListing {
        matched,
        preview_paths,
        preview_index,
        preview_total,
        parent: resolved.parent,
        path: resolved.logical,
        breadcrumbs: resolved.breadcrumbs,
        entries,
        total,
        filtered,
        sort: sort_mode.as_str().to_string(),
        root_name: resolved.root_name,
        writable,
    })
}

#[cfg(feature = "videos")]
pub async fn list_media_folder_page(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    around: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<FileListing, CoreError> {
    let limit = limit.clamp(1, 200);
    let resolved = access::resolve_dir_path(ctx, path)?;
    let sort_mode = SortMode::NameAsc;
    if resolved.kind == SpaceKind::Locations {
        return Ok(FileListing {
            matched: 0,
            preview_paths: None,
            preview_index: None,
            preview_total: None,
            path: resolved.logical,
            parent: resolved.parent,
            breadcrumbs: resolved.breadcrumbs,
            entries: Vec::new(),
            total: access::location_entries(ctx).len(),
            filtered: true,
            sort: sort_mode.as_str().to_string(),
            root_name: resolved.root_name,
            writable: false,
        });
    }
    let canonical = resolved
        .canonical
        .clone()
        .ok_or_else(|| CoreError::not_found("目录不存在或无法访问"))?;
    let writable = access::is_writable_path(ctx, &canonical);
    let slot = ensure_snapshot(
        pool,
        ctx,
        SnapshotSpec {
            resolved: &resolved,
            canonical: &canonical,
            sort_mode,
            tag_filter: None,
            author_filter: None,
            refresh: false,
        },
    )
    .await?;
    let snapshot = slot.get().expect("snapshot initialized");
    let videos = snapshot.video_indices();
    let preview_index = around.and_then(|wanted| {
        videos
            .iter()
            .position(|&index| snapshot.entries[index].path == wanted)
    });
    let start = preview_index.map_or(offset, |index| (index / limit) * limit);
    let mut entries = Vec::new();
    if start < videos.len() {
        let end = videos.len().min(start.saturating_add(limit));
        entries.reserve(end - start);
        entries.extend(
            videos[start..end]
                .iter()
                .map(|&index| snapshot.entries[index].clone()),
        );
    }
    if !entries.is_empty() {
        enrich(pool, ctx, &mut entries).await?;
    }
    Ok(FileListing {
        matched: videos.len(),
        preview_paths: None,
        preview_index,
        preview_total: None,
        path: resolved.logical,
        parent: resolved.parent,
        breadcrumbs: resolved.breadcrumbs,
        entries,
        total: snapshot.total,
        filtered: true,
        sort: sort_mode.as_str().to_string(),
        root_name: resolved.root_name,
        writable,
    })
}

pub async fn search_files(
    pool: &SqlitePool,
    root: &Path,
    rel: &str,
    query: &str,
    limit: usize,
) -> Result<SearchResponse, CoreError> {
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let ctx = AccessContext::primary_only(AccessScope::Remote, &canonical_root);
    search_files_scoped(pool, &ctx, rel, query, limit).await
}

pub(crate) fn search_kind_matches(kind: &str, name: &str, is_dir: bool, size: u64) -> bool {
    match kind {
        "" => true,
        "folder" => is_dir,
        "file" => !is_dir,
        "video" => !is_dir && size > 0 && file_kind_from_name(name) == "video",
        "audio" | "image" => !is_dir && file_kind_from_name(name) == kind,
        _ => false,
    }
}

pub async fn search_files_scoped(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    query: &str,
    limit: usize,
) -> Result<SearchResponse, CoreError> {
    search_files_scoped_inner(pool, ctx, path, query, limit, "").await
}

pub(crate) async fn search_files_filtered_scoped(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    query: &str,
    limit: usize,
    search_kind: &str,
) -> Result<SearchResponse, CoreError> {
    search_files_scoped_inner(pool, ctx, path, query, limit, search_kind).await
}

async fn search_files_scoped_inner(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    query: &str,
    limit: usize,
    search_kind: &str,
) -> Result<SearchResponse, CoreError> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Err(CoreError::bad_request("请输入要搜索的文件名"));
    }
    let limit = limit.clamp(1, 300);
    let resolved = access::resolve_dir_path(ctx, path)?;
    if resolved.kind == SpaceKind::Locations && !ctx.directories_only {
        return Err(CoreError::bad_request("请先进入具体位置后再搜索"));
    }
    let logical = resolved.logical.clone();
    let search_kind = search_kind.to_string();
    let view = ctx.clone();
    let (raw_hits, truncated) = tokio::task::spawn_blocking(move || {
        let mut visited = 0;
        let mut hits = Vec::new();
        let mut truncated = false;
        let mut walk = |dir: &access::ResolvedDir| -> Result<bool, CoreError> {
            let canonical = dir
                .canonical
                .as_deref()
                .ok_or_else(|| CoreError::not_found("目录不存在或无法访问"))?;
            let (entries, partial) = search_files_at(
                SearchWalk {
                    cache: &view.cache,
                    base_canonical: canonical,
                    base_logical: &dir.logical,
                    space_root: &dir.space_root,
                    space_kind: &dir.kind,
                    query: &q,
                    limit: limit - hits.len(),
                    result_kind: &search_kind,
                },
                &mut visited,
            )?;
            hits.extend(entries);
            truncated |= partial;
            Ok(hits.len() >= limit || visited >= MAX_SEARCH_VISITED)
        };
        if resolved.kind == SpaceKind::Locations {
            // All selected groups share a single traversal budget.
            for root in &view.remote_roots {
                let base = format!("{}{}", access::REMOTE_ROOT_PREFIX, root.id);
                if let Ok(dir) = access::resolve_dir_path(&view, &base) {
                    if walk(&dir)? {
                        truncated = true;
                        break;
                    }
                }
            }
        } else {
            walk(&resolved)?;
        }
        Ok::<_, CoreError>((hits, truncated))
    })
    .await
    .map_err(|e| CoreError::bad_request(format!("搜索失败: {e}")))??;
    let mut items: Vec<FileEntry> = raw_hits;
    enrich(pool, ctx, &mut items).await?;
    items.sort_by_cached_key(|e| natural_key(&e.path));
    Ok(SearchResponse {
        query: query.trim().to_string(),
        path: logical,
        total: items.len(),
        items,
        truncated,
        engine: "directory".to_string(),
        notice: None,
    })
}

struct SearchWalk<'a> {
    cache: &'a BrowseCache,
    base_canonical: &'a Path,
    base_logical: &'a str,
    space_root: &'a Path,
    space_kind: &'a SpaceKind,
    query: &'a str,
    limit: usize,
    result_kind: &'a str,
}

fn search_files_at(
    walk: SearchWalk<'_>,
    visited: &mut usize,
) -> Result<(Vec<FileEntry>, bool), CoreError> {
    let SearchWalk {
        cache,
        base_canonical,
        base_logical,
        space_root,
        space_kind,
        query: q,
        limit,
        result_kind,
    } = walk;
    let allow_outside = *space_kind == SpaceKind::LocalAbsolute;
    let mut hits = Vec::new();
    if *visited >= MAX_SEARCH_VISITED || limit == 0 {
        return Ok((hits, true));
    }
    let mut truncated = false;
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    seen_dirs.insert(base_canonical.to_path_buf());
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((base_canonical.to_path_buf(), base_logical.to_string(), 0));

    'outer: while let Some((dir, logical_dir, depth)) = queue.pop_front() {
        // A queued child could have been replaced while walking its siblings.
        if depth > 0
            && !std::fs::canonicalize(&dir).is_ok_and(|p| p == dir && !access::private_transfer(&p))
        {
            continue;
        }
        let Ok(names) = cache.names(&dir, MAX_SEARCH_VISITED - *visited) else {
            continue;
        };
        for item in names.iter() {
            *visited += 1;
            if *visited > MAX_SEARCH_VISITED {
                truncated = true;
                break 'outer;
            }
            let file_type = item.kind;
            let name_matched = item.folded.contains(q);
            if !file_type.is_dir() && !name_matched {
                continue;
            }
            let name = &item.name;
            if (logical_dir.is_empty() && access::reserved(name)) || skip_entry_name(name) {
                continue;
            }
            let mut fs_path = dir.join(name);
            // Always check the live entry; a cached regular file might have
            // become a link since enumeration. Never walk a directory link.
            let Ok(link) = std::fs::symlink_metadata(&fs_path) else {
                continue;
            };
            let file_type = link.file_type();
            if file_type.is_symlink() {
                match std::fs::canonicalize(&fs_path) {
                    Ok(p) => {
                        if access::private_transfer(&p)
                            || (!allow_outside && !p.starts_with(space_root))
                        {
                            continue;
                        }
                        fs_path = p;
                    }
                    Err(_) => continue,
                }
            }
            let meta = if file_type.is_symlink() {
                let Ok(target) = std::fs::metadata(&fs_path) else {
                    continue;
                };
                if target.is_dir() {
                    continue;
                }
                target
            } else {
                link
            };
            let is_dir = meta.is_dir();
            if !is_dir && !meta.is_file() {
                continue;
            }
            let logical_path = access::join_logical(&logical_dir, name);
            let matched = name_matched
                && search_kind_matches(
                    result_kind,
                    name,
                    is_dir,
                    if is_dir { 0 } else { meta.len() },
                );
            if matched {
                let name = name.clone();
                let modified_at = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                let extension = if is_dir {
                    None
                } else {
                    Path::new(&name)
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.to_lowercase())
                };
                let kind = if is_dir {
                    "folder".to_string()
                } else {
                    file_kind_from_name(&name)
                };
                hits.push(FileEntry {
                    name,
                    path: logical_path.clone(),
                    is_dir,
                    size: if is_dir { 0 } else { meta.len() },
                    modified_at,
                    kind,
                    extension,
                    tags: Vec::new(),
                    video: None,
                });
                if hits.len() >= limit {
                    truncated = true;
                    break 'outer;
                }
            }
            if is_dir {
                if let Ok(canonical_child) = std::fs::canonicalize(&fs_path) {
                    if allow_outside || canonical_child.starts_with(space_root) {
                        if depth < MAX_SEARCH_DEPTH {
                            if seen_dirs.insert(canonical_child.clone()) {
                                queue.push_back((canonical_child, logical_path, depth + 1));
                            }
                        } else if seen_dirs.insert(canonical_child) {
                            truncated = true;
                        }
                    }
                }
            }
        }
    }
    Ok((hits, truncated))
}

fn read_dirs_at(
    canonical: &Path,
    logical_dir: &str,
    space_root: &Path,
    kind: &SpaceKind,
) -> Result<Vec<DirEntry>, CoreError> {
    let mut dirs = Vec::new();
    for item in std::fs::read_dir(canonical)? {
        let Ok(item) = item else { continue };
        let name = item.file_name().to_string_lossy().to_string();
        if name.is_empty()
            || skip_entry_name(&name)
            || (logical_dir.is_empty() && access::reserved(&name))
        {
            continue;
        }
        let link_meta = match std::fs::symlink_metadata(item.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let real = if link_meta.file_type().is_symlink() {
            match std::fs::canonicalize(item.path()) {
                Ok(p) => {
                    if access::private_transfer(&p)
                        || (*kind != SpaceKind::LocalAbsolute && !p.starts_with(space_root))
                    {
                        continue;
                    }
                    p
                }
                Err(_) => continue,
            }
        } else {
            item.path()
        };
        let meta = match std::fs::metadata(&real) {
            Ok(m) if m.is_dir() => m,
            _ => continue,
        };
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        dirs.push(DirEntry {
            name: name.clone(),
            path: access::join_logical(logical_dir, &name),
            modified_at,
        });
    }
    dirs.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.path.cmp(&b.path)));
    Ok(dirs)
}

/// List only subdirectories of `rel` inside `root` (primary relative legacy).
/// Intended for the directory picker and existing callers.
pub async fn list_directories(root: &Path, rel: &str) -> Result<DirListing, CoreError> {
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let ctx = AccessContext::primary_only(AccessScope::Remote, &canonical_root);
    list_directories_scoped(&ctx, rel).await
}

pub async fn list_directories_scoped(
    ctx: &AccessContext,
    path: &str,
) -> Result<DirListing, CoreError> {
    let resolved = access::resolve_dir_path(ctx, path)?;
    if resolved.kind == SpaceKind::Locations {
        let mut entries: Vec<DirEntry> = access::location_entries(ctx)
            .into_iter()
            .map(|entry| DirEntry {
                name: entry.name,
                path: entry.path,
                modified_at: entry.modified_at,
            })
            .collect();
        entries.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.path.cmp(&b.path)));
        return Ok(DirListing {
            path: resolved.logical,
            parent: None,
            breadcrumbs: Vec::new(),
            total: entries.len(),
            entries,
            root_name: resolved.root_name,
        });
    }
    let canonical = resolved
        .canonical
        .clone()
        .ok_or_else(|| CoreError::not_found("目录不存在或无法访问"))?;
    let logical_dir = resolved.logical.clone();
    let space_root = resolved.space_root.clone();
    let kind = resolved.kind.clone();
    let entries = tokio::task::spawn_blocking(move || {
        read_dirs_at(&canonical, &logical_dir, &space_root, &kind)
    })
    .await
    .map_err(|e| CoreError::bad_request(format!("读取目录失败: {e}")))??;
    Ok(DirListing {
        path: resolved.logical,
        parent: resolved.parent,
        breadcrumbs: resolved.breadcrumbs,
        total: entries.len(),
        entries,
        root_name: resolved.root_name,
    })
}
pub async fn get_facets(pool: &SqlitePool) -> Result<FileFacets, CoreError> {
    scoped_facets(pool, &[], false).await
}

pub(crate) async fn scoped_facets(
    pool: &SqlitePool,
    roots: &[String],
    local: bool,
) -> Result<FileFacets, CoreError> {
    let tag_rows = sqlx::query(
        "SELECT t.name AS name, t.color AS color, COUNT(ft.file_key) AS count \
         FROM tags t JOIN file_tags ft ON ft.tag_id = t.id WHERE ft.root_id=(SELECT id FROM active_root) \
         AND (?1 OR substr(ft.file_key,1,4)<>'abs:') \
         AND (substr(ft.file_rel,1,6)<>'@root/' OR EXISTS(SELECT 1 FROM json_each(?2) r WHERE substr(ft.file_rel,1,length(r.value))=r.value)) \
         GROUP BY t.id HAVING COUNT(ft.file_key) > 0 \
         ORDER BY count DESC, t.name COLLATE NOCASE ASC",
    )
    .bind(local).bind(serde_json::to_string(roots)?)
    .fetch_all(pool)
    .await?;
    let mut tags = Vec::new();
    for row in tag_rows {
        tags.push(TagFacet {
            name: row.try_get("name")?,
            color: row.try_get("color")?,
            count: row.try_get::<i64, _>("count")?.max(0) as u32,
        });
    }
    let author_rows = sqlx::query(
        "SELECT uploader AS name, COUNT(*) AS count FROM videos \
         WHERE uploader IS NOT NULL AND TRIM(uploader) <> '' \
         GROUP BY uploader ORDER BY count DESC, uploader COLLATE NOCASE ASC",
    )
    .fetch_all(pool)
    .await?;
    let mut authors = Vec::new();
    for row in author_rows {
        authors.push(AuthorFacet {
            name: row.try_get("name")?,
            count: row.try_get::<i64, _>("count")?.max(0) as u32,
        });
    }
    Ok(FileFacets { tags, authors })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_sort_handles_numbers_and_case() {
        let mut v = ["a10", "A2", "a1", "b1", "a02", "a"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v[0], "a");
        assert_eq!(v[1], "a1");
        assert!(natural_cmp("a2", "a10") == Ordering::Less);
        assert!(natural_cmp("混合2", "混合10") == Ordering::Less);
        assert!(natural_cmp("alpha", "Beta") == Ordering::Less);
    }

    #[test]
    fn bracket_tokens_extract_source_ids() {
        assert_eq!(bracket_tokens("Title [abc123]"), vec!["abc123"]);
        assert_eq!(
            bracket_tokens("A [b] title [id-2]"),
            vec!["b".to_string(), "id-2".to_string()]
        );
        assert!(bracket_tokens("no id").is_empty());
    }

    #[test]
    fn dirs_always_sort_first_and_size_sort_falls_back_to_name() {
        let entry = |name: &str, is_dir: bool, size: u64, modified: i64| FileEntry {
            name: name.to_string(),
            path: name.to_string(),
            is_dir,
            size,
            modified_at: modified,
            kind: if is_dir {
                "folder".into()
            } else {
                "text".into()
            },
            extension: None,
            tags: vec![],
            video: None,
        };
        let mut v = [
            entry("b.txt", false, 10, 5),
            entry("folder-z", true, 0, 1),
            entry("a.txt", false, 10, 2),
            entry("folder-a", true, 0, 3),
        ];
        sort_entries(&mut v, SortMode::SizeDesc);
        assert_eq!(v[0].name, "folder-a");
        assert_eq!(v[1].name, "folder-z");
        assert_eq!(v[2].name, "a.txt"); // equal size -> natural name ascending
        assert_eq!(v[3].name, "b.txt");
    }

    #[test]
    fn hidden_finder_metadata_is_skipped_but_dotfiles_are_visible() {
        assert!(skip_entry_name(".DS_Store"));
        assert!(skip_entry_name("._IMG_0002.HEIC"));
        assert!(!skip_entry_name(".notes"));
    }

    #[tokio::test]
    async fn enrichment_queries_chunks_and_matches_tags_links_and_source_tokens() {
        let temp = tempfile::tempdir().unwrap();
        let config =
            crate::config::CoreConfig::new(temp.path().join("share"), temp.path().join("data"));
        let pool = crate::platform::db::connect(&config).await.unwrap();
        let now = 1_700_000_000_000i64;
        let alpha_id: i64 = sqlx::query_scalar(
            "INSERT INTO tags(name, key, color, created_at) VALUES('Alpha', 'alpha', '#111111', ?) RETURNING id",
        )
        .bind(now)
        .fetch_one(&pool)
        .await
        .unwrap();
        let zeta_id: i64 = sqlx::query_scalar(
            "INSERT INTO tags(name, key, color, created_at) VALUES('Zeta', 'zeta', '#222222', ?) RETURNING id",
        )
        .bind(now)
        .fetch_one(&pool)
        .await
        .unwrap();
        for tag_id in [zeta_id, alpha_id] {
            sqlx::query(
                "INSERT INTO file_tags(root_id,file_key, tag_id, file_rel, created_at) VALUES((SELECT id FROM active_root),'dir/file-0.txt', ?, 'dir/file-0.txt', ?)",
            )
            .bind(tag_id)
            .bind(now)
            .execute(&pool)
            .await
            .unwrap();
        }
        let video_id: i64 = sqlx::query_scalar(
            "INSERT INTO videos(extractor, source_id, title, uploader, duration_secs, webpage_url, \
             metadata_json, first_seen_at, last_parsed_at, parsed_count) \
             VALUES('youtube', 'VIDA', 'Clip A', 'Author A', 12.0, 'https://example.com/v/vida', '{}', ?, ?, 1) \
             RETURNING id",
        )
        .bind(now)
        .bind(now)
        .fetch_one(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO file_links(root_id,file_key, video_id, file_rel, created_at) VALUES((SELECT id FROM active_root),'dir/file-1.txt', ?, 'dir/file-1.txt', ?)",
        )
        .bind(video_id)
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();

        let make_entry = |name: String, path: String| FileEntry {
            name,
            path,
            is_dir: false,
            size: 1,
            modified_at: now,
            kind: "text".to_string(),
            extension: None,
            tags: Vec::new(),
            video: None,
        };
        // More entries than ENRICHMENT_CHUNK_SIZE to exercise chunked IN queries.
        let mut entries: Vec<FileEntry> = (0..ENRICHMENT_CHUNK_SIZE + 25)
            .map(|i| make_entry(format!("file-{i}.txt"), format!("dir/file-{i}.txt")))
            .collect();
        entries[2] = make_entry("Clip [vida].mp4".to_string(), "Clip [vida].mp4".to_string());

        let enrichment = load_enrichment(&pool, &entries).await.unwrap();
        for entry in entries.iter_mut() {
            if !entry.is_dir {
                enrich_entry(entry, &enrichment);
            }
        }
        let names: Vec<&str> = entries[0].tags.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "Zeta"]);
        assert_eq!(
            entries[1].video.as_ref().map(|v| v.title.as_str()),
            Some("Clip A")
        );
        assert_eq!(
            entries[2].video.as_ref().map(|v| v.uploader.as_deref()),
            Some(Some("Author A")),
            "uppercase stored source_id should match a lowercase [token]"
        );
        assert!(entries[3].tags.is_empty());
        assert!(entries[3].video.is_none());
        assert!(entries.last().unwrap().video.is_none());
    }
}
