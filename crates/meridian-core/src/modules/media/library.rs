//! Media library archive queries including linked local files.

use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::paths::normalize_rel;
use crate::service::AppService;
use sqlx::{QueryBuilder, Row};
use std::collections::HashMap;
use std::path::Path;

const LIBRARY_CHUNK_SIZE: usize = 100;

fn local_file_status(root: &Path, file_rel: &str) -> (bool, Option<u64>) {
    let Ok(norm) = normalize_rel(file_rel) else {
        return (false, None);
    };
    if norm.is_empty() {
        return (false, None);
    }
    let candidate = root.join(&norm);
    let Ok(canonical) = std::fs::canonicalize(&candidate) else {
        return (false, None);
    };
    if !canonical.starts_with(root) {
        return (false, None);
    }
    match std::fs::metadata(&canonical) {
        Ok(meta) if meta.is_file() => (true, Some(meta.len())),
        _ => (false, None),
    }
}

impl AppService {
    async fn local_files_for(
        &self,
        video_ids: &[i64],
    ) -> Result<HashMap<i64, Vec<LibraryLocalFile>>, sqlx::Error> {
        let mut links: Vec<(i64, String)> = Vec::new();
        for chunk in video_ids.chunks(LIBRARY_CHUNK_SIZE) {
            let mut qb = QueryBuilder::new(
                "SELECT video_id, file_rel FROM file_links WHERE video_id IN (",
            );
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
        let root = self.inner.root.clone();
        let checked = tokio::task::spawn_blocking(move || {
            let canonical_root = std::fs::canonicalize(&root).unwrap_or(root);
            links
                .into_iter()
                .map(|(video_id, file_rel)| {
                    let (exists, size) = local_file_status(&canonical_root, &file_rel);
                    let file_name = file_rel
                        .rsplit('/')
                        .next()
                        .unwrap_or(&file_rel)
                        .to_string();
                    (
                        video_id,
                        LibraryLocalFile {
                            file_rel,
                            file_name,
                            exists,
                            size,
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
        let q = q.unwrap_or("").trim();
        let uploader = uploader.unwrap_or("").trim();
        let extractor = extractor.unwrap_or("").trim().to_lowercase();
        let category = category.unwrap_or("").trim().to_lowercase();
        if !category.is_empty()
            && !matches!(category.as_str(), "video" | "image" | "audio" | "other")
        {
            return Err(CoreError::bad_request("无效的资料库分类"));
        }
        let limit = limit.clamp(1, 100);
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped}%");
        let where_clause = "WHERE (?1 = '' OR title LIKE ?2 ESCAPE '\\' OR COALESCE(uploader, '') LIKE ?2 ESCAPE '\\' \
             OR COALESCE(description, '') LIKE ?2 ESCAPE '\\') \
             AND (?3 = '' OR uploader = ?3) AND (?4 = '' OR extractor = ?4) \
             AND (?5 = '' OR media_kind = ?5)";
        let count_sql = format!("SELECT COUNT(*) FROM videos {where_clause}");
        let total: i64 = sqlx::query_scalar(&count_sql)
            .bind(q)
            .bind(&pattern)
            .bind(uploader)
            .bind(&extractor)
            .bind(&category)
            .fetch_one(&self.inner.pool)
            .await?;
        let sql = format!(
            "SELECT id, extractor, source_id, title, uploader, duration_secs, upload_date, view_count, \
             description, webpage_url, thumbnail_url, is_live, formats_count, parsed_count, \
             first_seen_at, last_parsed_at, media_kind FROM videos {where_clause} \
             ORDER BY last_parsed_at DESC, id DESC LIMIT ?6 OFFSET ?7"
        );
        let rows = sqlx::query(&sql)
            .bind(q)
            .bind(&pattern)
            .bind(uploader)
            .bind(&extractor)
            .bind(&category)
            .bind(limit as i64)
            .bind(offset as i64)
            .fetch_all(&self.inner.pool)
            .await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(LibraryItem {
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
            });
        }
        let video_ids: Vec<i64> = items.iter().map(|item| item.id).collect();
        let mut local_files = self.local_files_for(&video_ids).await?;
        for item in &mut items {
            item.local_files = local_files.remove(&item.id).unwrap_or_default();
        }
        let uploader_rows = sqlx::query(
            "SELECT uploader AS name, COUNT(*) AS count FROM videos \
             WHERE uploader IS NOT NULL AND TRIM(uploader) <> '' \
             GROUP BY uploader ORDER BY count DESC, uploader COLLATE NOCASE ASC LIMIT 50",
        )
        .fetch_all(&self.inner.pool)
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
        .fetch_all(&self.inner.pool)
        .await?;
        let mut extractors = Vec::new();
        for row in extractor_rows {
            extractors.push(LibraryFacet {
                name: row.try_get("name")?,
                count: row.try_get::<i64, _>("count")?.max(0) as u32,
            });
        }
        let category_rows = sqlx::query(
            "SELECT COALESCE(media_kind, 'video') AS kind, COUNT(*) AS count FROM videos GROUP BY kind",
        )
        .fetch_all(&self.inner.pool)
        .await?;
        let mut category_counts: HashMap<String, u32> = HashMap::new();
        for row in category_rows {
            let kind: String = row.try_get("kind")?;
            let count = row.try_get::<i64, _>("count")?.max(0) as u32;
            category_counts.insert(kind, count);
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
        Ok(LibraryResponse {
            items,
            total: total.max(0) as u32,
            limit,
            offset,
            uploaders,
            extractors,
            categories,
        })
    }
}
