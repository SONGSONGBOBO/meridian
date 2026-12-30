use crate::modules::files::access::{self, RemoteRoot};
use crate::{models::MediaSourceConfig, AppService, CoreError};
use std::path::{Path, PathBuf};

const MAX_SOURCE_PATHS: usize = 32;
const MAX_LOGICAL_PATH_BYTES: usize = 4096;
const MAX_REMOTE_ID_LEN: usize = 128;

pub(super) enum SourceBase {
    Primary,
    Remote(String),
}

pub(super) struct ParsedSourcePath {
    pub(super) base: SourceBase,
    pub(super) relative: String,
    pub(super) logical: String,
}

pub(super) struct ResolvedSource {
    pub(super) canonical: PathBuf,
    pub(super) logical_prefix: String,
}

fn normalize_categories(categories: &[String]) -> Result<Vec<String>, CoreError> {
    let mut normalized = Vec::new();
    for raw in categories {
        let category = raw.trim().to_ascii_lowercase();
        if !matches!(category.as_str(), "video" | "audio" | "image") {
            return Err(CoreError::bad_request(format!(
                "不支持的媒体类别：{raw}（仅允许 video、audio、image）"
            )));
        }
        if !normalized.iter().any(|item| item == &category) {
            normalized.push(category);
        }
    }
    Ok(normalized)
}

fn normalize_relative_parts(raw: &str) -> Result<String, CoreError> {
    if raw.len() > MAX_LOGICAL_PATH_BYTES {
        return Err(CoreError::bad_request("媒体来源路径过长"));
    }
    if raw.contains('\0') {
        return Err(CoreError::bad_request("媒体来源路径包含非法字符"));
    }
    let forward = raw.replace('\\', "/");
    if forward.starts_with('/') {
        return Err(CoreError::forbidden("媒体来源不允许使用绝对路径"));
    }
    let mut parts = Vec::new();
    for part in forward.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(CoreError::forbidden("媒体来源路径不允许包含 .."));
        }
        if part.contains(':') {
            return Err(CoreError::forbidden("媒体来源路径包含非法字符 :"));
        }
        if part.chars().count() > 255 {
            return Err(CoreError::bad_request("媒体来源路径中的名称过长"));
        }
        if access::reserved(part) {
            return Err(CoreError::forbidden(
                "媒体来源不能指向虚拟目录、私有目录或保留名称",
            ));
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

pub(super) fn parse_source_path(raw: &str) -> Result<ParsedSourcePath, CoreError> {
    if raw.is_empty() {
        return Ok(ParsedSourcePath {
            base: SourceBase::Primary,
            relative: String::new(),
            logical: String::new(),
        });
    }
    if raw.len() > MAX_LOGICAL_PATH_BYTES {
        return Err(CoreError::bad_request("媒体来源路径过长"));
    }
    if raw.contains('\0') {
        return Err(CoreError::bad_request("媒体来源路径包含非法字符"));
    }
    let forward = raw.replace('\\', "/");
    if Path::new(raw).is_absolute()
        || forward.starts_with('/')
        || forward.as_bytes().get(1).is_some_and(|byte| *byte == b':')
    {
        return Err(CoreError::forbidden("媒体来源必须是共享范围内的逻辑路径"));
    }
    if forward == "@root" {
        return Err(CoreError::forbidden("媒体来源不能使用虚拟目录"));
    }
    if let Some(rest) = forward.strip_prefix("@root/") {
        let (id, remainder) = rest.split_once('/').unwrap_or((rest, ""));
        if id.is_empty()
            || id == "."
            || id == ".."
            || id.len() > MAX_REMOTE_ID_LEN
            || id.chars().any(|ch| ch.is_control() || ch == ':')
            || access::reserved(id)
        {
            return Err(CoreError::bad_request("无效的共享目录标识"));
        }
        let relative = normalize_relative_parts(remainder)?;
        let logical = if relative.is_empty() {
            format!("@root/{id}")
        } else {
            format!("@root/{id}/{relative}")
        };
        return Ok(ParsedSourcePath {
            base: SourceBase::Remote(id.to_string()),
            relative,
            logical,
        });
    }
    let relative = normalize_relative_parts(&forward)?;
    Ok(ParsedSourcePath {
        logical: relative.clone(),
        base: SourceBase::Primary,
        relative,
    })
}

pub(super) fn normalize_config_shape(
    config: MediaSourceConfig,
) -> Result<MediaSourceConfig, CoreError> {
    if config.paths.len() > MAX_SOURCE_PATHS {
        return Err(CoreError::bad_request(format!(
            "媒体来源最多配置 {MAX_SOURCE_PATHS} 个目录"
        )));
    }
    let mode = config.mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "manual" | "watch") {
        return Err(CoreError::bad_request("媒体来源模式仅允许 manual 或 watch"));
    }
    let mut paths = Vec::with_capacity(config.paths.len());
    for raw in &config.paths {
        paths.push(parse_source_path(raw)?.logical);
    }
    let categories = normalize_categories(&config.categories)?;
    Ok(MediaSourceConfig {
        paths,
        mode,
        media_only: config.media_only,
        recursive: config.recursive,
        categories,
    })
}

fn is_link_like(metadata: &std::fs::Metadata) -> bool {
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

fn is_whole_disk_root(path: &Path) -> bool {
    path.parent().is_none()
}

fn component_prefix_overlap(left: &str, right: &str) -> bool {
    left == right
        || left
            .strip_prefix(right)
            .is_some_and(|suffix| suffix.starts_with('/'))
        || right
            .strip_prefix(left)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn logical_prefixes_overlap(left: &str, right: &str) -> bool {
    let left_remote = left.starts_with("@root/");
    let right_remote = right.starts_with("@root/");
    if left_remote != right_remote {
        return false;
    }
    if left_remote {
        return component_prefix_overlap(left, right);
    }
    if left.is_empty() || right.is_empty() {
        return true;
    }
    component_prefix_overlap(left, right)
}

fn resolve_directory(base: &Path, relative: &str, label: &str) -> Result<PathBuf, CoreError> {
    let base_meta = std::fs::symlink_metadata(base)
        .map_err(|_| CoreError::bad_request(format!("媒体来源目录不存在或无法访问：{label}")))?;
    if is_link_like(&base_meta) {
        return Err(CoreError::forbidden(format!(
            "媒体来源不能使用符号链接或别名目录：{label}"
        )));
    }
    if !base_meta.is_dir() {
        return Err(CoreError::bad_request(format!(
            "媒体来源必须是目录：{label}"
        )));
    }
    let canonical_base =
        std::fs::canonicalize(base).map_err(|_| CoreError::bad_request("共享目录无法访问"))?;
    let mut candidate = base.to_path_buf();
    for component in relative.split('/').filter(|part| !part.is_empty()) {
        candidate.push(component);
        let metadata = std::fs::symlink_metadata(&candidate).map_err(|_| {
            CoreError::bad_request(format!("媒体来源目录不存在或无法访问：{label}"))
        })?;
        if is_link_like(&metadata) {
            return Err(CoreError::forbidden(format!(
                "媒体来源不能使用符号链接或别名目录：{label}"
            )));
        }
        if !metadata.is_dir() {
            return Err(CoreError::bad_request(format!(
                "媒体来源必须是目录：{label}"
            )));
        }
    }
    let canonical = std::fs::canonicalize(&candidate)
        .map_err(|_| CoreError::bad_request(format!("媒体来源目录无法访问：{label}")))?;
    if !canonical.starts_with(&canonical_base) {
        return Err(CoreError::forbidden(format!(
            "媒体来源通过别名越出共享目录：{label}"
        )));
    }
    Ok(canonical)
}

pub(super) fn resolve_media_sources(
    service: &AppService,
    config: &MediaSourceConfig,
) -> Result<(MediaSourceConfig, Vec<ResolvedSource>), CoreError> {
    // Snapshot shared roots without holding a Rust lock during filesystem I/O.
    let remote_roots = service
        .inner
        .remote_roots
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let normalized = normalize_config_shape(config.clone())?;
    if normalized.paths.is_empty() {
        return Ok((normalized, Vec::new()));
    }
    let primary_root =
        std::fs::canonicalize(&service.inner.root).unwrap_or_else(|_| service.inner.root.clone());
    let data_dir = std::fs::canonicalize(&service.inner.config.data_dir)
        .unwrap_or_else(|_| service.inner.config.data_dir.clone());
    let mut resolved = Vec::with_capacity(normalized.paths.len());
    for raw in &normalized.paths {
        let parsed = parse_source_path(raw)?;
        let base = match &parsed.base {
            SourceBase::Primary => primary_root.clone(),
            SourceBase::Remote(id) => remote_roots
                .iter()
                .find(|root| root.id == *id)
                .map(|root: &RemoteRoot| root.path.clone())
                .ok_or_else(|| CoreError::bad_request("媒体来源引用的共享目录不存在或已撤权"))?,
        };
        let canonical = resolve_directory(&base, &parsed.relative, &parsed.logical)?;
        if is_whole_disk_root(&canonical) {
            return Err(CoreError::forbidden("媒体来源不能是磁盘或文件系统根目录"));
        }
        if canonical.starts_with(&data_dir) || data_dir.starts_with(&canonical) {
            return Err(CoreError::forbidden(
                "媒体来源不能包含 Meridian 数据目录或其子目录",
            ));
        }
        if resolved.iter().any(|item: &ResolvedSource| {
            item.canonical.starts_with(&canonical)
                || canonical.starts_with(&item.canonical)
                || logical_prefixes_overlap(&item.logical_prefix, &parsed.logical)
        }) {
            return Err(CoreError::bad_request("媒体来源目录不能重复或相互包含"));
        }
        resolved.push(ResolvedSource {
            canonical,
            logical_prefix: parsed.logical,
        });
    }
    Ok((normalized, resolved))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{models::SettingsPatch, models::SharedRootInput};

    #[test]
    fn config_defaults_and_categories_are_normalized_strictly() {
        let config: MediaSourceConfig = serde_json::from_str("{}").unwrap();
        assert!(config.paths.is_empty());
        assert_eq!(config.mode, "manual");
        assert!(config.media_only);
        assert!(config.recursive);
        assert!(config.categories.is_empty());
        assert!(config.allows_category("video"));
        assert!(config.allows_category("audio"));
        assert!(config.allows_category("image"));
        assert!(!config.allows_category("other"));

        let normalized = normalize_config_shape(MediaSourceConfig {
            paths: vec!["folder/".into()],
            mode: " WATCH ".into(),
            media_only: false,
            recursive: true,
            categories: vec![" Video ".into(), "audio".into(), "VIDEO".into()],
        })
        .unwrap();
        assert_eq!(normalized.paths, vec!["folder"]);
        assert_eq!(normalized.mode, "watch");
        assert_eq!(normalized.categories, vec!["video", "audio"]);
        assert!(normalized.allows_category("video"));
        assert!(!normalized.allows_category("image"));
        assert!(matches!(
            normalize_config_shape(MediaSourceConfig {
                categories: vec!["document".into()],
                ..Default::default()
            }),
            Err(CoreError::BadRequest(_))
        ));
    }

    #[test]
    fn source_paths_reject_absolute_traversal_virtual_and_private_paths() {
        for raw in [
            "../outside",
            "folder/../../outside",
            "folder/../sibling",
            "/absolute",
            r"C:\absolute",
            r"\\server\share",
            "@locations",
            "@root",
            "@root/",
            "@root/../outside",
            "@root/id/../outside",
            ".meridian-downloads",
            "folder/.meridian-uploads",
            "folder/.meridian-downloads/deep",
            "folder/@root",
            "folder/@locations",
            "@root/id/.meridian-uploads",
            "@root/id/deep/@root",
        ] {
            assert!(parse_source_path(raw).is_err(), "{raw}");
        }
        assert_eq!(parse_source_path("").unwrap().logical, "");
        assert_eq!(
            parse_source_path(r"folder\child/").unwrap().logical,
            "folder/child"
        );
        assert_eq!(
            parse_source_path("@root/extra/child/").unwrap().logical,
            "@root/extra/child"
        );
        assert_eq!(
            parse_source_path("@root/extra").unwrap().logical,
            "@root/extra"
        );
    }

    #[test]
    fn logical_overlap_keeps_primary_and_remote_namespaces_separate() {
        assert!(!logical_prefixes_overlap("", "@root/extra"));
        assert!(!logical_prefixes_overlap("videos", "@root/extra/videos"));
        assert!(!logical_prefixes_overlap("@root/a", "@root/b"));
        assert!(logical_prefixes_overlap("", "videos"));
        assert!(logical_prefixes_overlap("videos", "videos/2026"));
        assert!(logical_prefixes_overlap("@root/a", "@root/a/videos"));
    }

    #[tokio::test]
    async fn resolve_sources_validates_directories_links_overlap_and_revocation() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = crate::CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        let root = service.root().to_path_buf();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::create_dir_all(root.join("c")).unwrap();
        std::fs::write(root.join("file.txt"), b"not a directory").unwrap();

        let valid = MediaSourceConfig {
            paths: vec!["a".into(), "c".into()],
            ..Default::default()
        };
        let (_, resolved) = resolve_media_sources(&service, &valid).unwrap();
        assert_eq!(resolved.len(), 2);
        assert_eq!(resolved[0].logical_prefix, "a");
        assert_eq!(resolved[1].logical_prefix, "c");

        for paths in [
            vec!["a".to_string(), "a/b".to_string()],
            vec!["".to_string(), "a".to_string()],
            vec!["file.txt".to_string()],
            vec!["missing".to_string()],
            vec!["@root/unknown".to_string()],
            vec![root.to_string_lossy().to_string()],
        ] {
            let invalid = MediaSourceConfig {
                paths,
                ..Default::default()
            };
            assert!(resolve_media_sources(&service, &invalid).is_err());
        }

        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, root.join("linked")).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside, root.join("linked")).is_ok();
        if linked {
            let invalid = MediaSourceConfig {
                paths: vec!["linked".into()],
                ..Default::default()
            };
            assert!(matches!(
                resolve_media_sources(&service, &invalid),
                Err(CoreError::Forbidden(_))
            ));
        }

        let extra = tmp.path().join("extra");
        std::fs::create_dir_all(extra.join("child")).unwrap();
        service
            .update_settings(SettingsPatch {
                remote_roots: Some(vec![SharedRootInput {
                    id: Some("extra".into()),
                    name: Some("Extra".into()),
                    path: extra.to_string_lossy().to_string(),
                }]),
                ..Default::default()
            })
            .await
            .unwrap();
        let combined = MediaSourceConfig {
            paths: vec!["".into(), "@root/extra/child".into()],
            ..Default::default()
        };
        assert_eq!(
            resolve_media_sources(&service, &combined).unwrap().1.len(),
            2
        );
        service
            .update_settings(SettingsPatch {
                remote_roots: Some(Vec::new()),
                ..Default::default()
            })
            .await
            .unwrap();
        let remote = MediaSourceConfig {
            paths: vec!["@root/extra/child".into()],
            ..Default::default()
        };
        assert!(resolve_media_sources(&service, &remote).is_err());
        service.shutdown().await;
    }
}
