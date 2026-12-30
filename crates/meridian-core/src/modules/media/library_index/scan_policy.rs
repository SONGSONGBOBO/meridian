use crate::modules::files::{access, listing::skip_entry_name};
use std::path::{Component, Path, PathBuf};

pub(super) fn is_filesystem_root(path: &Path) -> bool {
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

pub(super) fn normalize_logical_prefix(prefix: &str) -> String {
    prefix.trim_end_matches('/').to_string()
}

pub(super) fn relative_to_prefix<'a>(logical: &'a str, prefix: &str) -> Option<&'a str> {
    if prefix.is_empty() {
        if logical == access::LOCATIONS_PATH || logical.starts_with(access::REMOTE_ROOT_PREFIX) {
            return None;
        }
        return Some(logical);
    }
    if logical == prefix {
        return Some("");
    }
    logical.strip_prefix(prefix)?.strip_prefix('/')
}

pub(super) fn is_hidden_name(name: &str) -> bool {
    name.is_empty() || name.starts_with('.') || skip_entry_name(name)
}

pub(super) fn is_hidden_metadata(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
        if meta.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0 {
            return true;
        }
    }
    let _ = meta;
    false
}

pub(super) fn is_link_or_reparse(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

pub(super) fn relative_path_is_visible(relative: &str) -> bool {
    relative
        .split('/')
        .all(|part| !part.is_empty() && !is_hidden_name(part))
}

pub(super) fn dedupe_physical_roots(roots: Vec<(PathBuf, String)>) -> Vec<(PathBuf, String)> {
    let mut roots: Vec<_> = roots
        .into_iter()
        .map(|(path, prefix)| (path, normalize_logical_prefix(&prefix)))
        .collect();
    let mut unique = Vec::<ScanRoot>::new();
    for (path, logical_prefix) in roots.drain(..) {
        if unique
            .iter()
            .any(|existing| existing.canonical == path || existing.logical_prefix == logical_prefix)
        {
            continue;
        }
        unique.retain(|existing| !existing.canonical.starts_with(&path));
        if unique
            .iter()
            .any(|existing| path.starts_with(&existing.canonical))
        {
            continue;
        }
        unique.push(ScanRoot {
            canonical: path,
            logical_prefix,
        });
    }
    unique
        .into_iter()
        .map(|root| (root.canonical, root.logical_prefix))
        .collect()
}

#[derive(Clone, Debug)]
pub(super) struct ScanRoot {
    pub(super) canonical: PathBuf,
    pub(super) logical_prefix: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_matching_respects_component_boundaries() {
        assert_eq!(
            relative_to_prefix("Media/2026/a.mp4", "Media"),
            Some("2026/a.mp4")
        );
        assert_eq!(relative_to_prefix("Media2/a.mp4", "Media"), None);
        assert_eq!(relative_to_prefix("@root/x/a.mp4", ""), None);
        assert_eq!(
            relative_to_prefix("@root/x/a.mp4", "@root/x"),
            Some("a.mp4")
        );
        assert_eq!(relative_to_prefix("@locations", ""), None);
    }

    #[test]
    fn dedupe_keeps_outer_roots_and_removes_nested_descendants() {
        let roots = vec![
            (PathBuf::from("/tmp/share/media"), "Media".to_string()),
            (PathBuf::from("/tmp/share"), "".to_string()),
            (PathBuf::from("/tmp/other"), "Other".to_string()),
            (PathBuf::from("/tmp/other"), "Duplicate".to_string()),
        ];
        let deduped = dedupe_physical_roots(roots);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0].0, PathBuf::from("/tmp/share"));
        assert_eq!(deduped[1].0, PathBuf::from("/tmp/other"));
    }

    #[test]
    fn filesystem_root_detection_covers_platform_roots() {
        #[cfg(unix)]
        {
            assert!(is_filesystem_root(Path::new("/")));
            assert!(!is_filesystem_root(Path::new("/tmp")));
        }
        #[cfg(windows)]
        {
            assert!(is_filesystem_root(Path::new(r"C:\")));
            assert!(!is_filesystem_root(Path::new(r"C:\share")));
            assert!(!is_filesystem_root(Path::new(r"C:")));
        }
    }
}
