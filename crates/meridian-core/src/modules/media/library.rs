//! Media library archive queries including linked local files, plus directory
//! scanning so files saved directly in shared roots also appear in the library.

use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::{access, paths::normalize_rel};
use crate::service::AppService;
use sqlx::{QueryBuilder, Row};
use std::collections::{HashMap, HashSet};

#[path = "library_playable.rs"]
mod playable;

const LIBRARY_CHUNK_SIZE: usize = 100;
const LOCAL_FILE_EXTRACTOR: &str = "本地文件";
const VIDEO_FILTER_BASE: &str = "
    (?1='' OR instr(lower(v.title),?1)>0 OR instr(lower(v.uploader),?1)>0
           OR instr(lower(v.description),?1)>0)
    AND (?2='' OR v.uploader=?2) AND (?3='' OR v.extractor=?3)";
const VIDEO_FILTER_CATEGORY: &str = "
    (?1='' OR instr(lower(v.title),?1)>0 OR instr(lower(v.uploader),?1)>0
           OR instr(lower(v.description),?1)>0)
    AND (?2='' OR v.uploader=?2) AND (?3='' OR v.extractor=?3)
    AND v.media_kind=?4";
const LIBRARY_FILTER_BASE: &str = "
    f.root_id=(SELECT id FROM active_root) AND ?2=''
    AND (?3='' OR ?3='本地文件') AND (?5='' OR instr(f.search_text,?5)>0)";
const LIBRARY_FILTER_CATEGORY: &str = "
    f.root_id=(SELECT id FROM active_root) AND ?2=''
    AND (?3='' OR ?3='本地文件') AND f.category=?4
    AND (?5='' OR instr(f.search_text,?5)>0)";
const LIBRARY_COUNT_FILTER: &str = "
    f.root_id=(SELECT id FROM active_root) AND ?2=''
    AND (?3='' OR ?3='本地文件') AND (?5='' OR instr(f.search_text,?5)>0)";
const LIBRARY_COUNT_FILTER_CATEGORY: &str = "
    f.root_id=(SELECT id FROM active_root) AND ?2=''
    AND (?3='' OR ?3='本地文件') AND f.category=?4
    AND (?5='' OR instr(f.search_text,?5)>0)";
const PAGE_QUERY: &str = "
    SELECT id FROM (
        SELECT * FROM (
            SELECT v.id AS id, v.last_parsed_at AS ts FROM {video_from}
            WHERE {video_filter}
            ORDER BY v.last_parsed_at DESC, v.id DESC
            LIMIT ?6
        )
        UNION ALL
        SELECT * FROM (
            SELECT -f.id AS id, f.modified_at AS ts FROM {library_from}
            WHERE {library_filter}
            ORDER BY f.modified_at DESC, f.id ASC
            LIMIT ?7
        )
    )
    ORDER BY ts DESC, id DESC
    LIMIT ?8 OFFSET ?9";

fn video_from(
    indexes: &HashSet<String>,
    uploader: &str,
    extractor: &str,
    category: &str,
    ordered: bool,
) -> &'static str {
    if !category.is_empty() {
        "videos AS v INDEXED BY idx_videos_media_kind"
    } else if !uploader.is_empty() {
        "videos AS v INDEXED BY idx_videos_uploader"
    } else if !extractor.is_empty() {
        "videos AS v INDEXED BY idx_videos_extractor"
    } else if !ordered {
        "videos AS v"
    } else if indexes.contains("idx_videos_order") {
        "videos AS v INDEXED BY idx_videos_order"
    } else {
        "videos AS v INDEXED BY idx_videos_last_parsed"
    }
}

fn library_from(indexes: &HashSet<String>, category: &str, ordered: bool) -> &'static str {
    if !category.is_empty() {
        if ordered && indexes.contains("idx_library_files_category_time") {
            "library_files AS f INDEXED BY idx_library_files_category_time"
        } else {
            "library_files AS f INDEXED BY idx_library_files_category"
        }
    } else if ordered && indexes.contains("idx_library_files_time") {
        "library_files AS f INDEXED BY idx_library_files_time"
    } else {
        "library_files AS f"
    }
}
fn library_item_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<LibraryItem, sqlx::Error> {
    Ok(LibraryItem {
        id: row.try_get("id")?,
        extractor: row.try_get("extractor")?,
        source_id: row.try_get("source_id")?,
        title: row.try_get("title")?,
        uploader: row.try_get("uploader")?,
        duration_secs: row.try_get("duration_secs")?,
        upload_date: row.try_get("upload_date")?,
        view_count: row.try_get("view_count")?,
        description: row.try_get("description")?,
        webpage_url: row.try_get("webpage_url")?,
        thumbnail_url: row.try_get("thumbnail_url")?,
        is_live: row.try_get::<i64, _>("is_live")? != 0,
        formats_count: row.try_get::<i64, _>("formats_count")?.max(0) as u32,
        parsed_count: row.try_get::<i64, _>("parsed_count")?.max(0) as u32,
        first_seen_at: row.try_get("first_seen_at")?,
        last_parsed_at: row.try_get("last_parsed_at")?,
        local_files: Vec::new(),
        category: row
            .try_get::<String, _>("media_kind")
            .unwrap_or_else(|_| "video".to_string()),
        origin: "archive".to_string(),
        file_rel: None,
        file_size: None,
        file_modified_at: None,
    })
}

fn scanned_file_item_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<LibraryItem, sqlx::Error> {
    let db_id: i64 = row.try_get("id")?;
    let path: String = row.try_get("path")?;
    let file_name: String = row.try_get("file_name")?;
    let category: String = row.try_get("category")?;
    let size: i64 = row.try_get("size")?;
    let modified_at: i64 = row.try_get("modified_at")?;
    let size = size.max(0) as u64;
    Ok(LibraryItem {
        // Negative IDs identify scanned directory entries without colliding
        // with positive video archive IDs.
        id: -db_id,
        extractor: LOCAL_FILE_EXTRACTOR.to_string(),
        source_id: path.clone(),
        title: file_name.clone(),
        uploader: None,
        duration_secs: None,
        upload_date: None,
        view_count: None,
        description: Some(format!("扫描自共享目录：/{path}")),
        webpage_url: String::new(),
        thumbnail_url: None,
        is_live: false,
        formats_count: 1,
        parsed_count: 0,
        first_seen_at: modified_at,
        last_parsed_at: modified_at,
        local_files: vec![LibraryLocalFile {
            file_rel: path.clone(),
            file_name,
            exists: true,
            size: Some(size),
            modified_at: Some(modified_at),
        }],
        category,
        origin: "file".to_string(),
        file_rel: Some(path),
        file_size: Some(size),
        file_modified_at: Some(modified_at),
    })
}

pub(super) fn modified_ms(meta: &std::fs::Metadata) -> Millis {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as Millis)
        .unwrap_or(0)
}

// Ordinary library pages only need metadata. Keep the primary-root fast path
// at one canonicalization and one stat per link, with no file opens.
fn local_file_status(ctx: &access::AccessContext, file_rel: &str) -> Option<std::fs::Metadata> {
    let canonical = if file_rel.starts_with(access::REMOTE_ROOT_PREFIX) {
        access::resolve_file_path(ctx, file_rel).ok()?.canonical
    } else {
        let norm = normalize_rel(file_rel).ok()?;
        if norm.is_empty() || norm.split('/').next().is_some_and(access::reserved) {
            return None;
        }
        let path = std::fs::canonicalize(ctx.primary_root.join(norm)).ok()?;
        if !path.starts_with(&ctx.primary_root) || access::private_transfer(&path) {
            return None;
        }
        path
    };
    std::fs::metadata(canonical).ok().filter(|m| m.is_file())
}

impl AppService {
    async fn local_files_for(
        &self,
        video_ids: &[i64],
    ) -> Result<HashMap<i64, Vec<LibraryLocalFile>>, sqlx::Error> {
        let mut links: Vec<(i64, String)> = Vec::new();
        for chunk in video_ids.chunks(LIBRARY_CHUNK_SIZE) {
            let mut qb =
                QueryBuilder::new("SELECT video_id, file_rel FROM file_links WHERE root_id=(SELECT id FROM active_root) AND video_id IN (");
            for index in 0..chunk.len() {
                if index > 0 {
                    qb.push(",");
                }
                qb.push("?");
            }
            qb.push(") ORDER BY video_id ASC, file_rel COLLATE NOCASE ASC, file_rel ASC");
            let mut query = qb.build();
            for id in chunk {
                query = query.bind(*id);
            }
            let rows = query.fetch_all(&self.inner.pool).await?;
            for row in rows {
                let video_id: i64 = row.try_get("video_id")?;
                let file_rel: String = row.try_get("file_rel")?;
                links.push((video_id, file_rel));
            }
        }
        if links.is_empty() {
            return Ok(HashMap::new());
        }
        let ctx = self.access_context(AccessScope::Remote);
        let checked = tokio::task::spawn_blocking(move || {
            links
                .into_iter()
                .map(|(video_id, file_rel)| {
                    let meta = local_file_status(&ctx, &file_rel);
                    let file_name = file_rel.rsplit('/').next().unwrap_or(&file_rel).to_string();
                    (
                        video_id,
                        LibraryLocalFile {
                            file_rel,
                            file_name,
                            exists: meta.is_some(),
                            size: meta.as_ref().map(std::fs::Metadata::len),
                            modified_at: meta.as_ref().map(modified_ms),
                        },
                    )
                })
                .collect::<Vec<_>>()
        })
        .await;
        let entries = match checked {
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(%error, "library local file check task failed");
                return Ok(HashMap::new());
            }
        };
        let mut map: HashMap<i64, Vec<LibraryLocalFile>> = HashMap::new();
        for (video_id, file) in entries {
            map.entry(video_id).or_default().push(file);
        }
        Ok(map)
    }

    pub async fn list_library(
        &self,
        q: Option<&str>,
        uploader: Option<&str>,
        extractor: Option<&str>,
        category: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<LibraryResponse, CoreError> {
        self.ensure_library_scanned().await?;
        self.library_snapshot(q, uploader, extractor, category, limit, offset)
            .await
    }

    /// Read the current committed index, including completed batches from a live scan.
    pub async fn library_snapshot(
        &self,
        q: Option<&str>,
        uploader: Option<&str>,
        extractor: Option<&str>,
        category: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<LibraryResponse, CoreError> {
        self.library_snapshot_filtered(
            LibraryFilter {
                q,
                uploader,
                extractor,
                category,
                playable_only: false,
            },
            limit,
            offset,
        )
        .await
    }

    pub async fn library_snapshot_filtered(
        &self,
        filter: LibraryFilter<'_>,
        limit: u32,
        offset: u32,
    ) -> Result<LibraryResponse, CoreError> {
        let scan = self.library_scan_progress();
        let q = filter.q.unwrap_or("").trim();
        let uploader = filter.uploader.unwrap_or("").trim();
        let extractor = filter.extractor.unwrap_or("").trim().to_lowercase();
        let category = filter.category.unwrap_or("").trim().to_lowercase();
        if !category.is_empty()
            && !matches!(category.as_str(), "video" | "image" | "audio" | "other")
        {
            return Err(CoreError::bad_request("无效的资料库分类"));
        }
        // Signed IDs keep the same tie break across both sources. Each source
        // takes its own prefix before merging, and playable pages verify file
        // versions before applying the requested offset.
        let limit = limit.min(100);
        let q_sql = q.to_ascii_lowercase();
        let folded = q.to_lowercase();
        let mut snapshot = self.inner.pool.begin().await?;
        let indexes: HashSet<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type='index' AND name IN
             ('idx_videos_order','idx_library_files_time','idx_library_files_category_time')",
        )
        .fetch_all(&mut *snapshot)
        .await?
        .into_iter()
        .collect();
        let scanned_categories:Vec<(String,i64)>=sqlx::query_as(
            "SELECT category,n FROM library_counts WHERE root_id=(SELECT id FROM active_root) AND n>0",
        ).fetch_all(&mut *snapshot).await?;
        let scanned_count: i64 = scanned_categories.iter().map(|(_, n)| n).sum();
        let category_rows = sqlx::query(
            "SELECT COALESCE(media_kind, 'video') AS kind, COUNT(*) AS count FROM videos GROUP BY kind",
        )
        .fetch_all(&mut *snapshot)
        .await?;
        let mut video_category_counts: HashMap<String, u32> = HashMap::new();
        for row in category_rows {
            let kind: String = row.try_get("kind")?;
            let count = row.try_get::<i64, _>("count")?.max(0) as u32;
            video_category_counts.insert(kind, count);
        }
        let playable = if !filter.playable_only {
            None
        } else if !category.is_empty() && category != "video" {
            Some(playable::Page::empty())
        } else {
            Some(
                self.playable_page(&mut snapshot, q, uploader, &extractor, limit, offset)
                    .await?,
            )
        };
        let mut video_total = 0i64;
        let mut file_total = 0i64;
        let total: i64 = if let Some(page) = &playable {
            i64::from(page.total)
        } else {
            video_total = if q.is_empty() && uploader.is_empty() && extractor.is_empty() {
                if category.is_empty() {
                    video_category_counts
                        .values()
                        .map(|count| i64::from(*count))
                        .sum()
                } else {
                    i64::from(video_category_counts.get(&category).copied().unwrap_or(0))
                }
            } else {
                let from = video_from(&indexes, uploader, &extractor, &category, false);
                let filter = if category.is_empty() {
                    VIDEO_FILTER_BASE
                } else {
                    VIDEO_FILTER_CATEGORY
                };
                let sql = format!("SELECT COUNT(*) FROM {from} WHERE {filter}");
                let mut count = sqlx::query_scalar(&sql)
                    .bind(&q_sql)
                    .bind(uploader)
                    .bind(&extractor);
                if !category.is_empty() {
                    count = count.bind(&category);
                }
                count.fetch_one(&mut *snapshot).await?
            };
            let library_allowed =
                uploader.is_empty() && (extractor.is_empty() || extractor == LOCAL_FILE_EXTRACTOR);
            file_total = if !library_allowed {
                0
            } else if q.is_empty() {
                if category.is_empty() {
                    scanned_count
                } else {
                    scanned_categories
                        .iter()
                        .filter(|(kind, _)| kind == &category)
                        .map(|(_, count)| *count)
                        .sum()
                }
            } else {
                let from = library_from(&indexes, &category, false);
                let filter = if category.is_empty() {
                    LIBRARY_COUNT_FILTER
                } else {
                    LIBRARY_COUNT_FILTER_CATEGORY
                };
                sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {from} WHERE {filter}"))
                    .bind(&q_sql)
                    .bind(uploader)
                    .bind(&extractor)
                    .bind(&category)
                    .bind(&folded)
                    .fetch_one(&mut *snapshot)
                    .await?
            };
            video_total + file_total
        };
        let mut items = Vec::new();
        if limit > 0 && i64::from(offset) < total {
            let ids: Vec<i64> = if let Some(page) = &playable {
                page.files.keys().copied().collect()
            } else {
                let prefix = i64::from(offset).saturating_add(i64::from(limit));
                let (video_filter, library_filter) = if category.is_empty() {
                    (VIDEO_FILTER_BASE, LIBRARY_FILTER_BASE)
                } else {
                    (VIDEO_FILTER_CATEGORY, LIBRARY_FILTER_CATEGORY)
                };
                let query = PAGE_QUERY
                    .replace(
                        "{video_from}",
                        video_from(&indexes, uploader, &extractor, &category, true),
                    )
                    .replace("{library_from}", library_from(&indexes, &category, true))
                    .replace("{video_filter}", video_filter)
                    .replace("{library_filter}", library_filter);
                sqlx::query_scalar(&query)
                    .bind(&q_sql)
                    .bind(uploader)
                    .bind(&extractor)
                    .bind(&category)
                    .bind(&folded)
                    .bind(if video_total > 0 { prefix } else { 0 })
                    .bind(if file_total > 0 { prefix } else { 0 })
                    .bind(i64::from(limit))
                    .bind(i64::from(offset))
                    .fetch_all(&mut *snapshot)
                    .await?
            };
            let page = serde_json::to_string(&ids)?;
            let rows=sqlx::query("SELECT id,extractor,source_id,title,uploader,duration_secs,upload_date,view_count,
                    description,webpage_url,thumbnail_url,is_live,formats_count,parsed_count,first_seen_at,last_parsed_at,media_kind
                    FROM videos WHERE id IN (SELECT value FROM json_each(?) WHERE value>0)")
                .bind(&page).fetch_all(&mut *snapshot).await?;
            for row in rows {
                items.push(library_item_from_row(&row)?);
            }
            let rows=sqlx::query("SELECT id,path,file_name,category,file_kind,size,modified_at FROM library_files
                WHERE root_id=(SELECT id FROM active_root) AND id IN (SELECT -value FROM json_each(?) WHERE value<0)")
                .bind(&page).fetch_all(&mut *snapshot).await?;
            for row in rows {
                items.push(scanned_file_item_from_row(&row)?);
            }
            items.sort_by_key(|item| std::cmp::Reverse((item.last_parsed_at, item.id)));
        }
        let uploader_rows = sqlx::query(
            "SELECT uploader AS name, COUNT(*) AS count FROM videos \
             WHERE uploader IS NOT NULL AND TRIM(uploader) <> '' \
             GROUP BY uploader ORDER BY count DESC, uploader COLLATE NOCASE ASC LIMIT 50",
        )
        .fetch_all(&mut *snapshot)
        .await?;
        let mut uploaders = Vec::new();
        for row in uploader_rows {
            uploaders.push(LibraryFacet {
                name: row.try_get("name")?,
                count: row.try_get::<i64, _>("count")?.max(0) as u32,
            });
        }
        let extractor_rows = sqlx::query(
            "SELECT extractor AS name, COUNT(*) AS count FROM videos \
             GROUP BY extractor ORDER BY count DESC, extractor ASC LIMIT 50",
        )
        .fetch_all(&mut *snapshot)
        .await?;
        let mut extractors = Vec::new();
        for row in extractor_rows {
            extractors.push(LibraryFacet {
                name: row.try_get("name")?,
                count: row.try_get::<i64, _>("count")?.max(0) as u32,
            });
        }
        if scanned_count > 0 {
            extractors.push(LibraryFacet {
                name: LOCAL_FILE_EXTRACTOR.to_string(),
                count: scanned_count.max(0) as u32,
            });
            extractors.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
        }
        let mut category_counts = video_category_counts;
        for (kind, count) in &scanned_categories {
            *category_counts.entry(kind.clone()).or_default() += (*count).max(0) as u32;
        }
        let categories = [
            ("video", "视频"),
            ("image", "图片"),
            ("audio", "音频"),
            ("other", "其他"),
        ]
        .into_iter()
        .map(|(key, label)| LibraryCategoryFacet {
            key: key.to_string(),
            label: label.to_string(),
            count: category_counts.get(key).copied().unwrap_or(0),
        })
        .collect();
        snapshot.commit().await?;
        let total_is_exact = if let Some(mut page) = playable {
            page.attach_files(self, &mut items)?;
            Some(page.exact)
        } else {
            let video_ids: Vec<i64> = items.iter().filter(|i| i.id > 0).map(|i| i.id).collect();
            let mut files = self.local_files_for(&video_ids).await?;
            for item in items.iter_mut().filter(|i| i.id > 0) {
                item.local_files = files.remove(&item.id).unwrap_or_default();
            }
            None
        };
        Ok(LibraryResponse {
            items,
            total: total as u32,
            total_is_exact,
            limit,
            offset,
            uploaders,
            extractors,
            categories,
            scanned_files: scanned_count as u32,
            last_scanned_at: scan.last_result.as_ref().map(|r| r.scanned_at),
            truncated: scan.last_result.as_ref().is_some_and(|r| r.truncated),
            scan,
        })
    }

    pub async fn get_library_item(&self, id: i64) -> Result<LibraryItem, CoreError> {
        if id < 0 {
            let db_id = id
                .checked_neg()
                .ok_or_else(|| CoreError::not_found("资料档案不存在"))?;
            let row = sqlx::query(
                "SELECT id, path, file_name, category, file_kind, size, modified_at \
                 FROM library_files WHERE root_id=(SELECT id FROM active_root) AND id = ?",
            )
            .bind(db_id)
            .fetch_optional(&self.inner.pool)
            .await?
            .ok_or_else(|| CoreError::not_found("资料档案不存在"))?;
            return Ok(scanned_file_item_from_row(&row)?);
        }
        let row = sqlx::query(
            "SELECT id, extractor, source_id, title, uploader, duration_secs, upload_date, view_count, \
             description, webpage_url, thumbnail_url, is_live, formats_count, parsed_count, \
             first_seen_at, last_parsed_at, media_kind FROM videos WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.inner.pool)
        .await?
        .ok_or_else(|| CoreError::not_found("资料档案不存在"))?;
        let mut item = library_item_from_row(&row)?;
        let mut local_files = self.local_files_for(&[item.id]).await?;
        item.local_files = local_files.remove(&item.id).unwrap_or_default();
        Ok(item)
    }
}
