use super::storage::SnapshotMeta;
use crate::error::CoreError;
use crate::models::AccessScope;
use crate::modules::files::access::{self, SpaceKind};
use crate::modules::files::listing::skip_entry_name;
use crate::modules::files::paths::{file_kind_from_name, normalize_rel};
use crate::platform::settings::display_path;
use crate::service::AppService;
use std::fs::{self, ReadDir};
use std::path::{Path, PathBuf};

const MAX_PATH_BYTES: usize = 32 * 1024;

#[derive(Clone, Debug)]
pub(super) struct ResolvedIndexSource {
    pub(super) canonical: PathBuf,
    pub(super) logical: String,
    pub(super) kinds: Vec<String>,
    pub(super) is_volume: bool,
    pub(super) volume_confirmed: bool,
}

impl ResolvedIndexSource {
    pub(super) fn accepts_file(&self, name: &str) -> bool {
        accepts_file(&self.kinds, name)
    }
}

const FILTER_KINDS: &[&str] = &["video", "audio", "image", "document"];

pub(super) fn normalize_filter_kinds(raw: &[String]) -> Result<Vec<String>, CoreError> {
    let mut normalized = Vec::new();
    for item in raw {
        let kind = item.trim().to_ascii_lowercase();
        if !FILTER_KINDS.contains(&kind.as_str()) {
            return Err(CoreError::bad_request(format!(
                "不支持的目录索引文件类型：{item}（仅允许 video、audio、image、document）"
            )));
        }
        if !normalized.contains(&kind) {
            normalized.push(kind);
        }
    }
    Ok(normalized)
}

fn is_document_name(name: &str) -> bool {
    let Some(extension) = Path::new(name).extension().and_then(|value| value.to_str()) else {
        return false;
    };
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "pdf"
            | "txt"
            | "md"
            | "markdown"
            | "rtf"
            | "csv"
            | "doc"
            | "docx"
            | "ppt"
            | "pptx"
            | "xls"
            | "xlsx"
            | "odt"
            | "ods"
            | "odp"
            | "epub"
    )
}

pub(super) fn accepts_file(kinds: &[String], name: &str) -> bool {
    if kinds.is_empty() {
        return true;
    }
    if kinds.iter().any(|kind| kind.as_str() == "document") && is_document_name(name) {
        return true;
    }
    let file_kind = file_kind_from_name(name);
    kinds.contains(&file_kind)
}

pub(super) fn is_link_or_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

pub(super) fn is_hidden_or_system(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0 {
            return true;
        }
    }
    #[cfg(not(windows))]
    let _ = metadata;
    false
}

pub(super) fn is_internal_component(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(lower.as_str(), ".meridian-downloads" | ".meridian-uploads")
        || lower.starts_with(".meridian-upload-")
        || lower.starts_with(".meridian-tmp-")
}

fn is_internal_path(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(is_internal_component)
    })
}

fn path_key(path: &Path) -> String {
    let mut text = display_path(path).replace('\\', "/");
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

pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
}

pub(super) fn path_within_or_equal(path: &Path, ancestor: &Path) -> bool {
    let path = path_key(path);
    let ancestor = path_key(ancestor);
    if path == ancestor {
        return true;
    }
    if ancestor == "/" {
        return path.starts_with('/');
    }
    if ancestor.ends_with(":/") {
        return path.starts_with(&ancestor);
    }
    path.strip_prefix(&ancestor)
        .is_some_and(|suffix| suffix.starts_with('/'))
}

pub(super) fn is_volume_root(path: &Path) -> bool {
    if path.as_os_str().is_empty() {
        return false;
    }
    let mut has_root = false;
    for component in path.components() {
        match component {
            std::path::Component::Prefix(_) | std::path::Component::CurDir => {}
            std::path::Component::RootDir => has_root = true,
            std::path::Component::ParentDir | std::path::Component::Normal(_) => return false,
        }
    }
    has_root
}

fn normalize_logical(logical: &str) -> String {
    let mut text = logical.replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') && !text.ends_with(":/") {
        text.pop();
    }
    text
}

pub(super) fn canonical_data_dir(service: &AppService) -> PathBuf {
    fs::canonicalize(&service.inner.config.data_dir)
        .unwrap_or_else(|_| service.inner.config.data_dir.clone())
}

fn validate_root_metadata(
    canonical: &Path,
    data_dir: &Path,
    allow_hidden_system: bool,
) -> Result<(), CoreError> {
    let metadata = fs::symlink_metadata(canonical)
        .map_err(|_| CoreError::not_found("索引目录不存在或无法访问"))?;
    if is_link_or_reparse(&metadata) {
        return Err(CoreError::forbidden("索引目录不能是符号链接或重解析目录"));
    }
    if !metadata.is_dir() {
        return Err(CoreError::bad_request("索引路径必须是普通目录"));
    }
    if !allow_hidden_system && is_hidden_or_system(&metadata) {
        return Err(CoreError::forbidden("不能索引隐藏或系统目录"));
    }
    if is_internal_path(canonical) {
        return Err(CoreError::forbidden("不能索引 Meridian 内部传输目录"));
    }
    if path_within_or_equal(canonical, data_dir) {
        return Err(CoreError::forbidden("不能索引 Meridian 数据目录或其子目录"));
    }
    let current = fs::canonicalize(canonical)
        .map_err(|_| CoreError::not_found("索引目录不存在或无法访问"))?;
    if !same_path(&current, canonical) {
        return Err(CoreError::forbidden(
            "索引目录已发生变化或通过链接指向其他位置",
        ));
    }
    Ok(())
}

fn candidate_path_for_logical(service: &AppService, raw: &str) -> Option<PathBuf> {
    if raw.is_empty() {
        return Some(service.inner.root.clone());
    }
    if let Some(rest) = raw.strip_prefix(access::REMOTE_ROOT_PREFIX) {
        let (id, remainder) = rest.split_once('/').unwrap_or((rest, ""));
        let roots = service
            .inner
            .remote_roots
            .read()
            .unwrap_or_else(|error| error.into_inner());
        let root = roots.iter().find(|root| root.id == id)?;
        let mut path = root.path.clone();
        for component in remainder
            .replace('\\', "/")
            .split('/')
            .filter(|part| !part.is_empty() && *part != ".")
        {
            if component == ".." {
                return None;
            }
            path.push(component);
        }
        return Some(path);
    }
    if access::is_local_absolute(raw) || Path::new(raw).is_absolute() {
        return Some(PathBuf::from(raw));
    }
    let normalized = normalize_rel(raw).ok()?;
    Some(service.inner.root.join(normalized))
}

fn check_raw_final_link(service: &AppService, raw: &str) -> Result<(), CoreError> {
    let Some(candidate) = candidate_path_for_logical(service, raw) else {
        return Ok(());
    };
    match fs::symlink_metadata(&candidate) {
        Ok(metadata) if is_link_or_reparse(&metadata) => {
            Err(CoreError::forbidden("所选目录不能是符号链接或重解析目录"))
        }
        _ => Ok(()),
    }
}

pub(super) fn resolve_index_source(
    service: &AppService,
    raw: &str,
    confirm_volume: bool,
    watch: bool,
    kinds: Vec<String>,
) -> Result<ResolvedIndexSource, CoreError> {
    if raw.len() > MAX_PATH_BYTES {
        return Err(CoreError::bad_request("索引目录路径过长"));
    }
    if raw.contains('\0') {
        return Err(CoreError::bad_request("索引目录路径包含非法字符"));
    }
    check_raw_final_link(service, raw)?;
    let context = service.access_context(AccessScope::Local);
    let resolved = access::resolve_dir_path(&context, raw)?;
    if resolved.kind == SpaceKind::Locations {
        return Err(CoreError::bad_request("不能对位置列表建立文件索引"));
    }
    let canonical = resolved
        .canonical
        .ok_or_else(|| CoreError::not_found("索引目录不存在或无法访问"))?;
    let data_dir = canonical_data_dir(service);
    let is_volume = is_volume_root(&canonical);
    validate_root_metadata(&canonical, &data_dir, is_volume)?;
    if is_volume && !confirm_volume {
        return Err(CoreError::bad_request(
            "扫描磁盘或文件系统根目录需要显式确认 confirmVolume=true",
        ));
    }
    if is_volume && watch {
        return Err(CoreError::forbidden(
            "磁盘或文件系统根目录不能启用持久文件监听",
        ));
    }
    Ok(ResolvedIndexSource {
        canonical,
        logical: resolved.logical,
        kinds,
        is_volume,
        volume_confirmed: is_volume && confirm_volume,
    })
}

pub(super) fn validate_restored_snapshot(
    service: &AppService,
    meta: &SnapshotMeta,
) -> Result<ResolvedIndexSource, String> {
    if !meta.persistent {
        return Err("快照来源不是持久索引".to_string());
    }
    if meta.primary_root.is_empty()
        || !same_path(Path::new(&meta.primary_root), &service.inner.root)
    {
        return Err("快照不属于当前共享主根".to_string());
    }
    if meta.logical.len() > MAX_PATH_BYTES
        || meta.canonical.len() > MAX_PATH_BYTES
        || meta.logical.contains('\0')
        || meta.canonical.contains('\0')
    {
        return Err("快照来源路径无效".to_string());
    }
    check_raw_final_link(service, &meta.logical).map_err(|error| error.to_string())?;
    let context = service.access_context(AccessScope::Local);
    let resolved = access::resolve_dir_path(&context, &meta.logical)
        .map_err(|error| format!("源目录授权已撤销或不可用：{error}"))?;
    if resolved.kind == SpaceKind::Locations {
        return Err("快照来源不是可扫描目录".to_string());
    }
    let canonical = resolved
        .canonical
        .ok_or("源目录已不存在或无法访问".to_string())?;
    if !same_path(&canonical, Path::new(&meta.canonical)) {
        return Err("源目录物理位置已变化，旧快照已失效".to_string());
    }
    if normalize_logical(&resolved.logical) != normalize_logical(&meta.logical) {
        return Err("源目录逻辑范围已变化，旧快照已失效".to_string());
    }
    let data_dir = canonical_data_dir(service);
    let is_volume = is_volume_root(&canonical);
    validate_root_metadata(&canonical, &data_dir, is_volume).map_err(|error| error.to_string())?;
    if is_volume && meta.watch {
        return Err("整盘快照不能恢复文件监听".to_string());
    }
    if is_volume && !meta.volume_confirmed {
        return Err("整盘快照缺少磁盘范围确认".to_string());
    }
    let kinds = normalize_filter_kinds(&meta.kinds).map_err(|error| error.to_string())?;
    Ok(ResolvedIndexSource {
        canonical,
        logical: resolved.logical,
        kinds,
        is_volume,
        volume_confirmed: is_volume && meta.volume_confirmed,
    })
}

fn source_authorization_valid(
    service: &AppService,
    source: &ResolvedIndexSource,
) -> Result<(), String> {
    let Some(rest) = source.logical.strip_prefix(access::REMOTE_ROOT_PREFIX) else {
        return Ok(());
    };
    let (id, remainder) = rest.split_once('/').unwrap_or((rest, ""));
    let roots = service
        .inner
        .remote_roots
        .read()
        .unwrap_or_else(|error| error.into_inner());
    let Some(root) = roots.iter().find(|root| root.id == id) else {
        return Err("源目录授权已撤销".to_string());
    };
    let mut expected = root.path.clone();
    for component in remainder.split('/').filter(|part| !part.is_empty()) {
        if component == ".." || component.contains('\\') {
            return Err("源目录授权范围无效".to_string());
        }
        if component != "." {
            expected.push(component);
        }
    }
    if !same_path(&expected, &source.canonical) {
        return Err("源目录授权范围已变化".to_string());
    }
    Ok(())
}

pub(super) fn verify_source_stable(
    service: &AppService,
    source: &ResolvedIndexSource,
) -> Result<(), String> {
    source_authorization_valid(service, source)?;
    let data_dir = canonical_data_dir(service);
    validate_root_metadata(
        &source.canonical,
        &data_dir,
        source.is_volume && source.volume_confirmed,
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub(super) fn open_directory_safely(
    path: &Path,
    root: &Path,
    data_dir: &Path,
    is_root: bool,
    allow_hidden_system_root: bool,
) -> Result<ReadDir, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| format!("无法访问目录：{error}"))?;
    if is_link_or_reparse(&metadata) {
        return Err("目录已变为符号链接或重解析目录".to_string());
    }
    if !metadata.is_dir() {
        return Err("目标已不是目录".to_string());
    }
    if (!is_root || !allow_hidden_system_root) && is_hidden_or_system(&metadata) {
        return Err("目录具有隐藏或系统属性".to_string());
    }
    if is_root {
        if is_internal_path(path) {
            return Err("Meridian 内部传输目录".to_string());
        }
    } else {
        let name = path.file_name().and_then(|name| name.to_str());
        if name.is_some_and(|name| {
            name.starts_with('.') || skip_entry_name(name) || is_internal_component(name)
        }) {
            return Err("隐藏或保留目录".to_string());
        }
    }
    if path_within_or_equal(path, data_dir) {
        return Err("Meridian 数据目录".to_string());
    }
    if !path_within_or_equal(path, root) {
        return Err("目录超出索引根范围".to_string());
    }
    let current = fs::canonicalize(path).map_err(|error| format!("目录无法解析：{error}"))?;
    if !same_path(&current, path) {
        return Err("目录路径已发生变化".to_string());
    }
    let reader = fs::read_dir(path).map_err(|error| format!("无法读取目录：{error}"))?;
    let after =
        fs::symlink_metadata(path).map_err(|error| format!("目录读取期间不可访问：{error}"))?;
    if is_link_or_reparse(&after) || !after.is_dir() {
        return Err("目录读取期间发生变化".to_string());
    }
    let after_current =
        fs::canonicalize(path).map_err(|error| format!("目录读取期间无法解析：{error}"))?;
    if !same_path(&after_current, path) {
        return Err("目录读取期间路径发生变化".to_string());
    }
    Ok(reader)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_kinds_normalize_and_reject_unknown_values() {
        let normalized = normalize_filter_kinds(&[
            " Video ".to_string(),
            "document".to_string(),
            "video".to_string(),
        ])
        .unwrap();
        assert_eq!(normalized, vec!["video", "document"]);
        assert!(normalize_filter_kinds(&[]).unwrap().is_empty());
        assert!(normalize_filter_kinds(&["executable".to_string()]).is_err());
    }

    #[test]
    fn documented_extensions_and_media_share_one_filter_rule() {
        assert!(accepts_file(&[], "anything.bin"));
        assert!(accepts_file(&["video".to_string()], "Clip.MP4"));
        assert!(accepts_file(&["audio".to_string()], "song.FLAC"));
        assert!(accepts_file(&["image".to_string()], "photo.JPEG"));
        assert!(!accepts_file(&["video".to_string()], "song.mp3"));
        let document = vec!["document".to_string()];
        for name in [
            "a.pdf",
            "b.TXT",
            "c.md",
            "d.markdown",
            "e.rtf",
            "f.csv",
            "g.doc",
            "h.docx",
            "i.ppt",
            "j.pptx",
            "k.xls",
            "l.xlsx",
            "m.odt",
            "n.ods",
            "o.odp",
            "p.epub",
        ] {
            assert!(accepts_file(&document, name), "{name}");
        }
        assert!(!accepts_file(&document, "program.exe"));
        assert!(!accepts_file(&document, "video.mp4"));
    }
}
