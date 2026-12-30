//! A playable offset counts entries, not file links or unchecked index rows.
use super::modified_ms;
use crate::modules::files::{access, paths::file_kind_from_name};
use crate::{models::*, AppService, CoreError};
use std::collections::{HashMap, HashSet};

// Seek through the best available item-order index in bounded batches, merge
// at most two short prefixes, and only then expand the archive links. The SQL
// LIMIT applies to candidate entries before a video's file versions are joined.
const BATCH: usize = 32;
const CANDIDATES: &str = "
    WITH candidates(id, ts, path) AS (
        SELECT * FROM (
            SELECT id, last_parsed_at, NULL FROM videos {archive_index}
            WHERE (last_parsed_at, id) < (?1, ?2) AND media_kind='video'
            AND (?3='' OR instr(lower(title),lower(?3))>0 OR instr(lower(uploader),lower(?3))>0
                       OR instr(lower(description),lower(?3))>0)
            AND (?4='' OR uploader=?4) AND (?5='' OR extractor=?5)
            AND EXISTS (SELECT 1 FROM file_links
                        WHERE root_id=(SELECT id FROM active_root) AND video_id=videos.id)
            ORDER BY last_parsed_at DESC, id DESC
            LIMIT CASE WHEN EXISTS (SELECT 1 FROM file_links WHERE root_id=(SELECT id FROM active_root))
                       THEN ?7 ELSE 0 END
        )
        UNION ALL SELECT * FROM (
            SELECT -id, modified_at, path FROM library_files {scanned_index}
            WHERE root_id=(SELECT id FROM active_root) AND category='video'
            AND modified_at<=?1 AND (modified_at<?1 OR -id<?2)
            AND ?4='' AND (?5='' OR ?5='本地文件') AND (?6='' OR instr(search_text,?6)>0)
            AND NOT EXISTS (SELECT 1 FROM file_links
                            WHERE root_id=library_files.root_id AND file_rel=library_files.path)
            ORDER BY modified_at DESC, library_files.id ASC
            LIMIT CASE WHEN EXISTS (SELECT 1 FROM library_counts
                                    WHERE root_id=(SELECT id FROM active_root) AND category='video' AND n>0)
                       THEN ?7 ELSE 0 END
        )
        ORDER BY 2 DESC, 1 DESC LIMIT ?7
    )
    SELECT c.id, c.ts, coalesce(c.path, l.file_rel) FROM candidates c
    LEFT JOIN file_links l ON l.root_id=(SELECT id FROM active_root) AND l.video_id=c.id
    ORDER BY c.ts DESC, c.id DESC, l.file_rel COLLATE NOCASE, l.file_rel";

type Candidate = (i64, Millis, String);

pub(super) struct Page {
    pub files: HashMap<i64, Vec<LibraryLocalFile>>,
    pub total: u32,
    pub exact: bool,
    roots: Vec<SharedRootInfo>,
}

impl Page {
    pub fn empty() -> Self {
        Self {
            files: HashMap::new(),
            total: 0,
            exact: true,
            roots: Vec::new(),
        }
    }

    // Called on a blocking worker. Before the requested page, proving a
    // single link readable suffices. Keep every playable version on the page.
    fn check_batch(
        &mut self,
        ctx: &access::AccessContext,
        rows: &[Candidate],
        offset: u32,
        limit: u32,
    ) {
        let mut count = 0;
        for links in rows.chunk_by(|a, b| a.0 == b.0) {
            count += 1;
            let mut versions = links
                .iter()
                .filter_map(|(_, _, path)| readable_video(ctx, path));
            let Some(first) = versions.next() else {
                continue;
            };
            if self.total >= offset && self.files.len() < limit as usize {
                self.files
                    .insert(links[0].0, std::iter::once(first).chain(versions).collect());
            }
            self.total = self.total.saturating_add(1);
        }
        self.exact = count < BATCH;
    }

    pub fn attach_files(
        &mut self,
        service: &AppService,
        items: &mut [LibraryItem],
    ) -> Result<(), CoreError> {
        if !items.is_empty() && self.roots != service.remote_root_infos() {
            return Err(CoreError::conflict("共享目录已变更，请刷新资料库"));
        }
        for item in items {
            item.local_files = self
                .files
                .remove(&item.id)
                .ok_or_else(|| CoreError::conflict("资料库已变更，请刷新"))?;
            // Preserve the indexed sort key until a rescan. The file version
            // used for playback must come from the handle we just opened.
            if item.id < 0 {
                item.file_size = item.local_files.first().and_then(|file| file.size);
                item.file_modified_at = item.local_files.first().and_then(|file| file.modified_at);
            }
        }
        Ok(())
    }
}

fn readable_video(ctx: &access::AccessContext, path: &str) -> Option<LibraryLocalFile> {
    let name = path.rsplit(['/', '\\']).next()?;
    if file_kind_from_name(name) != "video" {
        return None;
    }
    let resolved = access::resolve_file_path(ctx, path).ok()?;
    let file = std::fs::File::open(resolved.canonical).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    Some(LibraryLocalFile {
        file_rel: path.to_owned(),
        file_name: name.to_owned(),
        exists: true,
        size: Some(meta.len()),
        modified_at: Some(modified_ms(&meta)),
    })
}

impl AppService {
    pub(super) async fn playable_page(
        &self,
        snapshot: &mut sqlx::SqliteConnection,
        q: &str,
        uploader: &str,
        extractor: &str,
        limit: u32,
        offset: u32,
    ) -> Result<Page, CoreError> {
        let ctx = self.access_context(AccessScope::Remote);
        let mut page = Page::empty();
        page.roots = access::shared_root_infos(&ctx.remote_roots);
        let folded = q.to_lowercase();
        let indexes: HashSet<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type='index' AND name IN
             ('idx_videos_video_order','idx_library_files_category_time')",
        )
        .fetch_all(&mut *snapshot)
        .await?
        .into_iter()
        .collect();
        let archive_index = if indexes.contains("idx_videos_video_order") {
            "INDEXED BY idx_videos_video_order"
        } else {
            "INDEXED BY idx_videos_media_kind"
        };
        let scanned_index = if indexes.contains("idx_library_files_category_time") {
            "INDEXED BY idx_library_files_category_time"
        } else {
            "INDEXED BY idx_library_files_category"
        };
        let candidates = CANDIDATES
            .replace("{archive_index}", archive_index)
            .replace("{scanned_index}", scanned_index);
        let (mut ts, mut id) = (i64::MAX, i64::MAX);
        loop {
            self.ensure_running()?;
            let rows: Vec<Candidate> = sqlx::query_as(&candidates)
                .bind(ts)
                .bind(id)
                .bind(q)
                .bind(uploader)
                .bind(extractor)
                .bind(&folded)
                .bind(BATCH as i64)
                .fetch_all(&mut *snapshot)
                .await?;
            let Some(last) = rows.last() else {
                page.exact = true;
                break;
            };
            (id, ts) = (last.0, last.1);
            let context = ctx.clone();
            page = tokio::task::spawn_blocking(move || {
                page.check_batch(&context, &rows, offset, limit);
                page
            })
            .await
            .map_err(|error| CoreError::bad_request(format!("读取视频文件失败：{error}")))?;
            // One more verified entry is enough to tell the client to continue.
            if page.exact || page.total > offset.saturating_add(limit) {
                break;
            }
        }
        Ok(page)
    }
}
