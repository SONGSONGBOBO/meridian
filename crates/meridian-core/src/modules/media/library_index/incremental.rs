use super::{
    library_category_for_kind, scan_policy, scanned_file, AppService, CoreError, SCAN_MAX_DEPTH,
};
use crate::models::{AccessScope, MediaSourceConfig};
use crate::modules::files::{
    access,
    listing::bracket_tokens,
    paths::{file_key, file_kind_from_name},
};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

struct IncrementalRoot {
    logical_prefix: String,
    physical_base: PathBuf,
    physical_prefix: String,
}

struct IncrementalScope {
    roots: Vec<IncrementalRoot>,
    config: Option<MediaSourceConfig>,
    recursive: bool,
}

struct IncrementalTarget<'a> {
    root: &'a IncrementalRoot,
    relative: &'a str,
    name: String,
    allowed: bool,
}

enum TargetCheck {
    Present(std::fs::Metadata),
    Removed,
    Skip,
    Retry,
}

fn remote_prefix_parts(prefix: &str) -> Option<(&str, &str)> {
    let rest = prefix.strip_prefix(access::REMOTE_ROOT_PREFIX)?;
    let (id, relative) = rest.split_once('/').unwrap_or((rest, ""));
    (!id.is_empty()).then_some((id, relative))
}

impl IncrementalScope {
    fn from_service(svc: &AppService) -> Option<Self> {
        let config = svc.inner.media.config();
        let primary = svc.inner.root.clone();
        let remote_roots = svc
            .inner
            .remote_roots
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let mut roots = Vec::new();
        if let Some(config) = &config {
            if config.paths.is_empty() {
                return None;
            }
            for raw in &config.paths {
                let prefix = scan_policy::normalize_logical_prefix(raw);
                if let Some((id, relative)) = remote_prefix_parts(&prefix) {
                    let Some(remote) = remote_roots.iter().find(|root| root.id == id) else {
                        continue;
                    };
                    let physical_prefix = relative.to_string();
                    if relative.is_empty() && scan_policy::is_filesystem_root(&remote.path) {
                        continue;
                    }
                    roots.push(IncrementalRoot {
                        logical_prefix: prefix,
                        physical_base: remote.path.clone(),
                        physical_prefix,
                    });
                } else {
                    if prefix.is_empty() && scan_policy::is_filesystem_root(&primary) {
                        continue;
                    }
                    roots.push(IncrementalRoot {
                        logical_prefix: prefix.clone(),
                        physical_base: primary.clone(),
                        physical_prefix: prefix,
                    });
                }
            }
        } else {
            if !scan_policy::is_filesystem_root(&primary) {
                roots.push(IncrementalRoot {
                    logical_prefix: String::new(),
                    physical_base: primary,
                    physical_prefix: String::new(),
                });
            }
            for root in remote_roots {
                if !scan_policy::is_filesystem_root(&root.path) {
                    roots.push(IncrementalRoot {
                        logical_prefix: format!("{}{}", access::REMOTE_ROOT_PREFIX, root.id),
                        physical_base: root.path,
                        physical_prefix: String::new(),
                    });
                }
            }
        }
        if roots.is_empty() {
            return None;
        }
        let recursive = config.as_ref().is_none_or(|config| config.recursive);
        Some(Self {
            roots,
            config,
            recursive,
        })
    }

    fn locate<'a>(&'a self, logical: &'a str) -> Option<IncrementalTarget<'a>> {
        for root in &self.roots {
            let Some(relative) = scan_policy::relative_to_prefix(logical, &root.logical_prefix)
            else {
                continue;
            };
            if relative.is_empty() || !scan_policy::relative_path_is_visible(relative) {
                continue;
            }
            if !self.recursive && relative.contains('/') {
                continue;
            }
            if relative.split('/').count() > SCAN_MAX_DEPTH + 1 {
                continue;
            }
            let name = relative.rsplit('/').next()?.to_string();
            let kind = file_kind_from_name(&name);
            let category = library_category_for_kind(&kind);
            let allowed = self
                .config
                .as_ref()
                .is_none_or(|config| config.allows_category(category));
            return Some(IncrementalTarget {
                root,
                relative,
                name,
                allowed,
            });
        }
        None
    }
}

fn check_target(root: &IncrementalRoot, relative: &str, removed: bool) -> TargetCheck {
    let Ok(base_meta) = std::fs::symlink_metadata(&root.physical_base) else {
        return TargetCheck::Retry;
    };
    if scan_policy::is_link_or_reparse(&base_meta) || !base_meta.is_dir() {
        return TargetCheck::Skip;
    }
    let mut current = root.physical_base.clone();
    let relative_parts: Vec<_> = relative.split('/').collect();
    let Some((&name, parent_parts)) = relative_parts.split_last() else {
        return TargetCheck::Skip;
    };
    let prefix_parts: Vec<_> = root
        .physical_prefix
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    for part in prefix_parts {
        if part.is_empty() || part == "." || part == ".." {
            return TargetCheck::Skip;
        }
        current.push(part);
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            return TargetCheck::Retry;
        };
        if scan_policy::is_link_or_reparse(&meta) || !meta.is_dir() {
            return TargetCheck::Skip;
        }
    }
    for part in parent_parts {
        if part.is_empty() || part == &"." || part == &".." {
            return TargetCheck::Skip;
        }
        current.push(part);
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            return TargetCheck::Retry;
        };
        if scan_policy::is_link_or_reparse(&meta)
            || scan_policy::is_hidden_metadata(&meta)
            || !meta.is_dir()
        {
            return TargetCheck::Skip;
        }
    }
    let Ok(canonical_base) = std::fs::canonicalize(&root.physical_base) else {
        return TargetCheck::Retry;
    };
    let Ok(canonical_parent) = std::fs::canonicalize(&current) else {
        return TargetCheck::Retry;
    };
    if !canonical_parent.starts_with(&canonical_base) {
        return TargetCheck::Skip;
    }
    if removed {
        return TargetCheck::Removed;
    }
    let target = current.join(name);
    let Ok(meta) = std::fs::symlink_metadata(&target) else {
        return TargetCheck::Retry;
    };
    if scan_policy::is_link_or_reparse(&meta)
        || scan_policy::is_hidden_metadata(&meta)
        || !meta.is_file()
    {
        return TargetCheck::Skip;
    }
    TargetCheck::Present(meta)
}

impl AppService {
    async fn indexed_path_presence(
        &self,
        conn: &mut sqlx::SqliteConnection,
        logical: &str,
    ) -> Result<(bool, bool), CoreError> {
        let exact: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM library_files
             WHERE root_id=(SELECT id FROM active_root) AND path=?)",
        )
        .bind(logical)
        .fetch_one(&mut *conn)
        .await?;
        let descendants: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM library_files
             WHERE root_id=(SELECT id FROM active_root)
               AND path>=?1||'/' AND path<?1||'0')",
        )
        .bind(logical)
        .fetch_one(&mut *conn)
        .await?;
        Ok((exact, descendants))
    }

    // A committed edit already knows the exact managed path. Apply only that
    // row, without resolving or walking any configured directory.
    pub(crate) async fn index_file_change(
        &self,
        target: &Path,
        removed: bool,
    ) -> Result<bool, CoreError> {
        let Some(scope) = IncrementalScope::from_service(self) else {
            return Ok(true);
        };
        let ctx = self.access_context(AccessScope::Remote);
        let Some(logical) = access::managed_path(&ctx, target) else {
            return Ok(true);
        };
        let Some(matched) = scope.locate(&logical) else {
            return Ok(true);
        };
        if !removed && !matched.allowed {
            return Ok(true);
        }
        let before = self.library_scan_progress();
        if before.running || self.inner.media.busy() || self.inner.media.paused() {
            return Ok(false);
        }
        let _guard = self.inner.library_scan_lock.lock().await;
        let current = self.library_scan_progress();
        if current.running || self.inner.media.busy() || self.inner.media.paused() {
            return Ok(false);
        }
        let Some(scope) = IncrementalScope::from_service(self) else {
            return Ok(true);
        };
        let ctx = self.access_context(AccessScope::Remote);
        let Some(logical) = access::managed_path(&ctx, target) else {
            return Ok(true);
        };
        let Some(matched) = scope.locate(&logical) else {
            return Ok(true);
        };
        let mut conn = self.inner.pool.acquire().await?;
        if removed && !matched.allowed {
            let (exact, descendants) = self.indexed_path_presence(&mut conn, &logical).await?;
            return Ok(!exact && !descendants);
        }
        let check = check_target(matched.root, matched.relative, removed);
        if removed {
            if matches!(check, TargetCheck::Removed) {
                let (_, descendants) = self.indexed_path_presence(&mut conn, &logical).await?;
                if descendants {
                    return Ok(false);
                }
            } else {
                let (exact, descendants) = self.indexed_path_presence(&mut conn, &logical).await?;
                return Ok(!exact && !descendants);
            }
        }
        let skip_file = match check {
            TargetCheck::Present(meta) if !removed => {
                let linked: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM file_links
                     WHERE root_id=(SELECT id FROM active_root) AND (file_key=? OR file_rel=?))",
                )
                .bind(file_key(&logical))
                .bind(&logical)
                .fetch_one(&mut *conn)
                .await?;
                let mut known = linked;
                if !known {
                    let stem = Path::new(&matched.name)
                        .file_stem()
                        .and_then(|value| value.to_str())
                        .unwrap_or(&matched.name);
                    let tokens: HashSet<_> = bracket_tokens(stem)
                        .into_iter()
                        .map(|token| token.to_lowercase())
                        .collect();
                    if !tokens.is_empty() {
                        let source_ids: Vec<String> = sqlx::query_scalar(
                            "SELECT source_id FROM videos
                             WHERE source_id IS NOT NULL AND TRIM(source_id)<>''",
                        )
                        .fetch_all(&mut *conn)
                        .await?;
                        known = source_ids
                            .iter()
                            .any(|source_id| tokens.contains(&source_id.to_lowercase()));
                    }
                }
                if !known {
                    let row = scanned_file(logical.clone(), matched.name.clone(), &meta);
                    self.upsert_scanned_files(&mut conn, &[row]).await?;
                }
                known
            }
            TargetCheck::Removed if removed => true,
            TargetCheck::Skip if !removed => true,
            TargetCheck::Retry if !removed => return Ok(false),
            TargetCheck::Skip
            | TargetCheck::Retry
            | TargetCheck::Removed
            | TargetCheck::Present(_) => {
                return Ok(true);
            }
        };
        if skip_file {
            sqlx::query(
                "DELETE FROM library_files
                 WHERE root_id=(SELECT id FROM active_root) AND path=?",
            )
            .bind(&logical)
            .execute(&mut *conn)
            .await?;
        }
        self.refresh_progress_counts(&mut conn, current.run_id)
            .await?;
        Ok(true)
    }
}
