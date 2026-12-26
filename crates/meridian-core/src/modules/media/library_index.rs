//! One scan per invalidation, with stable IDs and differential writes.
use crate::modules::files::{
    access,
    listing::{bracket_tokens, skip_entry_name},
    paths::{file_key, file_kind_from_name},
};
use crate::{models::*, AppService, CoreError};
use sqlx::{QueryBuilder, Row, Sqlite};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::UNIX_EPOCH,
};

const SCAN_MAX_FILES: usize = 5_000;
const SCAN_MAX_VISITED: usize = 50_000;
const SCAN_MAX_DEPTH: usize = 16;
fn library_category_for_kind(kind: &str) -> &'static str {
    match kind {
        "video" => "video",
        "image" => "image",
        "audio" => "audio",
        _ => "other",
    }
}

struct ScanRoot {
    canonical: PathBuf,
    logical_prefix: String,
}

struct ScannedFile {
    path: String,
    file_name: String,
    category: String,
    file_kind: String,
    size: i64,
    modified_at: i64,
}

struct ScanPass {
    roots: u32,
    files: Vec<ScannedFile>,
    truncated: bool,
}

fn scan_roots_blocking(
    roots: Vec<ScanRoot>,
    skip_keys: HashSet<String>,
    skip_source_ids: HashSet<String>,
) -> ScanPass {
    let mut files: Vec<ScannedFile> = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;
    let scanned_roots = roots.len() as u32;
    'roots: for root in roots {
        if files.len() >= SCAN_MAX_FILES {
            truncated = true;
            break;
        }
        let mut queue: Vec<(PathBuf, String, usize)> =
            vec![(root.canonical.clone(), root.logical_prefix.clone(), 0)];
        while let Some((dir, logical_dir, depth)) = queue.pop() {
            let Ok(read_dir) = std::fs::read_dir(&dir) else {
                truncated = true;
                continue;
            };
            for item in read_dir {
                let Ok(item) = item else {
                    truncated = true;
                    continue;
                };
                visited += 1;
                if visited > SCAN_MAX_VISITED {
                    truncated = true;
                    break 'roots;
                }
                let Ok(file_type) = item.file_type() else {
                    truncated = true;
                    continue;
                };
                // Never follow symlinks while indexing the shared library.
                if file_type.is_symlink() {
                    continue;
                }
                let name = item.file_name().to_string_lossy().to_string();
                if (logical_dir.is_empty() && access::reserved(&name))
                    || name.is_empty()
                    || skip_entry_name(&name)
                    || name.eq_ignore_ascii_case(".ds_store")
                    || name.eq_ignore_ascii_case("thumbs.db")
                {
                    continue;
                }
                let Ok(meta) = item.metadata() else {
                    truncated = true;
                    continue;
                };
                if meta.is_dir() {
                    if depth < SCAN_MAX_DEPTH {
                        let logical_child = access::join_logical(&logical_dir, &name);
                        queue.push((item.path(), logical_child, depth + 1));
                    } else {
                        truncated = true;
                    }
                    continue;
                }
                if !meta.is_file() {
                    continue;
                }
                if files.len() >= SCAN_MAX_FILES {
                    truncated = true;
                    break 'roots;
                }
                let path = access::join_logical(&logical_dir, &name);
                let key = file_key(&path);
                if skip_keys.contains(&key) {
                    continue;
                }
                let stem = Path::new(&name)
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or(&name);
                if !skip_source_ids.is_empty()
                    && bracket_tokens(stem)
                        .into_iter()
                        .any(|token| skip_source_ids.contains(&token.to_lowercase()))
                {
                    continue;
                }
                let file_kind = file_kind_from_name(&name);
                let category = library_category_for_kind(&file_kind).to_string();
                let modified_at = meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|duration| duration.as_millis() as i64)
                    .unwrap_or(0);
                files.push(ScannedFile {
                    path,
                    file_name: name,
                    category,
                    file_kind,
                    size: meta.len().min(i64::MAX as u64) as i64,
                    modified_at,
                });
            }
        }
    }
    ScanPass {
        roots: scanned_roots,
        files,
        truncated,
    }
}

impl AppService {
    fn library_scan_roots(&self) -> Vec<ScanRoot> {
        let mut roots = Vec::new();
        let mut seen = HashSet::new();
        let primary =
            std::fs::canonicalize(&self.inner.root).unwrap_or_else(|_| self.inner.root.clone());
        if seen.insert(primary.clone()) {
            roots.push(ScanRoot {
                canonical: primary,
                logical_prefix: String::new(),
            });
        }
        let remote_roots = self
            .inner
            .remote_roots
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        for root in remote_roots {
            let canonical = std::fs::canonicalize(&root.path).unwrap_or(root.path);
            if canonical.is_dir() && seen.insert(canonical.clone()) {
                roots.push(ScanRoot {
                    canonical,
                    logical_prefix: format!("{}{}", access::REMOTE_ROOT_PREFIX, root.id),
                });
            }
        }
        roots
    }

    /// Scan managed shared roots for files and persist the index used by the
    /// library listing. Existing archive-linked files are skipped to avoid
    /// duplicate cards.
    pub async fn scan_library(&self) -> Result<LibraryScanResult, CoreError> {
        let requested = now_ms();
        let mut guard = self.inner.library_scan_lock.lock().await;
        if let Some(ref fresh) = *guard {
            if fresh.scanned_at > requested && !self.inner.library_dirty.load(Ordering::Acquire) {
                return Ok(fresh.clone());
            }
        }
        self.refresh_index(&mut guard).await
    }

    pub(super) async fn ensure_library_scanned(&self) -> Result<LibraryScanResult, CoreError> {
        let mut guard = self.inner.library_scan_lock.lock().await;
        if let Some(ref fresh) = *guard {
            if !self.inner.library_dirty.load(Ordering::Acquire)
                && now_ms().saturating_sub(fresh.scanned_at) < 90_000
            {
                return Ok(fresh.clone());
            }
        }
        self.refresh_index(&mut guard).await
    }

    pub(crate) async fn mark_library_scan_stale(&self) -> Result<(), CoreError> {
        self.inner.library_dirty.store(true, Ordering::Release);
        Ok(())
    }

    async fn refresh_index(
        &self,
        guard: &mut Option<LibraryScanResult>,
    ) -> Result<LibraryScanResult, CoreError> {
        // Clear BEFORE walking. A concurrent mutation must survive completion.
        *guard = None;
        self.inner.library_dirty.store(false, Ordering::Release);
        let result = self.scan_library_locked().await?;
        *guard = Some(result.clone());
        Ok(result)
    }

    async fn scan_library_locked(&self) -> Result<LibraryScanResult, CoreError> {
        let roots = self.library_scan_roots();
        let mut skip_keys: HashSet<String> = HashSet::new();
        let link_rows = sqlx::query(
            "SELECT file_key, file_rel FROM file_links WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_all(&self.inner.pool)
        .await?;
        for row in link_rows {
            let key: String = row.try_get("file_key")?;
            let rel: String = row.try_get("file_rel")?;
            skip_keys.insert(key);
            skip_keys.insert(file_key(&rel));
        }
        let source_rows = sqlx::query(
            "SELECT source_id FROM videos WHERE source_id IS NOT NULL AND TRIM(source_id) <> ''",
        )
        .fetch_all(&self.inner.pool)
        .await?;
        let mut skip_source_ids: HashSet<String> = HashSet::new();
        for row in source_rows {
            let source_id: String = row.try_get("source_id")?;
            skip_source_ids.insert(source_id.to_lowercase());
        }
        let pass = tokio::task::spawn_blocking(move || {
            scan_roots_blocking(roots, skip_keys, skip_source_ids)
        })
        .await
        .map_err(|error| CoreError::bad_request(format!("扫描资料库目录失败：{error}")))?;
        let now = now_ms();
        let media_files = pass
            .files
            .iter()
            .filter(|file| matches!(file.category.as_str(), "video" | "image" | "audio"))
            .count() as u32;
        let total_files = pass.files.len() as u32;
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        // Keep the work table connection-local. Only changed records are written to the main DB.
        sqlx::query("CREATE TEMP TABLE IF NOT EXISTS scan_batch(path TEXT PRIMARY KEY,name TEXT,category TEXT,kind TEXT,size INTEGER,mtime INTEGER,search TEXT)").execute(&mut *tx).await?;
        sqlx::query("DELETE FROM scan_batch")
            .execute(&mut *tx)
            .await?;
        for files in pass.files.chunks(100) {
            let mut q = QueryBuilder::<Sqlite>::new("INSERT OR IGNORE INTO scan_batch ");
            q.push_values(files, |mut b, f| {
                b.push_bind(&f.path)
                    .push_bind(&f.file_name)
                    .push_bind(&f.category)
                    .push_bind(&f.file_kind)
                    .push_bind(f.size)
                    .push_bind(f.modified_at)
                    .push_bind(f.path.to_lowercase());
            });
            q.build().execute(&mut *tx).await?;
        }
        // SQLite consumes AUTOINCREMENT values even on an UPSERT conflict.
        // Select changes only, so unchanged rows keep their IDs without churn.
        sqlx::query("INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,modified_at,scanned_at,search_text)
            SELECT (SELECT id FROM active_root), b.path,b.name,b.category,b.kind,b.size,b.mtime,?,b.search FROM scan_batch b
            LEFT JOIN library_files f ON f.root_id=(SELECT id FROM active_root) AND f.path=b.path
            WHERE f.id IS NULL OR f.size<>b.size OR f.modified_at<>b.mtime OR f.search_text<>b.search OR f.file_kind<>b.kind OR f.category<>b.category
            ON CONFLICT(root_id,path) DO UPDATE SET file_name=excluded.file_name,category=excluded.category,
            file_kind=excluded.file_kind,size=excluded.size,modified_at=excluded.modified_at,scanned_at=excluded.scanned_at,search_text=excluded.search_text")
            .bind(now).execute(&mut *tx).await?;
        if !pass.truncated {
            sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND NOT EXISTS(SELECT 1 FROM scan_batch b WHERE b.path=library_files.path)").execute(&mut *tx).await?;
        }
        // A partial walk must never re-expose metadata for a revoked root.
        let allowed = self
            .remote_root_infos()
            .into_iter()
            .map(|r| format!("@root/{}/", r.id))
            .collect::<Vec<_>>();
        sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND substr(path,1,6)='@root/' AND NOT EXISTS(SELECT 1 FROM json_each(?) AS allowed WHERE substr(library_files.path,1,length(allowed.value))=allowed.value)")
            .bind(serde_json::to_string(&allowed)?).execute(&mut *tx).await?;
        tx.commit().await?;
        self.publish("library");
        Ok(LibraryScanResult {
            roots: pass.roots,
            files: total_files,
            media_files,
            truncated: pass.truncated,
            scanned_at: now,
        })
    }
}
