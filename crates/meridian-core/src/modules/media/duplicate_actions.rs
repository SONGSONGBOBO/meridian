//! Explicit actions on one file from a freshly recomputed duplicate report.
use super::duplicates::MediaIdentity;
use crate::{
    models::*, modules::files::paths as files, platform::db::download_from_row, AppService,
    CoreError,
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

/// Bind user confirmation to a file, not just to a path or byte count.
pub(super) fn file_version(path: &Path) -> std::io::Result<String> {
    if !fs::symlink_metadata(path)?.is_file() || fs::canonicalize(path)? != path {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    let mut hash = Sha256::new();
    hash.update(meta.len().to_le_bytes());
    hash.update(format!("{:?}", meta.modified()?));
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hash.update(meta.dev().to_le_bytes());
        hash.update(meta.ino().to_le_bytes());
        hash.update(meta.ctime().to_le_bytes());
        hash.update(meta.ctime_nsec().to_le_bytes());
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the live file owns the handle and the output buffer is valid for the call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        hash.update(info.dwVolumeSerialNumber.to_le_bytes());
        hash.update(info.nFileIndexHigh.to_le_bytes());
        hash.update(info.nFileIndexLow.to_le_bytes());
        hash.update(info.ftCreationTime.dwLowDateTime.to_le_bytes());
        hash.update(info.ftCreationTime.dwHighDateTime.to_le_bytes());
    }
    Ok(hex::encode(hash.finalize()))
}

fn checked_file(root: &Path, rel: &str, version: &str) -> Result<PathBuf, CoreError> {
    let (normalized, canonical) = files::resolve_existing(root, rel)?;
    if normalized != rel
        || root.join(rel) != canonical
        || file_version(&canonical)?.as_str() != version
    {
        return Err(CoreError::conflict("原文件已发生变化，请重新查重"));
    }
    Ok(canonical)
}

impl AppService {
    fn confirmed_file(
        &self,
        report: &DuplicateReport,
        token: Option<&str>,
        path: &str,
    ) -> Result<String, CoreError> {
        if report.items.is_empty() {
            return Err(CoreError::conflict("原文件已不存在或不再匹配，请重新查重"));
        }
        if token != Some(report.token.as_str()) {
            return Err(CoreError::Duplicate(Box::new(report.clone())));
        }
        let item = report
            .items
            .iter()
            .find(|i| i.kind == "file" && i.path.as_deref() == Some(path))
            .ok_or_else(|| CoreError::bad_request("只允许选择查重结果中的本地文件"))?;
        let version = item
            .file_version
            .as_deref()
            .ok_or_else(|| CoreError::conflict("无法确认原文件身份，已停止操作"))?;
        checked_file(&self.inner.root, path, version)?;
        Ok(version.to_owned())
    }

    pub(super) fn bind_replacement(
        &self,
        job: &mut DownloadTask,
        target: Option<&str>,
        report: &DuplicateReport,
        token: Option<&str>,
    ) -> Result<(), CoreError> {
        if let Some(path) = target {
            job.replace_version = Some(self.confirmed_file(report, token, path)?);
            job.replace_path = Some(path.to_owned());
        }
        Ok(())
    }

    pub async fn replace_duplicate(
        &self,
        req: DuplicateFileRequest,
    ) -> Result<DownloadTask, CoreError> {
        match (req.parse_id, req.history_id) {
            (Some(parse_id), None) => {
                self.start_with_target(
                    StartDownloadRequest {
                        parse_id,
                        format_key: req.format_key,
                        download_dir: req.download_dir,
                        fragment_threads: req.fragment_threads,
                        duplicate_token: Some(req.duplicate_token),
                    },
                    Some(&req.path),
                )
                .await
            }
            (None, Some(history_id)) => {
                self.retry_with_target(
                    &history_id,
                    RetryDownloadRequest {
                        download_dir: Some(req.download_dir),
                        fragment_threads: req.fragment_threads,
                        duplicate_token: Some(req.duplicate_token),
                    },
                    Some(&req.path),
                )
                .await
            }
            _ => Err(CoreError::bad_request("请选择一个解析结果或历史任务")),
        }
    }

    /// Reuse the parser's metadata snapshot. Do not consume the parse item, start
    /// a transfer, increment parse counters or replace richer archived metadata.
    pub async fn refresh_duplicate(&self, req: DuplicateFileRequest) -> Result<i64, CoreError> {
        let _start = self.inner.start_lock.lock().await;
        self.ensure_running()?;
        let dir = self.normalize_download_dir(&req.download_dir)?;
        let (identity, format, thumbnail, page, info) = match (&req.parse_id, &req.history_id) {
            (Some(id), None) => {
                let parsed = self
                    .fetch_active_parse_item(id)
                    .await?
                    .filter(|p| p.status == "ready")
                    .ok_or_else(|| CoreError::conflict("解析结果已失效，请重新解析"))?;
                let info = parsed
                    .info
                    .ok_or_else(|| CoreError::conflict("解析结果缺少媒体信息"))?;
                let format = super::parse::choose_format(&info, req.format_key.as_deref())?.clone();
                (
                    MediaIdentity::from_info(&info, &parsed.url),
                    format,
                    info.thumbnail_url.clone(),
                    info.webpage_url.clone(),
                    Some(info),
                )
            }
            (None, Some(id)) => {
                let row = sqlx::query(
                    "SELECT * FROM download_history WHERE id=? AND status IN ('error','canceled')",
                )
                .bind(id)
                .fetch_optional(&self.inner.pool)
                .await?
                .ok_or_else(|| CoreError::conflict("历史任务已失效"))?;
                let history = download_from_row(&row)?;
                (
                    MediaIdentity::from_task(&history),
                    Self::history_format(&history),
                    history.thumbnail_url,
                    history.page_url.unwrap_or(history.url),
                    None,
                )
            }
            _ => return Err(CoreError::bad_request("请选择一个解析结果或历史任务")),
        };
        let report = self.duplicate_report_for(&identity, &format, &dir).await?;
        let _files = self.inner.file_mutations.lock().await;
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        self.confirmed_file(&report, Some(&req.duplicate_token), &req.path)?;
        let now = now_ms();
        let id:i64=sqlx::query_scalar("INSERT INTO videos(extractor,source_id,title,uploader,duration_secs,webpage_url,thumbnail_url,is_live,
            formats_count,metadata_json,first_seen_at,last_parsed_at,upload_date,view_count,description)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(extractor,source_id) DO UPDATE SET
              title=COALESCE(NULLIF(videos.title,''),excluded.title),
              uploader=COALESCE(NULLIF(videos.uploader,''),excluded.uploader),
              duration_secs=COALESCE(videos.duration_secs,excluded.duration_secs),
              webpage_url=COALESCE(NULLIF(videos.webpage_url,''),excluded.webpage_url),
              thumbnail_url=COALESCE(NULLIF(videos.thumbnail_url,''),excluded.thumbnail_url),
              upload_date=COALESCE(videos.upload_date,excluded.upload_date),
              view_count=COALESCE(videos.view_count,excluded.view_count),
              description=COALESCE(NULLIF(videos.description,''),excluded.description)
            RETURNING id")
            .bind(&identity.extractor).bind(&identity.source_id).bind(identity.title).bind(identity.uploader).bind(identity.duration_secs)
            .bind(page).bind(thumbnail).bind(identity.is_live).bind(info.as_ref().map_or(1,|i|i.formats.len()) as i64)
            .bind(info.as_ref().map(serde_json::to_string).transpose()?.unwrap_or_else(||"{}".to_string())).bind(now).bind(now)
            .bind(info.as_ref().and_then(|i|i.upload_date.as_deref())).bind(info.as_ref().and_then(|i|i.view_count).map(|v|v as i64))
            .bind(info.as_ref().and_then(|i|i.description.as_deref())).fetch_one(&mut *tx).await?;
        if let Some(parse_id) = req.parse_id {
            let result=sqlx::query("UPDATE parse_items SET video_id=? WHERE id=? AND archived_at IS NULL AND status='ready'")
                .bind(id).bind(parse_id).execute(&mut *tx).await?;
            if result.rows_affected() != 1 {
                return Err(CoreError::conflict("解析结果已失效，请重新解析"));
            }
        }
        Self::link_media_file(&mut tx, id, &req.path, now).await?;
        tx.commit().await?;
        self.mark_library_scan_stale().await?;
        for bucket in ["parse", "library", "files"] {
            self.publish(bucket);
        }
        Ok(id)
    }

    pub(super) async fn link_media_file(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        video_id: i64,
        rel: &str,
        now: i64,
    ) -> Result<(), CoreError> {
        sqlx::query("INSERT INTO file_links(root_id,file_key,video_id,file_rel,created_at) VALUES((SELECT id FROM active_root),?,?,?,?)
            ON CONFLICT(root_id,file_key) DO UPDATE SET video_id=excluded.video_id,file_rel=excluded.file_rel,created_at=excluded.created_at")
            .bind(files::file_key(rel)).bind(video_id).bind(rel).bind(now).execute(&mut **tx).await?;
        sqlx::query(
            "DELETE FROM library_files WHERE root_id=(SELECT id FROM active_root) AND path=?",
        )
        .bind(rel)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Caller holds file_mutations through publication, archive and old-file removal.
    /// Never perform a delayed delete based only on a recovery journal or history.
    pub(super) async fn complete_replacement(
        &self,
        job: &DownloadTask,
        new_rel: &str,
        new_version: &str,
    ) -> Result<(), CoreError> {
        let (Some(old), Some(version)) = (&job.replace_path, &job.replace_version) else {
            return Err(CoreError::conflict("缺少原文件记录"));
        };
        if old == new_rel || version == new_version {
            return Err(CoreError::conflict("新旧文件没有独立保存"));
        }
        let root = &self.inner.root;
        checked_file(root, old, version)?;
        checked_file(root, new_rel, new_version)?;
        // Preserve the old file's tags on the new file before removing old links.
        sqlx::query("INSERT OR IGNORE INTO file_tags(root_id,file_key,tag_id,file_rel,created_at)
            SELECT root_id,?,tag_id,?,created_at FROM file_tags WHERE root_id=(SELECT id FROM active_root) AND file_key=?")
            .bind(files::file_key(new_rel)).bind(new_rel).bind(files::file_key(old)).execute(&self.inner.pool).await?;
        // Move the archived file over the selected path in one filesystem operation.
        // When containers differ the new output already has the correct extension.
        let same_format = Path::new(old)
            .extension()
            .zip(Path::new(new_rel).extension())
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
        let operation = if same_format {
            self.record_file_operation(new_rel, Some(old), Some(&job.id))
                .await?
        } else {
            self.begin_file_operation(old, None).await?
        };
        let result = match (
            checked_file(root, old, version),
            checked_file(root, new_rel, new_version),
        ) {
            (Ok(path), Ok(downloaded)) if same_format => fs::rename(downloaded, path),
            (Ok(path), Ok(_)) => fs::remove_file(path),
            _ => Err(std::io::Error::other("文件已发生变化，已停止替换")),
        };
        self.finish_file_operation(&operation, result).await
    }
}
