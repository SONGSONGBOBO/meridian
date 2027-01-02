//! Access scopes and multi-root logical paths.
//!
//! - Legacy relative paths (no leading `/`, drive prefix or `@`) always resolve
//!   inside the primary shared root, preserving existing tags/links and tests.
//! - Local requests may additionally use absolute OS paths and `@locations` to
//!   browse every path on the machine.
//! - Remote requests may use relative primary-root paths, `@root/<id>/...` for
//!   configured extra shared roots, and `@locations` to list them; absolute OS
//!   paths are rejected.
//! - `@locations` is a virtual root listing the primary root, configured extra
//!   roots (and, for local requests, local drives/volumes and home directory).

use crate::error::CoreError;
use crate::models::{now_ms, AccessScope, Breadcrumb, SharedRootInfo, SharedRootInput};
use crate::modules::files::paths::{join_rel, normalize_rel, parent_rel};
use sqlx::Row;
use std::path::{Path, PathBuf};

pub const LOCATIONS_PATH: &str = "@locations";
pub const REMOTE_ROOT_PREFIX: &str = "@root/";

#[derive(Clone, Debug)]
pub struct RemoteRoot {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
}

#[derive(Clone, Debug)]
pub struct AccessContext {
    pub(crate) directories_only: bool,
    pub(crate) cache: std::sync::Arc<super::cache::BrowseCache>,
    pub scope: AccessScope,
    pub primary_root: PathBuf,
    pub primary_name: String,
    pub remote_roots: Vec<RemoteRoot>,
}

impl AccessContext {
    pub fn new(
        scope: AccessScope,
        primary_root: PathBuf,
        primary_name: String,
        remote_roots: Vec<RemoteRoot>,
    ) -> Self {
        Self {
            directories_only: false,
            scope,
            primary_root,
            primary_name,
            cache: Default::default(),
            remote_roots,
        }
    }

    pub fn primary_only(scope: AccessScope, primary_root: &Path) -> Self {
        let name = primary_display_name(primary_root);
        Self {
            directories_only: false,
            scope,
            primary_root: primary_root.to_path_buf(),
            primary_name: name,
            cache: Default::default(),
            remote_roots: Vec::new(),
        }
    }

    fn remote_root(&self, id: &str) -> Option<&RemoteRoot> {
        self.remote_roots.iter().find(|root| root.id == id)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SpaceKind {
    Primary,
    Remote,
    LocalAbsolute,
    Locations,
}

#[derive(Clone, Debug)]
pub struct ResolvedDir {
    pub logical: String,
    pub canonical: Option<PathBuf>,
    pub space_root: PathBuf,
    pub rel: String,
    pub logical_root: String,
    pub root_name: String,
    pub kind: SpaceKind,
    pub remote_id: Option<String>,
    pub breadcrumbs: Vec<Breadcrumb>,
    pub parent: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ResolvedFile {
    pub logical: String,
    pub canonical: PathBuf,
    pub space_root: PathBuf,
    pub kind: SpaceKind,
    pub remote_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct LocationEntry {
    pub name: String,
    pub path: String,
    pub modified_at: i64,
}

pub fn primary_display_name(root: &Path) -> String {
    let display = crate::platform::settings::display_path(root);
    let trimmed = display.trim_end_matches(['/', '\\']);
    let last = trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty());
    match last {
        Some(name) if !trimmed.is_empty() && !name.ends_with(':') => name.to_string(),
        _ => display,
    }
}

pub fn join_logical(base: &str, child: &str) -> String {
    if child.is_empty() {
        return base.to_string();
    }
    if base.is_empty() {
        return child.to_string();
    }
    if base == "/" {
        return format!("/{child}");
    }
    if base.ends_with('/') {
        format!("{base}{child}")
    } else {
        format!("{base}/{child}")
    }
}

pub fn parent_logical_path(logical: &str) -> Option<String> {
    parent_logical(logical)
}

/// Canonical managed roots (primary shared root + configured extra roots).
/// Mutating file operations are restricted to these roots even for local
/// callers; arbitrary local absolute paths remain read-only.
pub fn managed_roots(ctx: &AccessContext) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let primary =
        std::fs::canonicalize(&ctx.primary_root).unwrap_or_else(|_| ctx.primary_root.clone());
    if !ctx.directories_only {
        roots.push(primary);
    }
    for root in &ctx.remote_roots {
        let canonical = std::fs::canonicalize(&root.path).unwrap_or_else(|_| root.path.clone());
        if !roots.contains(&canonical) {
            roots.push(canonical);
        }
    }
    roots
}

pub(crate) fn private_transfer(path: &Path) -> bool {
    path.iter().any(|s| {
        s.eq_ignore_ascii_case(".meridian-downloads") || s.eq_ignore_ascii_case(".meridian-uploads")
    })
}
pub(crate) fn reserved(name: &str) -> bool {
    name.eq_ignore_ascii_case(".meridian-downloads")
        || name.eq_ignore_ascii_case(".meridian-uploads")
        || name.eq_ignore_ascii_case("@root")
        || name.eq_ignore_ascii_case(LOCATIONS_PATH)
}

fn virtual_collision(ctx: &AccessContext, canonical: &Path) -> bool {
    canonical
        .strip_prefix(&ctx.primary_root)
        .ok()
        .and_then(|rel| rel.iter().next())
        .is_some_and(|first| reserved(&first.to_string_lossy()))
}

pub fn is_writable_path(ctx: &AccessContext, canonical: &Path) -> bool {
    if virtual_collision(ctx, canonical) {
        return false;
    }
    managed_roots(ctx)
        .iter()
        .any(|root| canonical.starts_with(root))
}

/// Canonical storage key for the managed root, including absolute UI aliases.
pub(crate) fn managed_path(ctx: &AccessContext, path: &Path) -> Option<String> {
    if virtual_collision(ctx, path) {
        return None;
    }
    if !ctx.directories_only {
        if let Ok(rel) = path.strip_prefix(&ctx.primary_root) {
            return Some(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    ctx.remote_roots.iter().find_map(|root| {
        let rel = path.strip_prefix(&root.path).ok()?;
        let prefix = format!("{REMOTE_ROOT_PREFIX}{}", root.id);
        if rel.as_os_str().is_empty() {
            Some(prefix)
        } else {
            Some(join_logical(
                &prefix,
                &rel.to_string_lossy().replace('\\', "/"),
            ))
        }
    })
}

fn parent_logical(logical: &str) -> Option<String> {
    if logical.is_empty() {
        return None;
    }
    if logical == LOCATIONS_PATH {
        return None;
    }
    if let Some(rest) = logical.strip_prefix(REMOTE_ROOT_PREFIX) {
        let (id, remainder) = match rest.split_once('/') {
            Some((id, remainder)) => (id, remainder),
            None => (rest, ""),
        };
        if remainder.is_empty() {
            return Some(LOCATIONS_PATH.to_string());
        }
        let root_path = format!("{REMOTE_ROOT_PREFIX}{id}");
        let parent_rel = parent_rel(remainder).unwrap_or_default();
        return Some(if parent_rel.is_empty() {
            root_path
        } else {
            format!("{root_path}/{parent_rel}")
        });
    }
    if logical.starts_with('/') {
        let trimmed = logical.trim_end_matches('/');
        if trimmed.is_empty() || trimmed == "/" {
            return Some(LOCATIONS_PATH.to_string());
        }
        return match trimmed.rsplit_once('/') {
            Some(("", _)) => Some("/".to_string()),
            Some((parent, _)) => Some(parent.to_string()),
            None => Some("/".to_string()),
        };
    }
    if is_windows_drive_logical(logical) {
        let bytes = logical.as_bytes();
        if bytes.len() <= 3 {
            return Some(LOCATIONS_PATH.to_string());
        }
        let trimmed = logical.trim_end_matches('/');
        return Some(match trimmed.rsplit_once('/') {
            Some((parent, _)) if parent.len() == 2 && parent.ends_with(':') => {
                format!("{parent}/")
            }
            Some((parent, _)) => parent.to_string(),
            None => format!("{}/", &logical[..2]),
        });
    }
    parent_rel(logical)
}

fn breadcrumbs_for(logical_root: &str, root_name: &str, rel: &str) -> Vec<Breadcrumb> {
    let mut crumbs = vec![Breadcrumb {
        name: root_name.to_string(),
        path: logical_root.to_string(),
    }];
    let mut acc = logical_root.to_string();
    for part in rel.split('/').filter(|part| !part.is_empty()) {
        acc = join_logical(&acc, part);
        crumbs.push(Breadcrumb {
            name: part.to_string(),
            path: acc.clone(),
        });
    }
    crumbs
}

fn is_windows_drive_logical(logical: &str) -> bool {
    let bytes = logical.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/'
}

pub(crate) fn is_local_absolute(raw: &str) -> bool {
    #[cfg(windows)]
    {
        if raw.starts_with("\\\\") || raw.starts_with("//") {
            return true;
        }
        let bytes = raw.as_bytes();
        bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\')
    }
    #[cfg(not(windows))]
    {
        raw.starts_with('/')
    }
}

fn is_locations(raw: &str) -> bool {
    raw == LOCATIONS_PATH || raw == "@locations/"
}

fn canonicalize_target(raw: &str, missing_message: &str) -> Result<PathBuf, CoreError> {
    std::fs::canonicalize(raw).map_err(|_| CoreError::not_found(missing_message))
}

fn file_modified_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

struct LocalSpace {
    space_root: PathBuf,
    logical_root: String,
    root_name: String,
    rel: String,
}

fn local_space_for(canonical: &Path) -> Result<LocalSpace, CoreError> {
    let plain = crate::platform::settings::display_path(canonical);
    #[cfg(windows)]
    {
        let normalized = plain.replace('\\', "/");
        if let Some(rest) = normalized.strip_prefix("//") {
            let mut parts = rest.split('/');
            let server = parts.next().unwrap_or("");
            let share = parts.next().unwrap_or("");
            if server.is_empty() || share.is_empty() {
                return Err(CoreError::bad_request("不支持的 UNC 路径格式"));
            }
            let prefix_len = 2 + server.len() + 1 + share.len();
            let rel = normalized
                .get(prefix_len..)
                .unwrap_or("")
                .trim_start_matches('/')
                .to_string();
            return Ok(LocalSpace {
                space_root: canonical.to_path_buf(),
                logical_root: format!("//{server}/{share}/"),
                root_name: format!("\\\\{server}\\{share}"),
                rel,
            });
        }
        let bytes = normalized.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/'
        {
            let drive = (bytes[0] as char).to_ascii_uppercase();
            let rel = normalized
                .get(3..)
                .unwrap_or("")
                .trim_matches('/')
                .to_string();
            return Ok(LocalSpace {
                space_root: canonical.to_path_buf(),
                logical_root: format!("{drive}:/"),
                root_name: format!("{drive}:\\"),
                rel,
            });
        }
        Err(CoreError::bad_request("不支持的本地路径格式"))
    }
    #[cfg(not(windows))]
    {
        if !plain.starts_with('/') {
            return Err(CoreError::bad_request("不支持的本地路径格式"));
        }
        let rel = plain.trim_start_matches('/').to_string();
        Ok(LocalSpace {
            space_root: PathBuf::from("/"),
            logical_root: "/".to_string(),
            root_name: "/".to_string(),
            rel,
        })
    }
}

fn resolve_primary(
    ctx: &AccessContext,
    raw: &str,
    expect_dir: bool,
) -> Result<ResolvedDir, CoreError> {
    if ctx.directories_only {
        return Err(CoreError::forbidden("请从授权目录组进入文件夹"));
    }
    let normalized = normalize_rel(raw)?;
    if normalized.split('/').next().is_some_and(reserved) {
        return Err(CoreError::forbidden(
            "此名称保留给虚拟共享位置，本机请通过绝对路径读取",
        ));
    }
    let target = join_rel(&ctx.primary_root, &normalized);
    let missing = if expect_dir {
        "目录不存在或无法访问"
    } else {
        "文件不存在或无法访问"
    };
    let canonical = std::fs::canonicalize(&target).map_err(|_| CoreError::not_found(missing))?;
    if private_transfer(&canonical) {
        return Err(CoreError::forbidden("下载暂存目录不可访问"));
    }
    // Relative legacy paths stay confined to the primary shared root even for
    // local callers; local unrestricted access uses absolute paths instead.
    if !canonical.starts_with(&ctx.primary_root) {
        return Err(CoreError::forbidden("路径超出共享目录"));
    }
    let metadata = std::fs::metadata(&canonical)?;
    if expect_dir && !metadata.is_dir() {
        return Err(CoreError::bad_request("目标不是目录"));
    }
    if !expect_dir && !metadata.is_file() {
        return Err(CoreError::bad_request("目标不是普通文件"));
    }
    let parent = parent_rel(&normalized);
    Ok(ResolvedDir {
        logical: normalized.clone(),
        canonical: Some(canonical),
        space_root: ctx.primary_root.clone(),
        rel: normalized.clone(),
        logical_root: String::new(),
        root_name: ctx.primary_name.clone(),
        kind: SpaceKind::Primary,
        remote_id: None,
        breadcrumbs: breadcrumbs_for("", &ctx.primary_name, &normalized),
        parent,
    })
}

fn resolve_remote_root(
    ctx: &AccessContext,
    raw: &str,
    expect_dir: bool,
) -> Result<ResolvedDir, CoreError> {
    let rest = raw
        .strip_prefix(REMOTE_ROOT_PREFIX)
        .ok_or_else(|| CoreError::bad_request("无效的共享路径"))?;
    let (id, remainder) = match rest.split_once('/') {
        Some((id, remainder)) => (id, remainder),
        None => (rest, ""),
    };
    let root = ctx
        .remote_root(id)
        .ok_or_else(|| CoreError::not_found("共享路径不存在或已移除"))?;
    let rel = normalize_rel(remainder)?;
    let target = join_rel(&root.path, &rel);
    let missing = if expect_dir {
        "目录不存在或无法访问"
    } else {
        "文件不存在或无法访问"
    };
    let canonical = std::fs::canonicalize(&target).map_err(|_| CoreError::not_found(missing))?;
    if private_transfer(&canonical) {
        return Err(CoreError::forbidden("下载暂存目录不可访问"));
    }
    if !canonical.starts_with(&root.path) {
        return Err(CoreError::forbidden("路径超出共享目录"));
    }
    let metadata = std::fs::metadata(&canonical)?;
    if expect_dir && !metadata.is_dir() {
        return Err(CoreError::bad_request("目标不是目录"));
    }
    if !expect_dir && !metadata.is_file() {
        return Err(CoreError::bad_request("目标不是普通文件"));
    }
    let logical_root = format!("{REMOTE_ROOT_PREFIX}{id}");
    let logical = join_logical(&logical_root, &rel);
    let parent = if rel.is_empty() {
        Some(LOCATIONS_PATH.to_string())
    } else {
        parent_logical(&logical)
    };
    Ok(ResolvedDir {
        logical,
        canonical: Some(canonical),
        space_root: root.path.clone(),
        rel: rel.clone(),
        logical_root: logical_root.clone(),
        root_name: root.name.clone(),
        kind: SpaceKind::Remote,
        remote_id: Some(id.to_string()),
        breadcrumbs: breadcrumbs_for(&logical_root, &root.name, &rel),
        parent,
    })
}

fn resolve_local_absolute(
    ctx: &AccessContext,
    raw: &str,
    expect_dir: bool,
) -> Result<ResolvedDir, CoreError> {
    if ctx.scope != AccessScope::Local {
        return Err(CoreError::forbidden("远程访问仅允许访问已配置的共享路径"));
    }
    let missing = if expect_dir {
        "目录不存在或无法访问"
    } else {
        "文件不存在或无法访问"
    };
    let canonical = canonicalize_target(raw, missing)?;
    if private_transfer(&canonical) {
        return Err(CoreError::forbidden("下载暂存目录不可访问"));
    }
    let metadata = std::fs::metadata(&canonical)?;
    if expect_dir && !metadata.is_dir() {
        return Err(CoreError::bad_request("目标不是目录"));
    }
    if !expect_dir && !metadata.is_file() {
        return Err(CoreError::bad_request("目标不是普通文件"));
    }
    let space = local_space_for(&canonical)?;
    let logical = join_logical(&space.logical_root, &space.rel);
    let parent = if space.rel.is_empty() {
        Some(LOCATIONS_PATH.to_string())
    } else {
        parent_logical(&logical)
    };
    Ok(ResolvedDir {
        logical,
        canonical: Some(canonical),
        space_root: space.space_root,
        rel: space.rel.clone(),
        logical_root: space.logical_root.clone(),
        root_name: space.root_name.clone(),
        kind: SpaceKind::LocalAbsolute,
        remote_id: None,
        breadcrumbs: breadcrumbs_for(&space.logical_root, &space.root_name, &space.rel),
        parent,
    })
}

pub fn resolve_dir_path(ctx: &AccessContext, raw: &str) -> Result<ResolvedDir, CoreError> {
    if is_locations(raw) || (ctx.directories_only && raw.is_empty()) {
        return Ok(ResolvedDir {
            logical: LOCATIONS_PATH.to_string(),
            canonical: None,
            space_root: PathBuf::new(),
            rel: String::new(),
            logical_root: LOCATIONS_PATH.to_string(),
            root_name: "位置".to_string(),
            kind: SpaceKind::Locations,
            remote_id: None,
            breadcrumbs: Vec::new(),
            parent: None,
        });
    }
    if raw.starts_with(REMOTE_ROOT_PREFIX) {
        return resolve_remote_root(ctx, raw, true);
    }
    if is_local_absolute(raw) {
        return resolve_local_absolute(ctx, raw, true);
    }
    resolve_primary(ctx, raw, true)
}

pub fn resolve_file_path(ctx: &AccessContext, raw: &str) -> Result<ResolvedFile, CoreError> {
    if is_locations(raw) {
        return Err(CoreError::bad_request("目标不是普通文件"));
    }
    let as_dir = if raw.starts_with(REMOTE_ROOT_PREFIX) {
        resolve_remote_root(ctx, raw, false)?
    } else if is_local_absolute(raw) {
        resolve_local_absolute(ctx, raw, false)?
    } else {
        resolve_primary(ctx, raw, false)?
    };
    Ok(ResolvedFile {
        logical: as_dir.logical,
        canonical: as_dir
            .canonical
            .ok_or_else(|| CoreError::bad_request("目标不是普通文件"))?,
        space_root: as_dir.space_root,
        kind: as_dir.kind,
        remote_id: as_dir.remote_id,
    })
}

/// Resolve an existing file or directory (without requiring a particular
/// type). Used by rename/delete operations.
pub fn resolve_any_path(ctx: &AccessContext, raw: &str) -> Result<ResolvedFile, CoreError> {
    if is_locations(raw) {
        return Err(CoreError::bad_request("不能对该位置执行此操作"));
    }
    match resolve_file_path(ctx, raw) {
        Ok(file) => Ok(file),
        Err(file_error) => match resolve_dir_path(ctx, raw) {
            Ok(dir) => Ok(ResolvedFile {
                logical: dir.logical,
                canonical: dir
                    .canonical
                    .ok_or_else(|| CoreError::not_found("文件或文件夹不存在"))?,
                space_root: dir.space_root,
                kind: dir.kind,
                remote_id: dir.remote_id,
            }),
            Err(dir_error) => {
                if matches!(file_error, CoreError::Forbidden(_))
                    || matches!(dir_error, CoreError::Forbidden(_))
                {
                    Err(CoreError::forbidden("路径超出允许访问的共享目录"))
                } else if matches!(file_error, CoreError::NotFound(_))
                    || matches!(dir_error, CoreError::NotFound(_))
                {
                    Err(CoreError::not_found("文件或文件夹不存在或无法访问"))
                } else {
                    Err(file_error)
                }
            }
        },
    }
}

fn locations_entry(name: String, path: String, modified_at: i64) -> LocationEntry {
    LocationEntry {
        name,
        path,
        modified_at,
    }
}

#[cfg(windows)]
fn windows_logical_drives() -> Vec<char> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
    }
    // SAFETY: GetLogicalDrives has no arguments and simply returns a bitmask
    // of currently available drive letters.
    let mask = unsafe { GetLogicalDrives() };
    (0..26u32)
        .filter(|index| mask & (1 << index) != 0)
        .filter_map(|index| {
            let letter = (b'A' + index as u8) as char;
            let root = format!("{letter}:\\");
            Path::new(&root).is_dir().then_some(letter)
        })
        .collect()
}

pub fn location_entries(ctx: &AccessContext) -> Vec<LocationEntry> {
    let mut entries = Vec::new();
    if !ctx.directories_only {
        entries.push(locations_entry(
            format!("共享空间 · {}", ctx.primary_name),
            String::new(),
            file_modified_ms(&ctx.primary_root),
        ));
    }
    for root in &ctx.remote_roots {
        entries.push(locations_entry(
            root.name.clone(),
            format!("{REMOTE_ROOT_PREFIX}{}", root.id),
            file_modified_ms(&root.path),
        ));
    }
    if ctx.scope == AccessScope::Local {
        #[cfg(windows)]
        {
            for letter in windows_logical_drives() {
                entries.push(locations_entry(
                    format!("本地磁盘 ({letter}:)"),
                    format!("{letter}:/"),
                    file_modified_ms(Path::new(&format!("{letter}:\\"))),
                ));
            }
        }
        #[cfg(not(windows))]
        {
            entries.push(locations_entry(
                "根目录 (/)".to_string(),
                "/".to_string(),
                file_modified_ms(Path::new("/")),
            ));
        }
        if let Some(home) = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
        {
            if let Ok(canonical) = std::fs::canonicalize(&home) {
                let access = AccessContext::new(
                    AccessScope::Local,
                    ctx.primary_root.clone(),
                    ctx.primary_name.clone(),
                    Vec::new(),
                );
                if let Ok(resolved) =
                    resolve_local_absolute(&access, &canonical.to_string_lossy(), true)
                {
                    if resolved.canonical.as_deref() != Some(ctx.primary_root.as_path())
                        && !resolved.logical.is_empty()
                    {
                        let already = entries.iter().any(|entry| entry.path == resolved.logical);
                        if !already {
                            entries.push(locations_entry(
                                "个人目录".to_string(),
                                resolved.logical,
                                file_modified_ms(&canonical),
                            ));
                        }
                    }
                }
            }
        }
    }
    entries
}

/// Resolve directory entries (primary root + configured extra roots) for
/// remote callers; local callers also receive drives / filesystem root / home.
pub async fn load_remote_roots(
    pool: &sqlx::SqlitePool,
    data_dir: &Path,
    primary_root: &Path,
) -> Result<Vec<RemoteRoot>, CoreError> {
    // One-time migration from the old JSON blob in settings into remote_roots.
    let legacy: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'remote_roots'")
            .fetch_optional(pool)
            .await?;
    if let Some(raw) = legacy {
        match serde_json::from_str::<Vec<SharedRootInfo>>(&raw) {
            Ok(items) => {
                let now = now_ms();
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                for item in items {
                    let id = item.id.trim();
                    let path = item.path.trim();
                    if id.is_empty() || path.is_empty() {
                        continue;
                    }
                    sqlx::query(
                        "INSERT OR IGNORE INTO remote_roots(id, name, path, created_at, updated_at) \
                         VALUES(?, ?, ?, ?, ?)",
                    )
                    .bind(id)
                    .bind(item.name.trim())
                    .bind(path)
                    .bind(now)
                    .bind(now)
                    .execute(&mut *tx)
                    .await?;
                }
                sqlx::query("DELETE FROM settings WHERE key = 'remote_roots'")
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
            }
            Err(error) => {
                tracing::warn!(%error, "ignoring invalid legacy remote_roots setting");
            }
        }
    }
    let primary_canonical =
        std::fs::canonicalize(primary_root).unwrap_or_else(|_| primary_root.to_path_buf());
    let data_canonical = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let rows =
        sqlx::query("SELECT id, name, path FROM remote_roots ORDER BY created_at ASC, rowid ASC")
            .fetch_all(pool)
            .await?;
    let mut roots: Vec<RemoteRoot> = Vec::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        let name: String = row.try_get("name")?;
        let raw_path: String = row.try_get("path")?;
        if let Ok(path) = std::fs::canonicalize(&raw_path) {
            if path.is_dir()
                && !data_canonical.starts_with(&path)
                && !path.starts_with(&data_canonical)
                && path != primary_canonical
                && !roots.iter().any(|existing| existing.path == path)
            {
                let name = if name.trim().is_empty() {
                    primary_display_name(&path)
                } else {
                    name.trim().to_string()
                };
                roots.push(RemoteRoot { id, name, path });
            }
        }
    }
    if let Some(extra) = std::env::var_os("MERIDIAN_SHARED_PATHS") {
        for path in std::env::split_paths(&extra) {
            if let Ok(canonical) = std::fs::canonicalize(&path) {
                if canonical.is_dir()
                    && !data_canonical.starts_with(&canonical)
                    && !canonical.starts_with(&data_canonical)
                    && canonical != primary_canonical
                    && !roots.iter().any(|existing| existing.path == canonical)
                {
                    roots.push(RemoteRoot {
                        id: crate::platform::db::root_identity(&canonical),
                        name: primary_display_name(&canonical),
                        path: canonical,
                    });
                }
            }
        }
    }
    Ok(roots)
}

pub fn shared_root_infos(roots: &[RemoteRoot]) -> Vec<SharedRootInfo> {
    roots
        .iter()
        .map(|root| SharedRootInfo {
            id: root.id.clone(),
            name: root.name.clone(),
            path: crate::platform::settings::display_path(&root.path),
        })
        .collect()
}

/// Validate and canonicalize extra remote shared roots from a settings patch.
pub(crate) fn validate_remote_roots(
    inputs: &[SharedRootInput],
    data_dir: &Path,
    primary_root: &Path,
) -> Result<Vec<RemoteRoot>, CoreError> {
    if inputs.len() > 32 {
        return Err(CoreError::bad_request("最多配置 32 个远程可访问路径"));
    }
    let data_dir = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let primary_root =
        std::fs::canonicalize(primary_root).unwrap_or_else(|_| primary_root.to_path_buf());
    let mut roots: Vec<RemoteRoot> = Vec::new();
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for input in inputs {
        let raw = input.path.trim();
        if raw.is_empty() {
            return Err(CoreError::bad_request("共享路径不能为空"));
        }
        if raw.contains('\0') {
            return Err(CoreError::bad_request("共享路径包含非法字符"));
        }
        let path = Path::new(raw);
        if !path.is_absolute() {
            return Err(CoreError::bad_request("共享路径必须是绝对路径"));
        }
        let canonical = std::fs::canonicalize(path)
            .map_err(|_| CoreError::bad_request(format!("共享路径不存在或无法访问：{raw}")))?;
        if !canonical.is_dir() {
            return Err(CoreError::bad_request("共享路径必须是文件夹"));
        }
        if canonical == primary_root {
            return Err(CoreError::bad_request(
                "该路径已作为主共享目录，无需重复添加",
            ));
        }
        if canonical.starts_with(&data_dir) || data_dir.starts_with(&canonical) {
            return Err(CoreError::forbidden(
                "远程可访问路径不能包含 Meridian 数据目录或其子目录",
            ));
        }
        if roots.iter().any(|root| root.path == canonical) {
            return Err(CoreError::bad_request("共享路径重复"));
        }
        let mut id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| {
                !id.is_empty()
                    && id
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
            })
            .map(str::to_string)
            .unwrap_or_else(|| crate::platform::db::root_identity(&canonical));
        if !ids.insert(id.clone()) {
            id = uuid::Uuid::new_v4().simple().to_string();
            ids.insert(id.clone());
        }
        let name = input.name.as_deref().map(str::trim).unwrap_or("");
        let name = if name.is_empty() {
            primary_display_name(&canonical)
        } else {
            name.chars().take(48).collect::<String>()
        };
        roots.push(RemoteRoot {
            id,
            name,
            path: canonical,
        });
    }
    Ok(roots)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(scope: AccessScope, primary: &Path, extras: Vec<RemoteRoot>) -> AccessContext {
        AccessContext::new(
            scope,
            primary.to_path_buf(),
            primary_display_name(primary),
            extras,
        )
    }

    #[test]
    fn logical_path_helpers_handle_absolute_and_virtual_prefixes() {
        assert_eq!(join_logical("", "a"), "a");
        assert_eq!(join_logical("a", "b"), "a/b");
        assert_eq!(join_logical("/", "Users"), "/Users");
        assert_eq!(join_logical("/Users", "me"), "/Users/me");
        assert_eq!(join_logical("C:/", "Users"), "C:/Users");
        assert_eq!(parent_logical("/Users/me"), Some("/Users".to_string()));
        assert_eq!(parent_logical("/Users"), Some("/".to_string()));
        assert_eq!(parent_logical("C:/Users/me"), Some("C:/Users".to_string()));
        assert_eq!(parent_logical("C:/Users"), Some("C:/".to_string()));
        assert_eq!(
            parent_logical("@root/r1/sub/file"),
            Some("@root/r1/sub".to_string())
        );
        assert_eq!(
            parent_logical("@root/r1/file"),
            Some("@root/r1".to_string())
        );
    }

    #[test]
    fn local_and_remote_scopes_have_distinct_access_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let primary = temp.path().join("share");
        let extra = temp.path().join("extra");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&primary).unwrap();
        std::fs::create_dir_all(&extra).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(extra.join("inside.txt"), b"ok").unwrap();
        std::fs::write(outside.join("secret.txt"), b"no").unwrap();
        let primary = std::fs::canonicalize(&primary).unwrap();
        let extra_path = std::fs::canonicalize(&extra).unwrap();
        let roots = vec![RemoteRoot {
            id: "extra".to_string(),
            name: "Extra".to_string(),
            path: extra_path.clone(),
        }];

        let remote = context(AccessScope::Remote, &primary, roots.clone());
        let local = context(AccessScope::Local, &primary, roots);
        let outside_file = outside.join("secret.txt");
        let outside_raw = outside_file.to_string_lossy().to_string();
        let extra_raw = extra.join("inside.txt").to_string_lossy().to_string();

        assert!(resolve_file_path(&local, &outside_raw).is_ok());
        assert!(matches!(
            resolve_file_path(&remote, &outside_raw),
            Err(CoreError::Forbidden(_))
        ));
        assert!(resolve_file_path(&remote, "@root/extra/inside.txt").is_ok());
        assert!(matches!(
            resolve_file_path(&remote, "@root/extra/../outside/secret.txt"),
            Err(CoreError::Forbidden(_))
        ));
        assert!(resolve_dir_path(&remote, LOCATIONS_PATH)
            .unwrap()
            .canonical
            .is_none());
        assert!(resolve_dir_path(&remote, "@root/extra").is_ok());
        let remote_entries = location_entries(&remote);
        assert!(remote_entries
            .iter()
            .any(|entry| entry.path == "@root/extra"));
        assert!(!remote_entries
            .iter()
            .any(|entry| entry.path == "C:/" || entry.path == "/"));
        let local_entries = location_entries(&local);
        #[cfg(windows)]
        assert!(local_entries.iter().any(|entry| entry.path.ends_with(":/")));
        #[cfg(not(windows))]
        assert!(local_entries.iter().any(|entry| entry.path == "/"));
        let _ = extra_raw;
    }
}
