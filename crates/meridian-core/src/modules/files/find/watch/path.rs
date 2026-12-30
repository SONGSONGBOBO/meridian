use crate::modules::files::{access, listing::skip_entry_name};
use std::path::{Component, Path};

const DATA_DIR_ERROR: &str = "监听目录不能包含 Meridian 数据目录，请选择不含数据目录的子目录";

pub(super) fn validate_root_hint(root: &Path, data_dir: &Path) -> Result<(), String> {
    if !root.is_absolute() || is_volume_root(root) {
        return Err("文件监听不能指向磁盘或文件系统根目录".into());
    }
    if contains_path(root, data_dir) {
        return Err(DATA_DIR_ERROR.into());
    }
    Ok(())
}

pub(super) fn validate_root(root: &Path, data_dir: &Path) -> Result<(), String> {
    validate_root_hint(root, data_dir)?;
    let metadata = std::fs::symlink_metadata(root)
        .map_err(|error| bounded_error("无法访问监听目录", error))?;
    if !metadata.is_dir() || is_reparse_point(&metadata) {
        return Err("监听目录必须是普通目录，不能是链接或重解析点".into());
    }
    let canonical =
        std::fs::canonicalize(root).map_err(|error| bounded_error("无法解析监听目录", error))?;
    if canonical != root {
        return Err("监听目录已变化，请重新建立索引".into());
    }
    let canonical_data = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    if contains_path(root, &canonical_data) {
        return Err(DATA_DIR_ERROR.into());
    }
    Ok(())
}

fn is_volume_root(path: &Path) -> bool {
    !path
        .components()
        .any(|component| matches!(component, Component::Normal(_)))
}

pub(super) fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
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

pub(super) fn contains_path(base: &Path, child: &Path) -> bool {
    if child.starts_with(base) {
        return true;
    }
    #[cfg(windows)]
    {
        let base: Vec<_> = base
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        if base.is_empty() {
            return false;
        }
        let child: Vec<_> = child
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        child.starts_with(&base)
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    Inside,
    Ignored,
    Outside,
    Unsafe,
    Root,
}

pub(super) fn classify_path(root: &Path, data_dir: &Path, path: &Path) -> Scope {
    if contains_path(data_dir, path) {
        return Scope::Ignored;
    }
    let Ok(relative) = path.strip_prefix(root) else {
        return Scope::Outside;
    };
    if relative.as_os_str().is_empty() {
        return Scope::Root;
    }
    let mut ignored = false;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Scope::Unsafe;
        };
        let name = name.to_string_lossy();
        if skip_entry_name(&name) || access::reserved(&name) {
            ignored = true;
        }
    }
    if ignored {
        Scope::Ignored
    } else {
        Scope::Inside
    }
}

pub(super) fn relative_key(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        parts.push(name.to_string_lossy().into_owned());
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

#[derive(Clone, Copy)]
pub(super) enum PathState {
    File,
    Missing,
    Directory,
    Unsafe,
}

pub(super) fn inspect_path(root: &Path, path: &Path) -> PathState {
    match std::fs::symlink_metadata(root) {
        Ok(metadata) if metadata.is_dir() && !is_reparse_point(&metadata) => {}
        Ok(_) => return PathState::Unsafe,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return PathState::Missing,
        Err(_) => return PathState::Unsafe,
    }
    let Ok(relative) = path.strip_prefix(root) else {
        return PathState::Unsafe;
    };
    let mut components = relative.components().peekable();
    let mut current = root.to_path_buf();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return PathState::Unsafe;
        };
        current.push(name);
        let leaf = components.peek().is_none();
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if is_reparse_point(&metadata) => return PathState::Unsafe,
            Ok(metadata) if metadata.is_file() => {
                return if leaf {
                    PathState::File
                } else {
                    PathState::Unsafe
                };
            }
            Ok(metadata) if metadata.is_dir() => {
                if leaf {
                    return PathState::Directory;
                }
            }
            Ok(_) => return PathState::Unsafe,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return PathState::Missing;
            }
            Err(_) => return PathState::Unsafe,
        }
    }
    PathState::Directory
}

pub(super) fn bounded_error(prefix: &str, error: impl std::fmt::Display) -> String {
    const ERROR_LIMIT: usize = 240;
    format!("{prefix}：{error}")
        .chars()
        .take(ERROR_LIMIT)
        .collect()
}
