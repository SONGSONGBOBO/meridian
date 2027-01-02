//! Path normalization, shared-root confinement and download directory helpers.

use crate::error::CoreError;
use crate::models::now_ms;
use std::path::{Path, PathBuf};

/// Pass metadata from symlink_metadata so the link itself is inspected.
/// A Windows junction or another reparse point need not be a symlink.
pub(crate) fn is_link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

/// Normalize and validate a path relative to the shared root.
///
/// Backslashes are accepted for convenience. Absolute paths, drive prefixes,
/// NUL bytes and any `..` component are rejected outright (even if they would
/// stay inside the root), which keeps the rule easy to audit.
pub fn normalize_rel(input: &str) -> Result<String, CoreError> {
    // Do not trim the path: a leading/trailing space can be part of a real
    // file name on Windows and Unix. Callers that accept free-form directory
    // input may trim their own UI value before sending it.
    let raw = input.replace('\\', "/");
    if raw.len() > 4096 {
        return Err(CoreError::bad_request("路径过长"));
    }
    if raw.contains('\0') {
        return Err(CoreError::bad_request("路径包含非法字符"));
    }
    if raw.starts_with('/') {
        return Err(CoreError::forbidden("不允许使用绝对路径"));
    }
    let mut parts = Vec::new();
    for part in raw.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(CoreError::forbidden("路径不允许包含 .."));
        }
        if part.contains(':') {
            return Err(CoreError::forbidden("路径包含非法字符 :"));
        }
        if part.chars().count() > 255 {
            return Err(CoreError::bad_request("路径中的名称过长"));
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

/// Reject names that cannot be created reliably on Windows (reserved device
/// names, trailing dots/spaces, control characters and forbidden punctuation).
/// Applied to download directories on every platform so a shared workspace can
/// move between Windows, macOS and Linux without producing inaccessible paths.
pub fn validate_directory_component(part: &str) -> Result<(), CoreError> {
    if super::access::reserved(part) {
        return Err(CoreError::bad_request("名称保留给共享位置"));
    }
    if part.is_empty() {
        return Err(CoreError::bad_request("目录名不能为空"));
    }
    if part.ends_with('.') || part.ends_with(' ') {
        return Err(CoreError::bad_request("保存目录名不能以空格或点结尾"));
    }
    if part
        .chars()
        .any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(CoreError::bad_request("保存目录名包含系统不允许的字符"));
    }
    let stem = part
        .split('.')
        .next()
        .unwrap_or(part)
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    if reserved {
        return Err(CoreError::bad_request(format!(
            "保存目录名「{part}」是系统保留名称"
        )));
    }
    Ok(())
}

/// Validate a single file or folder name for create/rename/upload operations.
pub fn validate_entry_name(name: &str) -> Result<(), CoreError> {
    if name.is_empty() {
        return Err(CoreError::bad_request("名称不能为空"));
    }
    if name == "." || name == ".." {
        return Err(CoreError::bad_request("名称不能为 . 或 .."));
    }
    if name.contains('/') || name.contains('\\') {
        return Err(CoreError::bad_request("名称不能包含路径分隔符"));
    }
    if name.chars().count() > 255 {
        return Err(CoreError::bad_request("名称过长（最多 255 个字符）"));
    }
    if name.starts_with(".meridian-upload-") || name.starts_with(".meridian-tmp-") {
        return Err(CoreError::bad_request("文件名使用了内部暂存前缀"));
    }
    validate_directory_component(name)
}

pub fn parent_rel(rel: &str) -> Option<String> {
    if rel.is_empty() {
        return None;
    }
    match rel.rsplit_once('/') {
        Some((parent, _)) => Some(parent.to_string()),
        None => Some(String::new()),
    }
}

pub fn file_key(rel: &str) -> String {
    let forward = rel.replace('\\', "/");
    let is_abs = {
        #[cfg(windows)]
        {
            let bytes = forward.as_bytes();
            forward.starts_with("//")
                || (bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && bytes[2] == b'/')
        }
        #[cfg(not(windows))]
        {
            forward.starts_with('/')
        }
    };
    if is_abs {
        return format!("abs:{}", forward.trim_end_matches('/').to_lowercase());
    }
    normalize_rel(rel).unwrap_or_else(|_| forward.trim_matches('/').to_lowercase())
}

pub fn file_kind_from_name(name: &str) -> String {
    let lower = name.to_lowercase();
    let ext = Path::new(&lower)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let kind = match ext.as_str() {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "avif" | "heic" | "heif" | "ico"
        | "tif" | "tiff" => "image",
        "mp4" | "m4v" | "mov" | "mkv" | "webm" | "avi" | "flv" | "wmv" | "ts" | "m2ts" | "mpg"
        | "mpeg" | "3gp" | "ogv" => "video",
        "mp3" | "m4a" | "aac" | "flac" | "wav" | "ogg" | "opus" | "wma" | "aiff" | "aif" => "audio",
        "pdf" => "pdf",
        "txt" | "md" | "markdown" | "json" | "jsonc" | "yaml" | "yml" | "toml" | "xml" | "csv"
        | "tsv" | "log" | "ini" | "conf" | "cfg" | "rs" | "tsx" | "js" | "jsx" | "mjs" | "cjs"
        | "py" | "go" | "java" | "c" | "h" | "cpp" | "hpp" | "cs" | "sh" | "bash" | "zsh"
        | "ps1" | "bat" | "cmd" | "sql" | "html" | "htm" | "css" | "scss" | "sass" | "less"
        | "vue" | "svelte" | "env" | "gitignore" | "editorconfig" | "lock" => "text",
        "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "zst" | "iso" | "dmg" => "archive",
        _ => {
            if matches!(
                lower.as_str(),
                "readme"
                    | "license"
                    | "licence"
                    | "notice"
                    | "changelog"
                    | "makefile"
                    | "dockerfile"
            ) {
                "text"
            } else {
                "other"
            }
        }
    };
    kind.to_string()
}

pub fn is_media_kind(kind: &str) -> bool {
    matches!(kind, "video" | "audio")
}

pub fn is_previewable(kind: &str) -> bool {
    matches!(kind, "image" | "video" | "audio" | "pdf" | "text")
}

pub fn content_type_for(kind: &str, name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match kind {
        "image" => match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "avif" => "image/avif",
            "heic" => "image/heic",
            "heif" => "image/heif",
            "ico" => "image/x-icon",
            "tif" | "tiff" => "image/tiff",
            _ => "application/octet-stream",
        },
        "video" => match ext.as_str() {
            "mp4" | "m4v" => "video/mp4",
            "mov" => "video/quicktime",
            "mkv" => "video/x-matroska",
            "webm" => "video/webm",
            "avi" => "video/x-msvideo",
            "flv" => "video/x-flv",
            "ts" | "m2ts" => "video/mp2t",
            "mpg" | "mpeg" => "video/mpeg",
            "3gp" => "video/3gpp",
            "ogv" => "video/ogg",
            _ => "application/octet-stream",
        },
        "audio" => match ext.as_str() {
            "mp3" => "audio/mpeg",
            "m4a" | "aac" => "audio/mp4",
            "flac" => "audio/flac",
            "wav" => "audio/wav",
            "ogg" | "opus" => "audio/ogg",
            "wma" => "audio/x-ms-wma",
            "aiff" | "aif" => "audio/aiff",
            _ => "application/octet-stream",
        },
        "pdf" => "application/pdf",
        // Never serve arbitrary user files as HTML/JS. Text is always plain.
        "text" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Join a normalized relative path under `root`; an empty path means the root itself.
pub fn join_rel(root: &Path, norm: &str) -> PathBuf {
    if norm.is_empty() {
        root.to_path_buf()
    } else {
        root.join(norm)
    }
}

/// Resolve an existing file or directory inside the canonical root.
pub fn resolve_existing(root: &Path, rel: &str) -> Result<(String, PathBuf), CoreError> {
    let norm = normalize_rel(rel)?;
    let path = join_rel(root, &norm);
    let canonical = std::fs::canonicalize(&path).map_err(|_| {
        if norm.is_empty() {
            CoreError::not_found("共享目录不存在")
        } else {
            CoreError::not_found("文件或目录不存在")
        }
    })?;
    if super::access::private_transfer(&canonical) || !canonical.starts_with(root) {
        return Err(CoreError::forbidden("路径超出共享目录"));
    }
    Ok((norm, canonical))
}

/// Ensure a relative directory exists inside root and return the normalized
/// relative path. An empty relative path is the shared root itself and is valid.
pub fn ensure_directory(root: &Path, rel: &str) -> Result<String, CoreError> {
    let norm = normalize_rel(rel)?;
    if norm.is_empty() {
        return Ok(String::new());
    }
    let mut current = root.to_path_buf();
    for part in norm.split('/') {
        validate_directory_component(part)?;
        let next = current.join(part);
        match std::fs::symlink_metadata(&next) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let canonical = std::fs::canonicalize(&next)
                        .map_err(|_| CoreError::bad_request("保存目录包含无法解析的符号链接"))?;
                    if super::access::private_transfer(&canonical)
                        || !canonical.starts_with(root)
                        || !canonical.is_dir()
                    {
                        return Err(CoreError::forbidden("保存目录超出共享目录"));
                    }
                    current = canonical;
                } else if meta.is_dir() {
                    let canonical = std::fs::canonicalize(&next)?;
                    if super::access::private_transfer(&canonical) || !canonical.starts_with(root) {
                        return Err(CoreError::forbidden("保存目录超出共享目录"));
                    }
                    current = canonical;
                } else {
                    return Err(CoreError::bad_request(
                        "保存路径中存在同名文件，无法创建目录",
                    ));
                }
            }
            Err(_) => {
                match std::fs::create_dir(&next) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => {
                        return Err(CoreError::bad_request(format!(
                            "无法创建保存目录「{part}」: {e}"
                        )))
                    }
                }
                let canonical = std::fs::canonicalize(&next)
                    .map_err(|e| CoreError::bad_request(format!("无法访问保存目录: {e}")))?;
                if super::access::private_transfer(&canonical)
                    || !canonical.starts_with(root)
                    || !canonical.is_dir()
                {
                    return Err(CoreError::forbidden("保存目录超出共享目录"));
                }
                current = canonical;
            }
        }
    }
    Ok(norm)
}

/// Check whether a relative directory currently exists inside root. Never creates anything.
pub fn existing_directory(root: &Path, rel: &str) -> Result<Option<(String, PathBuf)>, CoreError> {
    let norm = normalize_rel(rel)?;
    if norm.is_empty() {
        return Ok(Some((String::new(), root.to_path_buf())));
    }
    let candidate = root.join(&norm);
    match std::fs::canonicalize(&candidate) {
        Ok(path) => {
            if !path.starts_with(root) {
                return Err(CoreError::forbidden("路径超出共享目录"));
            }
            if !path.is_dir() {
                return Ok(None);
            }
            Ok(Some((norm, path)))
        }
        Err(_) => Ok(None),
    }
}

/// File key and normalized relative path for a newly finalized download.
pub fn rel_from_final_path(root: &Path, final_path: &Path) -> Option<String> {
    let canonical_root = std::fs::canonicalize(root).ok()?;
    let canonical = std::fs::canonicalize(final_path).ok()?;
    rel_from_canonical(&canonical_root, &canonical)
}

fn rel_from_canonical(root: &Path, canonical: &Path) -> Option<String> {
    if super::access::private_transfer(canonical)
        || !canonical.starts_with(root)
        || !canonical.is_file()
    {
        return None;
    }
    let rel = canonical.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        parts.push(comp.as_os_str().to_string_lossy().to_string());
    }
    Some(parts.join("/"))
}

pub fn now_ms_for_files() -> i64 {
    now_ms()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_check_allows_ordinary_entries_and_rejects_unix_links() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("file");
        std::fs::write(&file, b"example").unwrap();
        for path in [root.path(), file.as_path()] {
            assert!(!is_link_or_reparse(
                &std::fs::symlink_metadata(path).unwrap()
            ));
        }
        #[cfg(unix)]
        {
            let link = root.path().join("link");
            std::os::unix::fs::symlink(&file, &link).unwrap();
            assert!(is_link_or_reparse(
                &std::fs::symlink_metadata(&link).unwrap()
            ));
            std::fs::remove_file(&file).unwrap();
            assert!(is_link_or_reparse(
                &std::fs::symlink_metadata(&link).unwrap()
            ));
        }
    }

    #[test]
    fn relative_paths_block_traversal_and_absolute_paths() {
        assert_eq!(normalize_rel(" a\\b//c ").unwrap(), " a/b/c ");
        assert_eq!(normalize_rel("").unwrap(), "");
        assert_eq!(normalize_rel("./a/./b").unwrap(), "a/b");
        assert!(normalize_rel("///").is_err());
        for bad in [
            "..",
            "../x",
            "a/../../x",
            "/etc/passwd",
            "C:\\Windows",
            "a/b:c",
            "a\0b",
        ] {
            assert!(normalize_rel(bad).is_err(), "expected rejection: {bad}");
        }
    }

    #[test]
    fn file_kind_and_content_type_are_safe() {
        assert_eq!(file_kind_from_name("clip.MP4"), "video");
        assert_eq!(file_kind_from_name("photo.jpg"), "image");
        assert_eq!(file_kind_from_name("README"), "text");
        assert_eq!(file_kind_from_name("index.html"), "text");
        assert_eq!(
            content_type_for("text", "index.html"),
            "text/plain; charset=utf-8"
        );
        assert_eq!(file_kind_from_name("logo.svg"), "other");
        assert_eq!(file_kind_from_name("setup.exe"), "other");
    }

    #[test]
    fn directory_components_reject_reserved_and_illegal_names() {
        for good in ["Downloads", "a b", "电影", "dot.name", "COM10"] {
            assert!(validate_directory_component(good).is_ok(), "{good}");
        }
        for bad in [
            "CON", "nul", "COM1", "lpt9.txt", "name.", "name ", "a:b", "a?b", "a\0b",
        ] {
            assert!(
                validate_directory_component(bad).is_err(),
                "expected rejection: {bad}"
            );
        }
    }

    #[test]
    fn ensure_directory_accepts_root_and_deep_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        assert_eq!(ensure_directory(&root, "").unwrap(), "");
        assert!(ensure_directory(&root, "/").is_err());
        let deep = (0..12)
            .map(|i| format!("d{i}"))
            .collect::<Vec<_>>()
            .join("/");
        assert_eq!(ensure_directory(&root, &deep).unwrap(), deep);
        assert!(root.join(&deep).is_dir());
        assert_eq!(existing_directory(&root, "").unwrap().unwrap().0, "");
        assert!(existing_directory(&root, &deep).unwrap().is_some());
    }

    #[test]
    fn rel_from_final_path_uses_forward_slashes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let nested = root.join("a").join("b");
        std::fs::create_dir_all(&nested).unwrap();
        let file = nested.join("c.txt");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(
            rel_from_final_path(&root, &file).as_deref(),
            Some("a/b/c.txt")
        );
        let outside_dir = tempfile::tempdir().unwrap();
        let outside = outside_dir.path().join("out.txt");
        std::fs::write(&outside, b"x").unwrap();
        assert!(rel_from_final_path(&root, &outside).is_none());
    }

    #[test]
    fn apple_photo_kinds_preserve_the_correct_mime_type() {
        for (name, mime) in [
            ("IMG.HEIC", "image/heic"),
            ("IMG.heif", "image/heif"),
            ("IMG.MOV", "video/quicktime"),
        ] {
            let kind = file_kind_from_name(name);
            assert!(is_previewable(&kind));
            assert_eq!(content_type_for(&kind, name), mime);
        }
    }
}
