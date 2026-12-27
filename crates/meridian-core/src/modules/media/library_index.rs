//! One scan per invalidation, with stable IDs and differential writes.
use crate::modules::files::{
    access,
    listing::{bracket_tokens, skip_entry_name},
    paths::{file_key, file_kind_from_name},
};
use crate::{models::*, AppService, CoreError};
use sqlx::{Connection, QueryBuilder, Row, Sqlite};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::{Duration, Instant, UNIX_EPOCH},
};

const SCAN_MAX_DEPTH: usize = 16;
const BATCH_SIZE: usize = 400;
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
    truncated: bool,
}

fn scanned_file(path: String, name: String, meta: &std::fs::Metadata) -> ScannedFile {
    let file_kind = file_kind_from_name(&name);
    let category = library_category_for_kind(&file_kind).to_string();
    let modified_at = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    ScannedFile {
        path,
        file_name: name,
        category,
        file_kind,
        size: meta.len().min(i64::MAX as u64) as i64,
        modified_at,
    }
}

fn invisible(name: &str) -> bool {
    name.is_empty()
        || skip_entry_name(name)
        || name.eq_ignore_ascii_case(".ds_store")
        || name.eq_ignore_ascii_case("thumbs.db")
}

fn scan_roots_blocking(
    roots: Vec<ScanRoot>,
    skip_keys: HashSet<String>,
    skip_source_ids: HashSet<String>,
    svc: &AppService,
    id: u64,
    sender: tokio::sync::mpsc::Sender<Vec<ScannedFile>>,
) -> ScanPass {
    let mut files = Vec::with_capacity(BATCH_SIZE);
    let mut discovered = 0usize;
    let mut last = Instant::now();
    let mut visited = 0usize;
    let mut truncated = false;
    let scanned_roots = roots.len() as u32;
    // Visit every top-level share before descending into its children.
    let mut queue: VecDeque<_> = roots
        .into_iter()
        .map(|root| (root.canonical, root.logical_prefix, 0))
        .collect();
    'roots: while let Some((dir, logical_dir, depth)) = queue.pop_front() {
        if sender.is_closed() {
            truncated = true;
            break 'roots;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            truncated = true;
            continue;
        };
        for item in read_dir {
            if sender.is_closed() || svc.inner.library_dirty.load(Ordering::Acquire) {
                truncated = true;
                break 'roots;
            }
            if files.len() >= BATCH_SIZE || last.elapsed() >= Duration::from_millis(150) {
                svc.report_discovery(id, visited, discovered, false);
                if !files.is_empty()
                    && sender
                        .blocking_send(std::mem::replace(
                            &mut files,
                            Vec::with_capacity(BATCH_SIZE),
                        ))
                        .is_err()
                {
                    truncated = true;
                    break 'roots;
                }
                last = Instant::now();
            }
            let Ok(item) = item else {
                truncated = true;
                continue;
            };
            visited += 1;
            let Ok(file_type) = item.file_type() else {
                truncated = true;
                continue;
            };
            // Never follow symlinks while indexing the shared library.
            if file_type.is_symlink() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if (logical_dir.is_empty() && access::reserved(&name)) || invisible(&name) {
                continue;
            }
            let Ok(meta) = item.metadata() else {
                truncated = true;
                continue;
            };
            if meta.is_dir() {
                if depth < SCAN_MAX_DEPTH {
                    let logical_child = access::join_logical(&logical_dir, &name);
                    queue.push_back((item.path(), logical_child, depth + 1));
                } else {
                    truncated = true;
                }
                continue;
            }
            if !meta.is_file() {
                continue;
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
            discovered += 1;
            files.push(scanned_file(path, name, &meta));
        }
    }
    if !sender.is_closed() {
        svc.report_discovery(id, visited, discovered, true);
        if !files.is_empty() {
            let _ = sender.blocking_send(files);
        }
    }
    ScanPass {
        roots: scanned_roots,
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
            // Let read_dir report inaccessible roots as truncated. Dropping one
            // here would incorrectly prune its cached files on a partial scan.
            if seen.insert(canonical.clone()) {
                roots.push(ScanRoot {
                    canonical,
                    logical_prefix: format!("{}{}", access::REMOTE_ROOT_PREFIX, root.id),
                });
            }
        }
        roots
    }

    pub fn library_scan_progress(&self) -> LibraryScanProgress {
        self.inner.library_scan.borrow().clone()
    }

    /// Claim a scan before returning to HTTP. Other callers join the same job,
    /// including requests arriving before the worker has been polled.
    pub fn request_library_scan(&self, force: bool) -> Result<LibraryScanProgress, CoreError> {
        self.ensure_running()?;
        let mut start = None;
        self.inner.library_scan.send_if_modified(|s| {
            if self.inner.shutdown.is_cancelled() || s.running {
                return false;
            }
            let fresh = s
                .last_result
                .as_ref()
                .is_some_and(|r| now_ms().saturating_sub(r.scanned_at) < 90_000);
            if !force
                && !self.inner.library_dirty.load(Ordering::Acquire)
                && s.retry_after.map_or(fresh, |deadline| now_ms() < deadline)
            {
                return false;
            }
            self.inner.library_dirty.store(false, Ordering::Release);
            *s = LibraryScanProgress {
                run_id: s.run_id + 1,
                revision: s.revision + 1,
                content_revision: s.content_revision,
                running: true,
                last_result: s.last_result.take(),
                ..Default::default()
            };
            start = Some(s.clone());
            true
        });
        let Some(progress) = start else {
            self.ensure_running()?;
            return Ok(self.library_scan_progress());
        };
        let svc = self.clone();
        let id = progress.run_id;
        self.publish("library-scan");
        tokio::spawn(async move {
            svc.run_library_scan(id).await;
        });
        Ok(progress)
    }

    // Synchronous consumers and older HTTP clients continue to wait for completion.
    pub async fn scan_library(&self) -> Result<LibraryScanResult, CoreError> {
        self.request_library_scan(true)?;
        self.wait_for_index().await
    }

    pub async fn ensure_library_scanned(&self) -> Result<LibraryScanResult, CoreError> {
        self.request_library_scan(false)?;
        self.wait_for_index().await
    }

    pub(crate) async fn drain_library_scan(&self) {
        let mut rx = self.inner.library_scan.subscribe();
        let _ = rx.wait_for(|s| !s.running).await;
    }

    async fn wait_for_index(&self) -> Result<LibraryScanResult, CoreError> {
        let mut rx = self.inner.library_scan.subscribe();
        let status = rx
            .wait_for(|s| !s.running)
            .await
            .map_err(|_| CoreError::conflict("扫描已停止"))?;
        self.ensure_running()?;
        if let Some(message) = &status.error {
            return Err(CoreError::conflict(message.clone()));
        }
        status
            .last_result
            .clone()
            .ok_or_else(|| CoreError::conflict("扫描已停止"))
    }

    fn report_discovery(&self, id: u64, visited: usize, discovered: usize, finished: bool) {
        if self.inner.library_scan.send_if_modified(|s| {
            if !s.running || s.run_id != id {
                return false;
            }
            s.visited = visited as u32;
            s.discovered = discovered as u32;
            if finished {
                s.total_files = Some(s.discovered);
            }
            s.revision += 1;
            true
        }) && (finished || discovered == 0)
        {
            self.publish("library-scan");
        }
    }

    async fn run_library_scan(&self, mut id: u64) {
        loop {
            let result = tokio::select! {
                biased;
                _=self.inner.shutdown.cancelled()=>Err(CoreError::conflict("扫描已停止")),
                pass=self.scan_pass(id)=>pass,
            };
            let mut repeat = false;
            self.inner.library_scan.send_modify(|s| {
                s.revision += 1;
                if !self.inner.shutdown.is_cancelled()
                    && self.inner.library_dirty.swap(false, Ordering::AcqRel)
                {
                    // The source changed mid-pass. Discard the incomplete walk and
                    // coalesce all edits into one new pass without dropping waiters.
                    id += 1;
                    *s = LibraryScanProgress {
                        run_id: id,
                        revision: s.revision,
                        content_revision: s.content_revision,
                        running: true,
                        last_result: s.last_result.take(),
                        ..Default::default()
                    };
                    repeat = true;
                    return;
                }
                s.running = false;
                s.content_revision = s.revision;
                match result {
                    Ok(scan) => s.last_result = Some(scan),
                    Err(error) => {
                        tracing::warn!(%error,"library scan interrupted");
                        s.retry_after = Some(now_ms() + 30_000);
                        s.error =
                            Some("扫描未能完成，已保留现有资料。请检查共享目录后重试。".into());
                    }
                }
            });
            self.publish("library-scan");
            if !repeat {
                self.publish("library");
                break;
            }
            // A burst of uploads should not start a new directory walk per file.
            tokio::select! {
                _=self.inner.shutdown.cancelled()=>{},
                _=tokio::time::sleep(Duration::from_millis(180))=>{},
            }
        }
    }

    async fn scan_pass(&self, id: u64) -> Result<LibraryScanResult, CoreError> {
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
        // The blocking thread can run ahead by at most two batches. It never
        // opens a DB transaction, and closing the receiver stops the walk.
        let (sender, mut receiver) = tokio::sync::mpsc::channel::<Vec<ScannedFile>>(2);
        let svc = self.clone();
        let walk = tokio::task::spawn_blocking(move || {
            let roots = svc.library_scan_roots();
            scan_roots_blocking(roots, skip_keys, skip_source_ids, &svc, id, sender)
        });
        // A connection-local table bounds the memory used for pruning. Never
        // keep a transaction open while waiting for the filesystem walker.
        let mut conn = self.inner.pool.acquire().await?;
        sqlx::query(
            "CREATE TEMP TABLE IF NOT EXISTS scan_seen(path TEXT PRIMARY KEY) WITHOUT ROWID",
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query("DELETE FROM temp.scan_seen")
            .execute(&mut *conn)
            .await?;
        let mut indexed = 0u32;
        let mut media_files = 0;
        let mut last_notice = None::<Instant>;
        while let Some(batch) = receiver.recv().await {
            let changed = self.write_scan_batch(&mut conn, &batch).await?;
            let mut keys =
                QueryBuilder::<Sqlite>::new("INSERT OR IGNORE INTO temp.scan_seen(path) ");
            keys.push_values(&batch, |mut b, file| {
                b.push_bind(&file.path);
            });
            keys.build().execute(&mut *conn).await?;
            for file in batch {
                if file.category != "other" {
                    media_files += 1;
                }
                indexed += 1;
            }
            self.inner.library_scan.send_modify(|s| {
                s.indexed = indexed;
                s.media_files = media_files;
                s.revision += 1;
                if changed {
                    s.content_revision = s.revision;
                }
            });
            // Publish a leading tick and cap subsequent events for fast disks.
            if last_notice.is_none_or(|at| at.elapsed() >= Duration::from_millis(120)) {
                self.publish("library-scan");
                last_notice = Some(Instant::now());
            }
        }
        let pass = walk
            .await
            .map_err(|error| CoreError::bad_request(format!("扫描资料库目录失败：{error}")))?;
        // Root changes acquire this same short lock and invalidate the walk.
        // Never prune on a cancelled, incomplete or superseded snapshot.
        let _guard = self.inner.library_scan_lock.lock().await;
        self.check_scan_current()?;
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        if !pass.truncated {
            sqlx::query(
                "DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root)
                AND path NOT IN (SELECT path FROM temp.scan_seen)",
            )
            .execute(&mut *tx)
            .await?;
        }
        self.prune_unshared_library_roots(&mut tx).await?;
        self.check_scan_current()?;
        tx.commit().await?;
        sqlx::query("DROP TABLE temp.scan_seen")
            .execute(&mut *conn)
            .await?;
        Ok(LibraryScanResult {
            roots: pass.roots,
            files: indexed,
            media_files,
            truncated: pass.truncated,
            scanned_at: now_ms(),
        })
    }

    pub(crate) async fn prune_unshared_library_roots(
        &self,
        conn: &mut sqlx::SqliteConnection,
    ) -> Result<(), CoreError> {
        let allowed = self
            .remote_root_infos()
            .into_iter()
            .map(|r| format!("@root/{}/", r.id))
            .collect::<Vec<_>>();
        sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND substr(path,1,6)='@root/' AND NOT EXISTS(SELECT 1 FROM json_each(?) AS allowed WHERE substr(library_files.path,1,length(allowed.value))=allowed.value)")
            .bind(serde_json::to_string(&allowed)?).execute(conn).await?;
        Ok(())
    }

    fn check_scan_current(&self) -> Result<(), CoreError> {
        self.ensure_running()?;
        if self.inner.library_dirty.load(Ordering::Acquire) {
            return Err(CoreError::conflict("扫描范围已变化"));
        }
        Ok(())
    }

    // A committed edit already knows the exact managed path. Apply only
    // that row, without extending the 90s window for out-of-band changes.
    // Directory operations, overlapping shares and in-flight walks reconcile
    // through the regular coalesced scanner.
    pub(crate) async fn index_file_change(
        &self,
        target: &Path,
        removed: bool,
    ) -> Result<bool, CoreError> {
        let before = self.library_scan_progress();
        if before.running
            || before.error.is_some()
            || before.last_result.as_ref().is_none_or(|r| r.truncated)
            || self.inner.library_dirty.load(Ordering::Acquire)
        {
            return Ok(false);
        }
        let ctx = self.access_context(AccessScope::Remote);
        if access::managed_roots(&ctx)
            .iter()
            .filter(|root| target.starts_with(root))
            .count()
            != 1
        {
            return Ok(false);
        }
        let Some(path) = access::managed_path(&ctx, target) else {
            return Ok(false);
        };
        let relative = path
            .strip_prefix(access::REMOTE_ROOT_PREFIX)
            .and_then(|p| p.split_once('/'))
            .map_or(path.as_str(), |(_, rel)| rel);
        if relative.split('/').count() > SCAN_MAX_DEPTH + 1 {
            return Ok(false);
        }
        if !removed && !relative.split('/').any(invisible) {
            let name = relative.rsplit('/').next().unwrap_or_default().to_owned();
            let meta = tokio::fs::symlink_metadata(target).await?;
            if !meta.is_file() {
                return Ok(false);
            }
            let linked: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM file_links WHERE root_id=(SELECT id FROM active_root) AND (file_key=? OR file_rel=?))")
                .bind(file_key(&path)).bind(&path).fetch_one(&self.inner.pool).await?;
            let stem = Path::new(&name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&name);
            let tokens = bracket_tokens(stem);
            let mut known = linked;
            if !known && !tokens.is_empty() {
                // Match full scan semantics, including Unicode case folding of source IDs.
                let tokens: HashSet<_> = tokens.into_iter().map(|t| t.to_lowercase()).collect();
                let ids:Vec<String>=sqlx::query_scalar("SELECT source_id FROM videos WHERE source_id IS NOT NULL AND TRIM(source_id)<>''")
                    .fetch_all(&self.inner.pool).await?;
                known = ids.iter().any(|id| tokens.contains(&id.to_lowercase()));
            }
            if known {
                sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND path=?")
                    .bind(path).execute(&self.inner.pool).await?;
            } else {
                let row = scanned_file(path, name, &meta);
                let mut conn = self.inner.pool.acquire().await?;
                self.write_scan_batch(&mut conn, &[row]).await?;
            }
        }
        let (files,media):(i64,i64)=sqlx::query_as("SELECT COALESCE(SUM(n),0),COALESCE(SUM(CASE WHEN category<>'other' THEN n ELSE 0 END),0)
            FROM library_counts WHERE root_id=(SELECT id FROM active_root)").fetch_one(&self.inner.pool).await?;
        // Deletion and removal of the old name are part of the file operation journal.
        let mut applied = false;
        self.inner.library_scan.send_if_modified(|s| {
            if s.running || s.run_id != before.run_id {
                return false;
            }
            s.revision += 1;
            s.content_revision = s.revision;
            s.indexed = files as u32;
            s.media_files = media as u32;
            s.total_files = Some(s.indexed);
            s.discovered = s.indexed;
            if let Some(last) = &mut s.last_result {
                last.files = s.indexed;
                last.media_files = s.media_files;
            }
            applied = true;
            true
        });
        Ok(applied)
    }

    async fn write_scan_batch(
        &self,
        conn: &mut sqlx::SqliteConnection,
        batch: &[ScannedFile],
    ) -> Result<bool, CoreError> {
        let _guard = self.inner.library_scan_lock.lock().await;
        self.check_scan_current()?;
        // Compare before upserting. SQLite otherwise consumes an AUTOINCREMENT
        // value even for a conflict, and unchanged file IDs must stay stable.
        let mut q =
            QueryBuilder::<Sqlite>::new("WITH b(path,name,category,kind,size,mtime,search) AS (");
        q.push_values(batch, |mut b, f| {
            b.push_bind(&f.path)
                .push_bind(&f.file_name)
                .push_bind(&f.category)
                .push_bind(&f.file_kind)
                .push_bind(f.size)
                .push_bind(f.modified_at)
                .push_bind(f.path.to_lowercase());
        });
        q.push(") INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,modified_at,scanned_at,search_text)
             SELECT (SELECT id FROM active_root), b.path,b.name,b.category,b.kind,b.size,b.mtime,")
            .push_bind(now_ms()).push(",b.search FROM b
             LEFT JOIN library_files f ON f.root_id=(SELECT id FROM active_root) AND f.path=b.path
             WHERE f.id IS NULL OR f.size<>b.size OR f.modified_at<>b.mtime OR f.search_text<>b.search OR f.file_kind<>b.kind OR f.category<>b.category
             ON CONFLICT(root_id,path) DO UPDATE SET file_name=excluded.file_name,category=excluded.category,
             file_kind=excluded.file_kind,size=excluded.size,modified_at=excluded.modified_at,scanned_at=excluded.scanned_at,search_text=excluded.search_text");
        let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
        self.check_scan_current()?;
        let changed = q.build().execute(&mut *tx).await?.rows_affected() > 0;
        self.check_scan_current()?;
        tx.commit().await?;
        Ok(changed)
    }
}
