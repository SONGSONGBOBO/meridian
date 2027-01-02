//! Unified search across the bounded directory walker, the manual index and Everything.

use crate::error::CoreError;
use crate::models::{AccessScope, FileEntry, SearchOptions, SearchResponse};
use crate::modules::files::access::{self, AccessContext, ResolvedDir, SpaceKind};
use crate::modules::files::find::ActiveIndex;
use crate::modules::files::listing;
use crate::modules::files::paths::file_kind_from_name;
use sqlx::SqlitePool;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::UNIX_EPOCH;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Engine {
    Auto,
    Directory,
    Index,
    Everything,
}

impl Engine {
    fn parse(raw: &str) -> Result<Self, CoreError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Ok(Self::Auto),
            "directory" => Ok(Self::Directory),
            "index" => Ok(Self::Index),
            "everything" => Ok(Self::Everything),
            other => Err(CoreError::bad_request(format!("不支持的搜索引擎：{other}"))),
        }
    }
}

fn normalize_kind(raw: &str) -> Result<String, CoreError> {
    let kind = raw.trim().to_ascii_lowercase();
    match kind.as_str() {
        "" | "video" | "audio" | "image" | "folder" | "file" => Ok(kind),
        _ => Err(CoreError::bad_request(format!(
            "不支持的文件类型筛选：{kind}"
        ))),
    }
}

struct VerifiedIndex {
    active: ActiveIndex,
    canonical: PathBuf,
    logical: String,
}

struct SearchRequest {
    ctx: AccessContext,
    data_dir: PathBuf,
    active_index: Option<ActiveIndex>,
    path: String,
    query: String,
    kind: String,
    limit: usize,
    engine: Engine,
    global: bool,
}

struct EngineSearch<'a> {
    ctx: &'a AccessContext,
    data_dir: &'a Path,
    query: &'a str,
    query_lower: &'a str,
    kind: &'a str,
    limit: usize,
}

enum BlockingOutcome {
    Directory {
        path: String,
    },
    Response {
        engine: &'static str,
        path: String,
        items: Vec<FileEntry>,
        truncated: bool,
        notice: Option<String>,
    },
}

pub(crate) async fn search_files(
    pool: &SqlitePool,
    ctx: &AccessContext,
    data_dir: &Path,
    active_index: Option<ActiveIndex>,
    options: SearchOptions,
) -> Result<SearchResponse, CoreError> {
    let engine = Engine::parse(&options.engine)?;
    let kind = normalize_kind(&options.kind)?;
    let limit = options.limit.clamp(1, 300);
    if options.global && ctx.scope != AccessScope::Local {
        return Err(CoreError::forbidden("全局搜索仅限本机使用"));
    }
    if matches!(engine, Engine::Index | Engine::Everything) && ctx.scope != AccessScope::Local {
        return Err(CoreError::forbidden("此搜索引擎仅限本机使用"));
    }

    let raw_query = options.query;
    let path = options.path;
    let global = options.global;
    let query_text = raw_query.trim().to_string();
    let allow_empty = engine == Engine::Index && kind == "video" && global;
    if query_text.is_empty() && !allow_empty {
        return Err(CoreError::bad_request("请输入要搜索的文件名"));
    }

    if ctx.directories_only && (path.is_empty() || path == access::LOCATIONS_PATH) {
        return search_directory(pool, ctx, &path, &raw_query, limit, &kind).await;
    }

    if engine == Engine::Directory {
        let directory_path = if global { "" } else { path.as_str() };
        return search_directory(pool, ctx, directory_path, &raw_query, limit, &kind).await;
    }

    let fallback_kind = kind.clone();
    let request = SearchRequest {
        ctx: ctx.clone(),
        data_dir: data_dir.to_path_buf(),
        active_index: if ctx.scope == AccessScope::Local {
            active_index
        } else {
            None
        },
        path: path.clone(),
        query: query_text.clone(),
        kind,
        limit,
        engine,
        global,
    };
    let outcome = tokio::task::spawn_blocking(move || execute_blocking(request))
        .await
        .map_err(|error| CoreError::bad_request(format!("搜索失败: {error}")))??;

    let (engine_name, response_path, mut items, truncated, notice) = match outcome {
        BlockingOutcome::Directory {
            path: directory_path,
        } => {
            return search_directory(
                pool,
                ctx,
                &directory_path,
                &raw_query,
                limit,
                &fallback_kind,
            )
            .await;
        }
        BlockingOutcome::Response {
            engine,
            path,
            items,
            truncated,
            notice,
        } => (engine, path, items, truncated, notice),
    };
    listing::enrich_entries(pool, &mut items).await?;
    let total = items.len();
    Ok(SearchResponse {
        query: query_text,
        path: response_path,
        items,
        total,
        truncated,
        engine: engine_name.to_string(),
        notice,
    })
}

async fn search_directory(
    pool: &SqlitePool,
    ctx: &AccessContext,
    path: &str,
    query: &str,
    limit: usize,
    kind: &str,
) -> Result<SearchResponse, CoreError> {
    if kind.is_empty() {
        listing::search_files_scoped(pool, ctx, path, query, limit).await
    } else {
        listing::search_files_filtered_scoped(pool, ctx, path, query, limit, kind).await
    }
}

fn execute_blocking(request: SearchRequest) -> Result<BlockingOutcome, CoreError> {
    let SearchRequest {
        ctx,
        data_dir,
        active_index,
        path,
        query,
        kind,
        limit,
        engine,
        global,
    } = request;
    let verified = active_index.and_then(|active| revalidate_index(&ctx, &data_dir, active));
    let query_lower = query.to_lowercase();
    let search = EngineSearch {
        ctx: &ctx,
        data_dir: &data_dir,
        query: &query,
        query_lower: &query_lower,
        kind: &kind,
        limit,
    };

    if global {
        return Ok(match engine {
            Engine::Auto => {
                if let Some(verified) = verified.as_ref() {
                    index_outcome(
                        &search,
                        verified,
                        &verified.canonical,
                        "",
                        verified.logical.clone(),
                    )
                } else if is_volume_root(&ctx.primary_root) {
                    none_outcome(
                        String::new(),
                        "主共享根为磁盘根目录且未建立索引，未自动递归搜索；请先建立索引，或显式选择目录搜索。",
                    )
                } else {
                    BlockingOutcome::Directory {
                        path: String::new(),
                    }
                }
            }
            Engine::Index => {
                if let Some(verified) = verified.as_ref() {
                    index_outcome(
                        &search,
                        verified,
                        &verified.canonical,
                        "",
                        verified.logical.clone(),
                    )
                } else {
                    none_outcome(
                        String::new(),
                        "当前没有可用的文件索引，请先建立索引，或关闭全局搜索后使用目录搜索。",
                    )
                }
            }
            Engine::Everything => {
                let primary = ctx.primary_root.clone();
                everything_outcome(
                    &search,
                    &primary,
                    String::new(),
                    "Everything 搜索当前不可用，请使用内置索引或目录搜索。",
                )
            }
            Engine::Directory => unreachable!(),
        });
    }

    let requested = resolve_search_dir(&ctx, &path)?;
    match engine {
        Engine::Auto => {
            if let Some(verified) = verified.as_ref() {
                if let Some((within, boundary)) = index_within(verified, &requested) {
                    return Ok(index_outcome(
                        &search,
                        verified,
                        &boundary,
                        &within,
                        requested.logical.clone(),
                    ));
                }
            }
            let Some(canonical) = requested.canonical.as_deref() else {
                return Err(CoreError::not_found("目录不存在或无法访问"));
            };
            if is_volume_root(canonical) {
                return Ok(none_outcome(
                    requested.logical,
                    "磁盘根目录未建立索引，未自动递归搜索；请先建立索引，或显式选择目录搜索。",
                ));
            }
            Ok(BlockingOutcome::Directory { path })
        }
        Engine::Index => {
            let Some(verified) = verified.as_ref() else {
                return Ok(none_outcome(
                    requested.logical,
                    "当前没有可用的文件索引，请先建立索引，或改用目录搜索。",
                ));
            };
            let Some((within, boundary)) = index_within(verified, &requested) else {
                return Ok(none_outcome(
                    requested.logical,
                    "当前目录不在索引范围内，请切换或重建索引，或改用目录搜索。",
                ));
            };
            Ok(index_outcome(
                &search,
                verified,
                &boundary,
                &within,
                requested.logical,
            ))
        }
        Engine::Everything => {
            let Some(boundary) = requested.canonical.clone() else {
                return Err(CoreError::not_found("目录不存在或无法访问"));
            };
            Ok(everything_outcome(
                &search,
                &boundary,
                requested.logical,
                "Everything 搜索当前不可用，请使用内置索引或目录搜索。",
            ))
        }
        Engine::Directory => unreachable!(),
    }
}

fn revalidate_index(
    ctx: &AccessContext,
    data_dir: &Path,
    active: ActiveIndex,
) -> Option<VerifiedIndex> {
    if ctx.scope != AccessScope::Local {
        return None;
    }
    let resolved = access::resolve_dir_path(ctx, &active.logical).ok()?;
    if resolved.kind == SpaceKind::Locations {
        return None;
    }
    let canonical = resolved.canonical?;
    if !same_path(&canonical, &active.canonical) {
        return None;
    }
    if path_within_or_equal(&canonical, data_dir) || access::private_transfer(&canonical) {
        return None;
    }
    Some(VerifiedIndex {
        active,
        canonical,
        logical: resolved.logical,
    })
}

fn resolve_search_dir(ctx: &AccessContext, raw: &str) -> Result<ResolvedDir, CoreError> {
    let resolved = access::resolve_dir_path(ctx, raw)?;
    if resolved.kind == SpaceKind::Locations {
        return Err(CoreError::bad_request("请先进入具体位置后再搜索"));
    }
    if resolved.canonical.is_none() {
        return Err(CoreError::not_found("目录不存在或无法访问"));
    }
    Ok(resolved)
}

fn index_within(verified: &VerifiedIndex, requested: &ResolvedDir) -> Option<(String, PathBuf)> {
    let canonical = requested.canonical.clone()?;
    let within = relative_under(&canonical, &verified.canonical)?;
    Some((within, canonical))
}

fn index_outcome(
    search: &EngineSearch<'_>,
    verified: &VerifiedIndex,
    boundary: &Path,
    within: &str,
    response_path: String,
) -> BlockingOutcome {
    let fetch_limit = search.limit.saturating_mul(4).min(1200);
    let (relative_paths, catalog_truncated) = {
        let catalog = verified
            .active
            .catalog
            .read()
            .unwrap_or_else(|error| error.into_inner());
        catalog.search(search.query, within, search.kind, fetch_limit)
    };
    let mut items = Vec::with_capacity(search.limit.min(relative_paths.len()));
    let mut truncated = catalog_truncated;
    let total = relative_paths.len();
    for (index, relative) in relative_paths.into_iter().enumerate() {
        if let Some(entry) =
            materialize_index_candidate(search, &verified.canonical, boundary, &relative)
        {
            items.push(entry);
            if items.len() >= search.limit {
                if index + 1 < total {
                    truncated = true;
                }
                break;
            }
        }
    }
    items.sort_by(|left, right| listing::natural_cmp(&left.path, &right.path));
    let mut notices = Vec::new();
    if verified.active.dirty.load(Ordering::Acquire) {
        notices.push("索引存在未同步的变更，结果可能不是最新。".to_string());
    }
    if items.is_empty() && !verified.active.kinds.is_empty() {
        notices.push(format!(
            "当前索引仅收录{}。",
            kind_labels(&verified.active.kinds)
        ));
    }
    let notice = (!notices.is_empty()).then(|| notices.concat());
    BlockingOutcome::Response {
        engine: "index",
        path: response_path,
        items,
        truncated,
        notice,
    }
}

fn everything_outcome(
    search: &EngineSearch<'_>,
    boundary: &Path,
    response_path: String,
    unavailable_notice: &str,
) -> BlockingOutcome {
    if !everything_available() {
        return none_outcome(response_path, unavailable_notice);
    }
    if path_within_or_equal(boundary, search.data_dir) {
        return none_outcome(response_path, "不能搜索 Meridian 数据目录。");
    }
    let fetch_limit = search.limit.saturating_mul(4).min(300);
    match everything_search(boundary, search.query, fetch_limit) {
        Ok((paths, raw_truncated)) => {
            let mut items = Vec::with_capacity(search.limit.min(paths.len()));
            let mut truncated = raw_truncated;
            let total = paths.len();
            for (index, raw) in paths.into_iter().enumerate() {
                if let Some(entry) = materialize_everything_candidate(search, boundary, &raw) {
                    items.push(entry);
                    if items.len() >= search.limit {
                        if index + 1 < total {
                            truncated = true;
                        }
                        break;
                    }
                }
            }
            items.sort_by(|left, right| listing::natural_cmp(&left.path, &right.path));
            BlockingOutcome::Response {
                engine: "everything",
                path: response_path,
                items,
                truncated,
                notice: None,
            }
        }
        Err(error) => {
            tracing::warn!(%error, "Everything search failed");
            none_outcome(
                response_path,
                "Everything 搜索失败，请检查服务状态，或改用内置索引/目录搜索。",
            )
        }
    }
}

fn everything_available() -> bool {
    #[cfg(all(feature = "everything", windows))]
    {
        super::everything::available()
    }
    #[cfg(not(all(feature = "everything", windows)))]
    {
        false
    }
}

fn everything_search(
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<(Vec<PathBuf>, bool), String> {
    #[cfg(all(feature = "everything", windows))]
    {
        super::everything::search(root, query, limit)
    }
    #[cfg(not(all(feature = "everything", windows)))]
    {
        let _ = (root, query, limit);
        Err("Everything 适配未启用".to_string())
    }
}

fn none_outcome(path: String, notice: &str) -> BlockingOutcome {
    BlockingOutcome::Response {
        engine: "none",
        path,
        items: Vec::new(),
        truncated: false,
        notice: Some(notice.to_string()),
    }
}

fn materialize_index_candidate(
    search: &EngineSearch<'_>,
    index_root: &Path,
    boundary: &Path,
    relative: &str,
) -> Option<FileEntry> {
    let relative_path = safe_relative_path(relative)?;
    let raw = index_root.join(relative_path);
    let parent = raw.parent()?;
    let file_name = raw.file_name()?.to_str()?;
    if !safe_component(file_name) {
        return None;
    }
    let parent_canonical = std::fs::canonicalize(parent).ok()?;
    let live = parent_canonical.join(file_name);
    authorize_live_candidate(search, boundary, Some(index_root), &live, relative)
}

fn materialize_everything_candidate(
    search: &EngineSearch<'_>,
    boundary: &Path,
    raw: &Path,
) -> Option<FileEntry> {
    if !raw.is_absolute() {
        return None;
    }
    let file_name = raw.file_name()?.to_str()?;
    if !safe_component(file_name) {
        return None;
    }
    if !search.query_lower.is_empty()
        && !search.query_lower.contains('/')
        && !file_name.to_lowercase().contains(search.query_lower)
    {
        return None;
    }
    let parent = raw.parent()?;
    let parent_canonical = std::fs::canonicalize(parent).ok()?;
    let live = parent_canonical.join(file_name);
    let match_path = relative_under(&live, boundary)?;
    authorize_live_candidate(search, boundary, None, &live, &match_path)
}

fn authorize_live_candidate(
    search: &EngineSearch<'_>,
    boundary: &Path,
    index_root: Option<&Path>,
    live: &Path,
    match_path: &str,
) -> Option<FileEntry> {
    if !path_within_or_equal(live, boundary) {
        return None;
    }
    if let Some(index_root) = index_root {
        if !path_within_or_equal(live, index_root) {
            return None;
        }
    }
    if path_within_or_equal(live, search.data_dir)
        || has_skipped_relative(live, boundary)
        || hits_reserved_primary(live, search.ctx)
    {
        return None;
    }
    let link_meta = std::fs::symlink_metadata(live).ok()?;
    if link_meta.file_type().is_symlink() {
        let target = std::fs::metadata(live).ok()?;
        if target.is_dir() {
            return None;
        }
    }
    let canonical = std::fs::canonicalize(live).ok()?;
    if !path_within_or_equal(&canonical, boundary)
        || index_root.is_some_and(|root| !path_within_or_equal(&canonical, root))
        || path_within_or_equal(&canonical, search.data_dir)
        || has_skipped_relative(&canonical, boundary)
        || hits_reserved_primary(&canonical, search.ctx)
    {
        return None;
    }
    let logical_hint = candidate_logical(search.ctx, live)?;
    let resolved = access::resolve_any_path(search.ctx, &logical_hint).ok()?;
    if !same_path(&resolved.canonical, &canonical)
        || !path_within_or_equal(&resolved.canonical, boundary)
        || index_root.is_some_and(|root| !path_within_or_equal(&resolved.canonical, root))
        || path_within_or_equal(&resolved.canonical, search.data_dir)
        || has_skipped_relative(&resolved.canonical, boundary)
        || hits_reserved_primary(&resolved.canonical, search.ctx)
    {
        return None;
    }
    let metadata = std::fs::metadata(&resolved.canonical).ok()?;
    let is_dir = metadata.is_dir();
    if !is_dir && !metadata.is_file() {
        return None;
    }
    let logical = resolved.logical;
    let name = logical
        .rsplit('/')
        .next()
        .filter(|value| !value.is_empty())?
        .to_string();
    let size = if is_dir { 0 } else { metadata.len() };
    if !listing::search_kind_matches(search.kind, &name, is_dir, size)
        || !literal_matches_lower(search.query_lower, match_path, &name)
    {
        return None;
    }
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    let extension = if is_dir {
        None
    } else {
        Path::new(&name)
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_lowercase())
    };
    let kind = if is_dir {
        "folder".to_string()
    } else {
        file_kind_from_name(&name)
    };
    Some(FileEntry {
        name,
        path: logical,
        is_dir,
        size,
        modified_at,
        kind,
        extension,
        tags: Vec::new(),
        video: None,
    })
}

fn candidate_logical(ctx: &AccessContext, live: &Path) -> Option<String> {
    let in_managed = path_within_or_equal(live, &ctx.primary_root)
        || ctx
            .remote_roots
            .iter()
            .any(|root| path_within_or_equal(live, &root.path));
    if in_managed {
        return access::managed_path(ctx, live);
    }
    if ctx.scope == AccessScope::Local {
        return Some(live.to_string_lossy().into_owned());
    }
    None
}

fn safe_relative_path(relative: &str) -> Option<PathBuf> {
    if relative.is_empty()
        || relative.len() > 4096
        || relative.starts_with('/')
        || relative.contains('\\')
        || relative.contains('\0')
    {
        return None;
    }
    let mut path = PathBuf::new();
    for component in relative.split('/') {
        if !safe_component(component) {
            return None;
        }
        path.push(component);
    }
    Some(path)
}

fn safe_component(component: &str) -> bool {
    if component.is_empty() || component == "." || component == ".." {
        return false;
    }
    if component.len() > 1024 || component.chars().count() > 255 {
        return false;
    }
    if component.contains('/')
        || component.contains('\\')
        || component.contains(':')
        || component.contains('\0')
        || component.chars().any(char::is_control)
    {
        return false;
    }
    if cfg!(windows)
        && (component.ends_with('.')
            || component.ends_with(' ')
            || is_reserved_device_name(component))
    {
        return false;
    }
    true
}

fn is_reserved_device_name(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or(component)
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

fn has_skipped_relative(path: &Path, boundary: &Path) -> bool {
    let Some(relative) = relative_under(path, boundary) else {
        return true;
    };
    relative
        .split('/')
        .filter(|component| !component.is_empty())
        .any(|component| {
            listing::skip_entry_name(component) || access::private_transfer(Path::new(component))
        })
}

fn hits_reserved_primary(path: &Path, ctx: &AccessContext) -> bool {
    let Some(relative) = relative_under(path, &ctx.primary_root) else {
        return false;
    };
    relative
        .split('/')
        .find(|component| !component.is_empty())
        .is_some_and(access::reserved)
}

fn literal_matches_lower(query_lower: &str, relative_path: &str, name: &str) -> bool {
    if query_lower.is_empty() {
        return true;
    }
    if query_lower.contains('/') {
        relative_path.to_lowercase().contains(query_lower)
    } else {
        name.to_lowercase().contains(query_lower)
    }
}

fn kind_labels(kinds: &[String]) -> String {
    kinds
        .iter()
        .map(|kind| match kind.as_str() {
            "video" => "视频",
            "audio" => "音频",
            "image" => "图片",
            "document" => "文档",
            other => other,
        })
        .collect::<Vec<_>>()
        .join("、")
}

fn is_volume_root(path: &Path) -> bool {
    if path.as_os_str().is_empty() {
        return false;
    }
    let mut has_root = false;
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::CurDir => {}
            Component::RootDir => has_root = true,
            Component::ParentDir | Component::Normal(_) => return false,
        }
    }
    has_root
}

fn path_key(path: &Path) -> String {
    let mut text = crate::platform::settings::display_path(path).replace('\\', "/");
    if text.len() > 1 {
        while text.ends_with('/') && !text.ends_with(":/") {
            text.pop();
        }
    }
    #[cfg(windows)]
    {
        text = text.to_lowercase();
    }
    text
}

fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
}

fn path_within_or_equal(path: &Path, ancestor: &Path) -> bool {
    relative_under(path, ancestor).is_some()
}

fn relative_under(path: &Path, ancestor: &Path) -> Option<String> {
    let path = path_key(path);
    let ancestor = path_key(ancestor);
    if path == ancestor {
        return Some(String::new());
    }
    if ancestor == "/" {
        return path.strip_prefix('/').map(str::to_string);
    }
    if ancestor.ends_with(":/") {
        return path.strip_prefix(&ancestor).map(str::to_string);
    }
    let suffix = path.strip_prefix(&ancestor)?;
    suffix.strip_prefix('/').map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volume_root_detection_only_matches_filesystem_roots() {
        let root = if cfg!(windows) {
            Path::new(r"C:\")
        } else {
            Path::new("/")
        };
        assert!(is_volume_root(root));
        assert!(!is_volume_root(&root.join("Users")));
        assert!(!is_volume_root(Path::new("")));
    }

    #[test]
    fn relative_paths_are_component_checked() {
        assert!(safe_relative_path("Docs/notes.md").is_some());
        assert!(safe_relative_path("../secret").is_none());
        assert!(safe_relative_path("Docs/../secret").is_none());
        assert!(safe_relative_path("C:/Windows/win.ini").is_none());
        assert!(safe_relative_path("\\\\server\\share").is_none());
        assert!(safe_relative_path("Docs/a:b").is_none());
    }

    fn test_context(primary: &Path) -> AccessContext {
        AccessContext::new(
            AccessScope::Local,
            primary.to_path_buf(),
            "share".to_string(),
            Vec::new(),
        )
    }

    #[test]
    fn forged_data_dir_candidate_is_rejected_and_managed_paths_are_operational() {
        use crate::modules::files::find::catalog::{Catalog, ROOT};
        use std::sync::atomic::AtomicBool;
        use std::sync::{Arc, RwLock};

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("base");
        let share = base.join("share");
        let data = base.join("data");
        std::fs::create_dir_all(&share).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(share.join("public.txt"), b"public").unwrap();
        std::fs::write(data.join("secret.txt"), b"secret").unwrap();
        let base = std::fs::canonicalize(&base).unwrap();
        let share = std::fs::canonicalize(&share).unwrap();
        let data = std::fs::canonicalize(&data).unwrap();
        let ctx = test_context(&share);
        let mut catalog = Catalog::new();
        let data_id = catalog.push(ROOT, "data", true).unwrap();
        catalog.push(data_id, "secret.txt", false).unwrap();
        let share_id = catalog.push(ROOT, "share", true).unwrap();
        catalog.push(share_id, "public.txt", false).unwrap();
        let active = ActiveIndex {
            canonical: base.clone(),
            logical: crate::platform::settings::display_path(&base),
            kinds: Vec::new(),
            catalog: Arc::new(RwLock::new(catalog)),
            dirty: Arc::new(AtomicBool::new(false)),
        };
        let search_for = |query: &str| {
            execute_blocking(SearchRequest {
                ctx: ctx.clone(),
                data_dir: data.clone(),
                active_index: Some(active.clone()),
                path: String::new(),
                query: query.to_string(),
                kind: String::new(),
                limit: 10,
                engine: Engine::Index,
                global: true,
            })
            .unwrap()
        };

        let hidden = search_for("secret");
        let BlockingOutcome::Response { items, .. } = hidden else {
            panic!("expected index response");
        };
        assert!(items.is_empty());

        let public = search_for("public");
        let BlockingOutcome::Response { items, .. } = public else {
            panic!("expected index response");
        };
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].path, "public.txt");
    }

    #[test]
    fn stale_candidates_are_skipped_and_limit_is_refilled() {
        use crate::modules::files::find::catalog::{Catalog, ROOT};
        use std::sync::atomic::AtomicBool;
        use std::sync::{Arc, RwLock};

        let temp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        for index in 1..=3 {
            std::fs::write(base.join(format!("real{index}_hit.txt")), b"ok").unwrap();
        }
        let mut catalog = Catalog::new();
        for index in 1..=5 {
            catalog
                .push(ROOT, &format!("stale{index}_hit.txt"), false)
                .unwrap();
        }
        for index in 1..=3 {
            catalog
                .push(ROOT, &format!("real{index}_hit.txt"), false)
                .unwrap();
        }
        let active = ActiveIndex {
            canonical: base.clone(),
            logical: crate::platform::settings::display_path(&base),
            kinds: Vec::new(),
            catalog: Arc::new(RwLock::new(catalog)),
            dirty: Arc::new(AtomicBool::new(false)),
        };
        let ctx = test_context(&base);
        let outcome = execute_blocking(SearchRequest {
            ctx,
            data_dir: base.join("data"),
            active_index: Some(active),
            path: String::new(),
            query: "hit".to_string(),
            kind: String::new(),
            limit: 2,
            engine: Engine::Index,
            global: true,
        })
        .unwrap();
        let BlockingOutcome::Response {
            items, truncated, ..
        } = outcome
        else {
            panic!("expected index response");
        };
        assert_eq!(items.len(), 2);
        assert!(truncated);
    }
}
