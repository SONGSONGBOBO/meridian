//! Explicit, workspace-scoped media index maintenance.

use crate::{error::CoreError, platform::db, service::AppService};
use std::path::Path;

impl AppService {
    /// Free space on the volume that holds private media buffers and recordings.
    pub async fn media_available_bytes(&self) -> Result<Option<u64>, CoreError> {
        let path = self.inner.config.data_dir.clone();
        tokio::task::spawn_blocking(move || available_disk_bytes(&path))
            .await
            .map_err(std::io::Error::other)?
            .map_err(CoreError::Io)
    }

    /// Return the active workspace's indexed file count and reclaimable DB bytes.
    pub(crate) async fn media_index_sizes(&self) -> Result<(u64, u64), CoreError> {
        let mut conn = self.inner.pool.acquire().await?;
        let indexed: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(n),0) FROM library_counts
             WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_one(&mut *conn)
        .await?;
        let page_size: i64 = sqlx::query_scalar("PRAGMA page_size")
            .fetch_one(&mut *conn)
            .await?;
        let freelist: i64 = sqlx::query_scalar("PRAGMA freelist_count")
            .fetch_one(&mut *conn)
            .await?;
        Ok((
            indexed.max(0) as u64,
            (page_size.max(0) as u64).saturating_mul(freelist.max(0) as u64),
        ))
    }

    /// Delete only the active workspace's scanned index, never source files or metadata.
    pub(crate) async fn clear_media_index(&self) -> Result<(), CoreError> {
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root)")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Explicitly compact the SQLite database after verifying there is room for a copy.
    pub(crate) async fn compact_media_database(&self) -> Result<(), CoreError> {
        if !self.inner.media.busy() {
            return Err(CoreError::conflict("压缩数据库必须在独占维护状态中执行"));
        }
        let mut conn = self.inner.pool.acquire().await?;
        let page_size: i64 = sqlx::query_scalar("PRAGMA page_size")
            .fetch_one(&mut *conn)
            .await?;
        let page_count: i64 = sqlx::query_scalar("PRAGMA page_count")
            .fetch_one(&mut *conn)
            .await?;
        let database_bytes = (page_size.max(0) as u64).saturating_mul(page_count.max(0) as u64);
        let required = database_bytes.saturating_mul(2);
        if let Some(available) =
            available_disk_bytes(&self.inner.config.data_dir).map_err(CoreError::Io)?
        {
            if available < required {
                return Err(CoreError::conflict("磁盘可用空间不足，无法安全压缩数据库"));
            }
        }
        sqlx::query("VACUUM").execute(&mut *conn).await?;
        drop(conn);
        db::ensure_media_indexes(&self.inner.pool).await?;
        Ok(())
    }
}

fn available_disk_bytes(path: &Path) -> std::io::Result<Option<u64>> {
    #[cfg(windows)]
    {
        let display = crate::platform::settings::display_path(path);
        let wide: Vec<u16> = display.encode_utf16().chain(std::iter::once(0)).collect();
        let mut available = 0u64;
        // SAFETY: `wide` is NUL-terminated for the duration of the call.
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut available,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(Some(available))
        }
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let stats = rustix::fs::statvfs(path).map_err(std::io::Error::from)?;
        Ok(Some(stats.f_bavail.saturating_mul(stats.f_frsize)))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = path;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{models::MediaIndexRequest, CoreConfig};
    use std::fs;

    #[tokio::test]
    async fn clear_and_compact_preserve_other_roots_and_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("state"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        let source = service.root().join("keep.mp4");
        fs::write(&source, b"video").unwrap();

        for (root, path) in [
            ("(SELECT id FROM active_root)", "keep.mp4"),
            ("(SELECT id FROM active_root)", "@root/r1/a.mp4"),
            ("'other-root'", "other.mp4"),
        ] {
            sqlx::query(&format!(
                "INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,modified_at,scanned_at,search_text)
                 VALUES({root},?1,?1,'video','video',5,10,10,?1)"
            ))
            .bind(path)
            .execute(service.pool())
            .await
            .unwrap();
        }
        let video_id: i64 = sqlx::query_scalar(
            "INSERT INTO videos(extractor,source_id,title,webpage_url,metadata_json,first_seen_at,last_parsed_at)
             VALUES('demo','keep','Keep','','{}',1,1) RETURNING id",
        )
        .fetch_one(service.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO file_links(root_id,video_id,file_key,file_rel,created_at)
             VALUES((SELECT id FROM active_root),?1,'keep.mp4','keep.mp4',1)",
        )
        .bind(video_id)
        .execute(service.pool())
        .await
        .unwrap();
        let tag_id: i64 = sqlx::query_scalar(
            "INSERT INTO tags(name,key,color,created_at) VALUES('Keep','keep','#000',1) RETURNING id",
        )
        .fetch_one(service.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO file_tags(root_id,file_key,tag_id,file_rel,created_at)
             VALUES((SELECT id FROM active_root),'keep.mp4',?1,'keep.mp4',1)",
        )
        .bind(tag_id)
        .execute(service.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO download_jobs(id,url,title,extractor,source_id,format_key,format_label,
                format_selector,download_dir,status,output_stem,created_at,updated_at)
             VALUES('dl','https://example.test','Keep','demo','keep','best','Best','best','Downloads',
                'done','keep',1,1)",
        )
        .execute(service.pool())
        .await
        .unwrap();
        sqlx::query("INSERT INTO remote_roots(id,name,path,created_at,updated_at) VALUES('r1','Root','/tmp',1,1)")
            .execute(service.pool())
            .await
            .unwrap();

        let (indexed, _) = service.media_index_sizes().await.unwrap();
        assert_eq!(indexed, 2);
        sqlx::query(
            "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<800)
             INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,
                modified_at,scanned_at,search_text)
             SELECT (SELECT id FROM active_root), 'bulk-'||x||'-'||hex(randomblob(512)),
                'bulk-'||x||'.txt', 'other', 'other', 1, 1, 1, ''
             FROM seq",
        )
        .execute(service.pool())
        .await
        .unwrap();

        service.clear_media_index().await.unwrap();
        let (indexed, reclaimable) = service.media_index_sizes().await.unwrap();
        assert_eq!(indexed, 0);
        assert!(reclaimable > 0);
        for (query, expected) in [
            (
                "SELECT COUNT(*) FROM library_files WHERE root_id=(SELECT id FROM active_root)",
                0,
            ),
            (
                "SELECT COUNT(*) FROM library_files WHERE root_id='other-root'",
                1,
            ),
            ("SELECT COUNT(*) FROM videos", 1),
            ("SELECT COUNT(*) FROM file_links", 1),
            ("SELECT COUNT(*) FROM tags", 1),
            ("SELECT COUNT(*) FROM file_tags", 1),
            ("SELECT COUNT(*) FROM download_jobs", 1),
            ("SELECT COUNT(*) FROM remote_roots", 1),
        ] {
            let count: i64 = sqlx::query_scalar(query)
                .fetch_one(service.pool())
                .await
                .unwrap();
            assert_eq!(count, expected, "{query}");
        }
        assert!(source.is_file());

        for index in [
            "idx_videos_order",
            "idx_videos_video_order",
            "idx_library_files_time",
            "idx_library_files_category_time",
        ] {
            sqlx::query(&format!("DROP INDEX IF EXISTS {index}"))
                .execute(service.pool())
                .await
                .unwrap();
        }
        assert!(service.compact_media_database().await.is_err());
        service
            .media_index_action(MediaIndexRequest {
                action: "compact".into(),
                session: None,
            })
            .await
            .unwrap();
        let (indexed, reclaimable) = service.media_index_sizes().await.unwrap();
        assert_eq!(indexed, 0);
        assert_eq!(reclaimable, 0);
        let recreated: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
             ('idx_videos_order','idx_videos_video_order','idx_library_files_time',
              'idx_library_files_category_time')",
        )
        .fetch_one(service.pool())
        .await
        .unwrap();
        assert_eq!(recreated, 4);
        assert!(source.is_file());
        service.shutdown().await;
    }
}
