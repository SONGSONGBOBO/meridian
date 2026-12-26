use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::paths as files;
use crate::modules::media::{downloads, parse as media};
use crate::platform::db::download_from_row;
use crate::platform::tools::{self, ToolRunError};
use crate::service::AppService;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

enum DownloadFailure {
    Canceled,
    Failed(String),
}

enum ParseFailure {
    Canceled,
    Failed(String),
}

fn format_hms(seconds: f64) -> String {
    let total = seconds.max(0.0).round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

fn parse_progress_number(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("na")
        || trimmed.eq_ignore_ascii_case("none")
        || trimmed.eq_ignore_ascii_case("nan")
    {
        return None;
    }
    trimmed.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn pick_error(recent: &std::collections::VecDeque<String>, fallback: String) -> String {
    recent
        .iter()
        .rev()
        .find(|line| line.contains("ERROR:"))
        .cloned()
        .or_else(|| recent.back().cloned())
        .unwrap_or(fallback)
        .chars()
        .take(700)
        .collect()
}

fn directory_size(path: &Path) -> u64 {
    let Ok(read) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in read.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            total = total.saturating_add(meta.len());
        } else if meta.is_dir() {
            total = total.saturating_add(directory_size(&entry.path()));
        }
    }
    total
}

fn collect_engine_files(dir: &Path, out: &mut Vec<(u64, PathBuf)>) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if meta.len() > 0
                && !name.ends_with(".part")
                && !name.ends_with(".tmp")
                && !name.ends_with(".ytdl")
                && !name.ends_with(".temp")
            {
                out.push((meta.len(), path));
            }
        } else if meta.is_dir() {
            collect_engine_files(&path, out);
        }
    }
}

fn largest_engine_output(dir: &Path) -> Option<PathBuf> {
    let mut files = Vec::new();
    collect_engine_files(dir, &mut files);
    files.sort_by_key(|(size, _)| *size);
    files.pop().map(|(_, path)| path)
}

/// Media engines often call an `ffmpeg` found on PATH. Make sure the ffmpeg
/// resolved by Meridian (for example from a WinGet directory or tools/bin)
/// is visible to the child process as well.
fn prepend_ffmpeg_to_path(cmd: &mut Command, ffmpeg: Option<&Path>) {
    let Some(dir) = ffmpeg.and_then(Path::parent) else {
        return;
    };
    let mut paths = vec![dir.to_path_buf()];
    paths.extend(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    ));
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
    }
}

impl AppService {
    pub(super) async fn recover_interrupted(&self) -> Result<(), CoreError> {
        let now = now_ms();
        let repaired = sqlx::query(
            "UPDATE parse_items SET status = 'error', error = ?, finished_at = ?, updated_at = ? \
             WHERE archived_at IS NULL AND status = 'parsing'",
        )
        .bind("服务重启，解析被中断，请点击重试")
        .bind(now)
        .bind(now)
        .execute(&self.inner.pool)
        .await?;
        let rows = sqlx::query(
            "SELECT * FROM download_jobs ORDER BY queue_seq ASC, created_at ASC, id ASC",
        )
        .fetch_all(&self.inner.pool)
        .await?;
        let mut download_recovered = 0;
        for row in rows {
            let job = download_from_row(&row)?;
            if self
                .archive_job(
                    &job.id,
                    if job.status == "canceled" {
                        "canceled"
                    } else {
                        "error"
                    },
                    if job.status == "canceled" {
                        Some("已取消")
                    } else {
                        Some("服务重启，下载被中断，请重试")
                    },
                    None,
                    None,
                )
                .await?
            {
                download_recovered += 1;
            }
        }
        if repaired.rows_affected() > 0 || download_recovered > 0 {
            self.publish("parse");
            self.publish("history");
            self.publish("download");
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // Parse workers
    // ------------------------------------------------------------------

    pub(super) async fn parse_worker_loop(self, _worker_id: usize) {
        loop {
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            match self.claim_next_parse().await {
                Ok(Some(item)) => {
                    self.publish("parse");
                    self.process_parse_item(item).await;
                    self.inner.parse_notify.notify_waiters();
                }
                Ok(None) => {
                    tokio::select! {
                        _ = self.inner.parse_notify.notified() => {}
                        _ = tokio::time::sleep(Duration::from_millis(300)) => {}
                        _ = self.inner.shutdown.cancelled() => break,
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "claiming parse item failed");
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
        }
    }

    async fn claim_next_parse(&self) -> Result<Option<ParseItem>, CoreError> {
        let now = now_ms();
        let id: Option<String> = sqlx::query_scalar(
            "UPDATE parse_items SET status = 'parsing', started_at = ?1, finished_at = NULL, \
             updated_at = ?1, error = NULL \
             WHERE id = (SELECT id FROM parse_items WHERE archived_at IS NULL AND status = 'queued' \
                         ORDER BY queue_seq ASC LIMIT 1) AND status = 'queued' \
             RETURNING id",
        )
        .bind(now)
        .fetch_optional(&self.inner.pool)
        .await?;
        match id {
            Some(id) => self.fetch_active_parse_item(&id).await,
            None => Ok(None),
        }
    }

    async fn finish_parse_error(&self, id: &str, message: &str) {
        let now = now_ms();
        let text: String = message.chars().take(800).collect();
        if let Err(error) = sqlx::query(
            "UPDATE parse_items SET status = 'error', error = ?, finished_at = ?, updated_at = ? \
             WHERE id = ? AND archived_at IS NULL AND status = 'parsing'",
        )
        .bind(&text)
        .bind(now)
        .bind(now)
        .bind(id)
        .execute(&self.inner.pool)
        .await
        {
            tracing::error!(%error, "failed to mark parse item as error");
        }
        self.publish("parse");
    }

    async fn upsert_video(&self, raw: &Value, info: &ParsedInfo) -> Result<i64, CoreError> {
        let now = now_ms();
        let metadata_json = serde_json::to_string(raw)?;
        let media_kind = if info.engine == "yt-dlp" {
            media::classify_media_kind(raw)
        } else {
            media::classify_fallback_kind(&info.engine, raw, info)
        };
        let description = raw
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| info.description.clone());
        let formats_count = raw
            .get("formats")
            .and_then(Value::as_array)
            .map(|v| v.len())
            .unwrap_or(info.formats.len()) as i64;
        let video_id: i64 = sqlx::query_scalar(
            "INSERT INTO videos(extractor, source_id, title, uploader, duration_secs, upload_date, \
                 view_count, description, webpage_url, thumbnail_url, is_live, formats_count, \
                 media_kind, metadata_json, first_seen_at, last_parsed_at, parsed_count) \
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1) \
             ON CONFLICT(extractor, source_id) DO UPDATE SET \
                title = excluded.title, uploader = excluded.uploader, duration_secs = excluded.duration_secs, \
                upload_date = excluded.upload_date, view_count = excluded.view_count, \
                description = excluded.description, webpage_url = excluded.webpage_url, \
                thumbnail_url = excluded.thumbnail_url, is_live = excluded.is_live, \
                 formats_count = excluded.formats_count, metadata_json = excluded.metadata_json, \
                 media_kind = excluded.media_kind, \
                 last_parsed_at = excluded.last_parsed_at, parsed_count = videos.parsed_count + 1 \
             RETURNING id",
        )
        .bind(&info.extractor)
        .bind(&info.source_id)
        .bind(&info.title)
        .bind(&info.uploader)
        .bind(info.duration_secs)
        .bind(&info.upload_date)
        .bind(info.view_count.map(|v| v as i64))
        .bind(&description)
        .bind(&info.webpage_url)
        .bind(&info.thumbnail_url)
        .bind(if info.is_live { 1i64 } else { 0i64 })
        .bind(formats_count)
        .bind(media_kind)
        .bind(&metadata_json)
        .bind(now)
        .bind(now)
        .fetch_one(&self.inner.pool)
        .await?;
        Ok(video_id)
    }

    /// Try yt-dlp first, then optional fallback engines (Lux, You-Get). A
    /// fallback is only consulted when the primary engine fails, so existing
    /// yt-dlp behavior and error messages remain intact when no fallback is
    /// installed.
    async fn parse_url_with_fallback(
        &self,
        url: &str,
        token: &CancellationToken,
        timeout: Duration,
    ) -> Result<(Value, ParsedInfo), ParseFailure> {
        let mut errors: Vec<String> = Vec::new();
        if let Some(yt_dlp) = self.yt_dlp() {
            let plugin_dirs = tools::yt_dlp_plugin_dirs(&self.inner.config);
            match tools::run_ytdlp_parse(
                url,
                &yt_dlp,
                timeout,
                token.clone(),
                &self.inner.config.tool_env,
                &plugin_dirs,
            )
            .await
            {
                Ok(raw) => match media::parse_info_from_raw(&raw, url) {
                    Ok(info) => return Ok((raw, info)),
                    Err(message) => errors.push(format!("yt-dlp: {message}")),
                },
                Err(ToolRunError::Canceled) => return Err(ParseFailure::Canceled),
                Err(ToolRunError::Timeout) => errors.push(format!(
                    "解析超时（超过 {} 秒），请检查链接或网络后重试",
                    timeout.as_secs()
                )),
                Err(ToolRunError::Failed(message)) => errors.push(message),
            }
        } else {
            errors.push("未找到 yt-dlp，请先安装或配置 MERIDIAN_YTDLP".to_string());
        }

        if let Some(lux) = self.lux() {
            match tools::run_lux_parse(
                url,
                &lux,
                timeout,
                token.clone(),
                &self.inner.config.tool_env,
            )
            .await
            {
                Ok(raw) => match media::parse_lux_info(&raw, url) {
                    Ok(info) => return Ok((raw, info)),
                    Err(message) => errors.push(format!("lux: {message}")),
                },
                Err(ToolRunError::Canceled) => return Err(ParseFailure::Canceled),
                Err(ToolRunError::Timeout) => {
                    errors.push(format!("lux: 解析超时（超过 {} 秒）", timeout.as_secs()))
                }
                Err(ToolRunError::Failed(message)) => errors.push(format!("lux: {message}")),
            }
        }

        if let Some(you_get) = self.you_get() {
            match tools::run_youget_parse(
                url,
                &you_get,
                timeout,
                token.clone(),
                &self.inner.config.tool_env,
            )
            .await
            {
                Ok(raw) => match media::parse_youget_info(&raw, url) {
                    Ok(info) => return Ok((raw, info)),
                    Err(message) => errors.push(format!("you-get: {message}")),
                },
                Err(ToolRunError::Canceled) => return Err(ParseFailure::Canceled),
                Err(ToolRunError::Timeout) => errors.push(format!(
                    "you-get: 解析超时（超过 {} 秒）",
                    timeout.as_secs()
                )),
                Err(ToolRunError::Failed(message)) => errors.push(format!("you-get: {message}")),
            }
        }

        if errors.is_empty() {
            Err(ParseFailure::Failed(
                "未找到可用的解析引擎（yt-dlp / lux / you-get）".to_string(),
            ))
        } else if errors.len() == 1 {
            Err(ParseFailure::Failed(errors.remove(0)))
        } else {
            Err(ParseFailure::Failed(errors.join("；")))
        }
    }

    async fn process_parse_item(&self, item: ParseItem) {
        let id = item.id.clone();
        let token = CancellationToken::new();
        self.inner
            .parse_cancels
            .lock()
            .await
            .insert(id.clone(), token.clone());
        // Close the tiny race between claiming and registering the cancel token.
        let current_status: Option<String> = sqlx::query_scalar(
            "SELECT status FROM parse_items WHERE id = ? AND archived_at IS NULL",
        )
        .bind(&id)
        .fetch_optional(&self.inner.pool)
        .await
        .ok()
        .flatten();
        if current_status.as_deref() != Some("parsing") {
            self.inner.parse_cancels.lock().await.remove(&id);
            return;
        }

        let timeout = Duration::from_secs(self.inner.config.parse_timeout_secs.max(1));
        let result = self
            .parse_url_with_fallback(&item.url, &token, timeout)
            .await;

        match result {
            Ok((raw, info)) => match self.upsert_video(&raw, &info).await {
                Ok(video_id) => {
                    let now = now_ms();
                    let info_json =
                        serde_json::to_string(&info).unwrap_or_else(|_| "null".to_string());
                    match sqlx::query(
                            "UPDATE parse_items SET status = 'ready', video_id = ?, info_json = ?, error = NULL, \
                             finished_at = ?, updated_at = ? WHERE id = ? AND status = 'parsing' AND archived_at IS NULL",
                        )
                        .bind(video_id)
                        .bind(&info_json)
                        .bind(now)
                        .bind(now)
                        .bind(&id)
                        .execute(&self.inner.pool)
                        .await
                        {
                            Ok(done) if done.rows_affected() > 0 => {
                                self.publish("parse");
                                self.publish("library");
                            }
                            Ok(_) => {}
                            Err(error) => {
                                tracing::error!(%error, "saving parsed item failed");
                                self.finish_parse_error(&id, &format!("保存解析结果失败：{error}"))
                                    .await;
                            }
                        }
                }
                Err(error) => {
                    tracing::error!(%error, "saving video metadata failed");
                    self.finish_parse_error(&id, &format!("保存视频元数据失败：{error}"))
                        .await;
                }
            },
            Err(ParseFailure::Canceled) => {
                let now = now_ms();
                let _ = sqlx::query(
                    "UPDATE parse_items SET status = 'canceled', error = NULL, finished_at = ?, updated_at = ? \
                     WHERE id = ? AND status = 'parsing' AND archived_at IS NULL",
                )
                .bind(now)
                .bind(now)
                .bind(&id)
                .execute(&self.inner.pool)
                .await;
                self.publish("parse");
            }
            Err(ParseFailure::Failed(message)) => {
                self.finish_parse_error(&id, &message).await;
            }
        }
        self.inner.parse_cancels.lock().await.remove(&id);
        self.publish("parse");
    }

    // ------------------------------------------------------------------
    // Download workers
    // ------------------------------------------------------------------

    pub(super) async fn download_scheduler_loop(self) {
        let mut tasks: JoinSet<()> = JoinSet::new();
        loop {
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            let max = self
                .settings()
                .await
                .map(|s| s.max_concurrent_downloads)
                .unwrap_or(3)
                .clamp(1, 8) as usize;
            while tasks.len() < max && !self.inner.shutdown.is_cancelled() {
                match self.claim_next_download().await {
                    Ok(Some(job)) => {
                        let token = CancellationToken::new();
                        self.inner
                            .download_cancels
                            .lock()
                            .await
                            .insert(job.id.clone(), token.clone());
                        let this = self.clone();
                        tasks.spawn(async move {
                            this.run_download(job, token).await;
                        });
                        self.publish("download");
                    }
                    Ok(None) => break,
                    Err(error) => {
                        tracing::error!(%error, "claiming download failed");
                        break;
                    }
                }
            }
            tokio::select! {
                _ = self.inner.shutdown.cancelled() => {
                    break;
                }
                _ = self.inner.download_notify.notified() => {}
                result = tasks.join_next(), if !tasks.is_empty() => {
                    if let Some(Err(error)) = result {
                        tracing::error!(%error, "download task panicked");
                    }
                    self.publish("download");
                }
                _ = tokio::time::sleep(Duration::from_millis(400)) => {}
            }
        }
        // Keep the scheduler lease until children have cleaned up their processes.
        for token in self.inner.download_cancels.lock().await.values() {
            token.cancel();
        }
        while tasks.join_next().await.is_some() {}
    }

    async fn claim_next_download(&self) -> Result<Option<DownloadTask>, CoreError> {
        let now = now_ms();
        let id: Option<String> = sqlx::query_scalar(
            "UPDATE download_jobs SET status = 'downloading', started_at = COALESCE(started_at, ?1), \
             updated_at = ?1, error = NULL \
             WHERE id = (SELECT id FROM download_jobs WHERE status = 'queued' \
                         ORDER BY queue_seq ASC, created_at ASC, id ASC LIMIT 1) \
             AND status = 'queued' RETURNING id",
        )
        .bind(now)
        .fetch_optional(&self.inner.pool)
        .await?;
        let Some(id) = id else { return Ok(None) };
        self.fetch_job(&id).await
    }

    async fn persist_job_progress(
        &self,
        id: &str,
        status: &str,
        downloaded: u64,
        total: Option<u64>,
        speed: Option<f64>,
        eta: Option<u64>,
    ) {
        let _ = sqlx::query(
            "UPDATE download_jobs SET status = ?, downloaded_bytes = ?, total_bytes = ?, speed_bps = ?, \
             eta_secs = ?, updated_at = ? WHERE id = ? AND status != 'canceled'",
        )
        .bind(status)
        .bind(downloaded as i64)
        .bind(total.map(|v| v as i64))
        .bind(speed)
        .bind(eta.map(|v| v as i64))
        .bind(now_ms())
        .bind(id)
        .execute(&self.inner.pool)
        .await;
    }

    async fn persist_job_stage(&self, id: &str, status: &str) {
        let _ = sqlx::query(
            "UPDATE download_jobs SET status = ?, speed_bps = NULL, eta_secs = NULL, updated_at = ? \
             WHERE id = ? AND status != 'canceled'",
        )
        .bind(status)
        .bind(now_ms())
        .bind(id)
        .execute(&self.inner.pool)
        .await;
    }

    /// Archive a terminal job in one transaction: copy into history, remove
    /// from the live queue, and link successful outputs to video metadata.
    pub(crate) async fn archive_job(
        &self,
        id: &str,
        status: &str,
        error: Option<&str>,
        file_rel: Option<&str>,
        file_size: Option<u64>,
    ) -> Result<bool, CoreError> {
        // Take the write lock before reading: archive can race with a direct
        // cancel UPDATE, and a deferred read-then-write transaction would fail
        // with SQLITE_BUSY instead of waiting for the other writer.
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row = sqlx::query("SELECT * FROM download_jobs WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            tx.rollback().await.ok();
            return Ok(false);
        };
        let mut task = download_from_row(&row)?;
        if task.status == "canceled" && status != "canceled" {
            // A cancellation request won the race with this completion. Leave
            // the canceled row for the cancellation path to archive; never
            // overwrite an accepted cancel with a late done/error.
            tx.rollback().await.ok();
            return Ok(false);
        }
        let now = now_ms();
        task.status = status.to_string();
        task.error = error.map(str::to_string);
        task.updated_at = now;
        task.finished_at = Some(now);
        task.archived_at = Some(now);
        task.file_rel = file_rel.map(str::to_string);
        task.file_name = file_rel
            .and_then(|r| r.rsplit('/').next())
            .map(str::to_string);
        task.file_size = file_size;
        if status == "done" {
            task.error = None;
            task.speed_bps = None;
            task.eta_secs = None;
            if let Some(size) = file_size {
                task.total_bytes = Some(size);
                task.downloaded_bytes = task.downloaded_bytes.max(size);
            }
        }
        if status == "canceled" && task.error.is_none() {
            task.error = Some("已取消".to_string());
        }
        downloads::insert_history_tx(&mut tx, &task).await?;
        sqlx::query("DELETE FROM download_jobs WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if status == "done" {
            if let (Some(video_id), Some(rel)) = (task.video_id, file_rel) {
                let key = files::file_key(rel);
                sqlx::query(
                    "INSERT INTO file_links(root_id,file_key, video_id, file_rel, created_at) VALUES((SELECT id FROM active_root),?, ?, ?, ?) \
                     ON CONFLICT(root_id,file_key) DO UPDATE SET video_id = excluded.video_id, \
                     file_rel = excluded.file_rel, created_at = excluded.created_at",
                )
                .bind(&key)
                .bind(video_id)
                .bind(rel)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            }
        }
        tx.commit().await?;
        self.publish("download");
        self.publish("history");
        self.publish("parse");
        if file_rel.is_some() {
            self.mark_library_scan_stale().await?;
            self.publish("files");
            self.publish("library");
        }
        Ok(true)
    }

    /// Archive a terminal job, retrying short SQLite busy/lock windows instead
    /// of silently dropping a completed or failed download.
    async fn archive_job_retry(
        &self,
        id: &str,
        status: &str,
        error: Option<&str>,
        file_rel: Option<&str>,
        file_size: Option<u64>,
    ) -> Result<bool, CoreError> {
        let mut delay = Duration::from_millis(120);
        for attempt in 0..5u32 {
            match self
                .archive_job(id, status, error, file_rel, file_size)
                .await
            {
                Ok(archived) => return Ok(archived),
                Err(error) if attempt < 4 => {
                    tracing::warn!(%error, job_id = %id, attempt, "archiving download failed; retrying");
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(false)
    }

    fn temp_stem(job_id: &str) -> String {
        format!(".meridian-tmp-{job_id}")
    }

    /// Best-effort removal of the private temporary output of an unfinished or
    /// failed download. Only names carrying this job's unique prefix are touched.
    async fn cleanup_temp_files(&self, job: &DownloadTask) {
        let Ok(dir_norm) = files::normalize_rel(&job.download_dir) else {
            return;
        };
        let dir_abs = if dir_norm.is_empty() {
            self.inner.root.clone()
        } else {
            let Ok(dir_abs) = std::fs::canonicalize(self.inner.root.join(dir_norm)) else {
                return;
            };
            dir_abs
        };
        let stem = Self::temp_stem(&job.id);
        let ext_prefix = format!("{stem}.");
        let Ok(mut reader) = tokio::fs::read_dir(&dir_abs).await else {
            return;
        };
        while let Ok(Some(entry)) = reader.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == stem || name.starts_with(&ext_prefix) {
                let path = entry.path();
                let is_dir = tokio::fs::metadata(&path)
                    .await
                    .map(|meta| meta.is_dir())
                    .unwrap_or(false);
                if is_dir {
                    let _ = tokio::fs::remove_dir_all(&path).await;
                } else {
                    let _ = tokio::fs::remove_file(&path).await;
                }
            }
        }
    }

    /// Move the fully downloaded temporary output to its public file name.
    /// Never overwrites an existing file: confirmed duplicates and retries are
    /// preserved side by side using a ` (2)`, ` (3)` suffix when necessary.
    async fn promote_download_file(
        &self,
        temp_path: &Path,
        dir_abs: &Path,
        output_stem: &str,
    ) -> Result<PathBuf, DownloadFailure> {
        let ext_suffix = temp_path
            .extension()
            .and_then(|ext| ext.to_str())
            .filter(|ext| !ext.is_empty())
            .map(|ext| format!(".{ext}"))
            .unwrap_or_default();
        for index in 1..=1000u32 {
            let file_name = if index == 1 {
                format!("{output_stem}{ext_suffix}")
            } else {
                format!("{output_stem} ({index}){ext_suffix}")
            };
            let candidate = dir_abs.join(file_name);
            if tokio::fs::symlink_metadata(&candidate).await.is_ok() {
                continue;
            }
            // hard_link refuses to replace an existing destination atomically,
            // unlike rename on Unix. Fall back to rename for filesystems that
            // do not support hard links.
            match tokio::fs::hard_link(temp_path, &candidate).await {
                Ok(()) => {
                    if let Err(error) = tokio::fs::remove_file(temp_path).await {
                        tracing::warn!(%error, "temporary download hard link was not removed");
                    }
                    return Ok(candidate);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => {
                    if tokio::fs::symlink_metadata(&candidate).await.is_ok() {
                        continue;
                    }
                    match tokio::fs::rename(temp_path, &candidate).await {
                        Ok(()) => return Ok(candidate),
                        Err(error)
                            if error.kind() == std::io::ErrorKind::AlreadyExists
                                || tokio::fs::symlink_metadata(&candidate).await.is_ok() =>
                        {
                            continue;
                        }
                        Err(error) => {
                            return Err(DownloadFailure::Failed(format!(
                                "保存下载文件失败：{error}"
                            )))
                        }
                    }
                }
            }
        }
        Err(DownloadFailure::Failed(
            "同名文件过多，无法为本次下载选择保存名称".to_string(),
        ))
    }

    async fn run_download(self, job: DownloadTask, token: CancellationToken) {
        let id = job.id.clone();
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM download_jobs WHERE id = ?")
            .bind(&id)
            .fetch_one(&self.inner.pool)
            .await
            .unwrap_or(0);
        if exists > 0 {
            let result = self.run_download_inner(&job, &token).await;
            match result {
                Ok(()) => {}
                Err(DownloadFailure::Canceled) => {
                    self.cleanup_temp_files(&job).await;
                    if let Err(error) = self
                        .archive_job_retry(&id, "canceled", Some("已取消"), None, None)
                        .await
                    {
                        tracing::error!(%error, job_id = %id, "archiving canceled download failed");
                    }
                }
                Err(DownloadFailure::Failed(message)) => {
                    self.cleanup_temp_files(&job).await;
                    if let Err(error) = self
                        .archive_job_retry(&id, "error", Some(&message), None, None)
                        .await
                    {
                        tracing::error!(%error, job_id = %id, "archiving failed download failed");
                    }
                }
            }
        }
        self.inner.download_cancels.lock().await.remove(&id);
        self.publish("download");
        self.publish("history");
        self.publish("parse");
        self.inner.download_notify.notify_waiters();
    }

    async fn locate_final_file(
        &self,
        hint: Option<PathBuf>,
        dir_abs: &Path,
        stem: &str,
    ) -> Option<PathBuf> {
        if let Some(path) = hint {
            let absolute = if path.is_absolute() {
                path
            } else {
                dir_abs.join(path)
            };
            if let Ok(canonical) = tokio::fs::canonicalize(absolute).await {
                if canonical.starts_with(&self.inner.root)
                    && tokio::fs::metadata(&canonical)
                        .await
                        .map(|m| m.is_file())
                        .unwrap_or(false)
                {
                    return Some(canonical);
                }
            }
        }
        let mut candidates: Vec<(u128, PathBuf)> = Vec::new();
        let mut reader = tokio::fs::read_dir(dir_abs).await.ok()?;
        while let Ok(Some(entry)) = reader.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with(stem) {
                continue;
            }
            let rest = &name[stem.len()..];
            if !rest.starts_with('.') {
                continue;
            }
            let lower = name.to_lowercase();
            if lower.ends_with(".part")
                || lower.ends_with(".ytdl")
                || lower.ends_with(".tmp")
                || lower.ends_with(".temp")
            {
                continue;
            }
            let Ok(meta) = tokio::fs::metadata(entry.path()).await else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            if let Ok(canonical) = tokio::fs::canonicalize(entry.path()).await {
                if canonical.starts_with(&self.inner.root) {
                    candidates.push((mtime, canonical));
                }
            }
        }
        candidates.sort_by_key(|(mtime, _)| *mtime);
        candidates.pop().map(|(_, path)| path)
    }

    async fn run_download_inner(
        &self,
        job: &DownloadTask,
        token: &CancellationToken,
    ) -> Result<(), DownloadFailure> {
        let engine = if job.engine.trim().is_empty() {
            "yt-dlp"
        } else {
            job.engine.trim()
        };
        let dir_norm = files::normalize_rel(&job.download_dir)
            .map_err(|e| DownloadFailure::Failed(e.to_string()))?;
        files::ensure_directory(&self.inner.root, &dir_norm)
            .map_err(|e| DownloadFailure::Failed(e.to_string()))?;
        let dir_abs = if dir_norm.is_empty() {
            self.inner.root.clone()
        } else {
            std::fs::canonicalize(self.inner.root.join(&dir_norm))
                .map_err(|e| DownloadFailure::Failed(format!("无法访问保存目录：{e}")))?
        };
        if engine != "yt-dlp" {
            return self
                .run_fallback_download_inner(job, token, engine, &dir_abs)
                .await;
        }
        let yt_dlp = self.yt_dlp().ok_or_else(|| {
            DownloadFailure::Failed("未找到 yt-dlp，请先安装或配置 MERIDIAN_YTDLP".to_string())
        })?;
        // Download into a fresh, job-unique temporary name. yt-dlp skips
        // existing final files by default, which made retrying a retained
        // broken file (or confirming a duplicate) silently reuse old bytes.
        let temp_stem = Self::temp_stem(&job.id);
        let template = format!("{}.%(ext)s", media::escape_output_template(&temp_stem));

        let mut cmd = Command::new(&yt_dlp);
        cmd.args([
            "--newline",
            "--no-playlist",
            "--no-warnings",
            "--no-color",
            "--socket-timeout",
            "20",
            "--fragment-retries",
            "10",
            "--abort-on-unavailable-fragments",
            "--progress-delta",
            "0.35",
            "--progress",
            "--progress-template",
            "download:__MERIDIAN_P__|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
            "--no-simulate",
            "--print",
            "after_move:__MERIDIAN_FILE__|%(filepath)s",
        ])
        ;
        for dir in tools::yt_dlp_plugin_dirs(&self.inner.config) {
            cmd.arg("--plugin-dirs").arg(dir);
        }
        cmd.arg("-f")
            .arg(&job.format_selector)
            .arg("-N")
            .arg(job.fragment_threads.to_string())
            .arg("-P")
            .arg(&dir_abs)
            .arg("-o")
            .arg(&template);
        if let Some(ext) = job.merge_ext.as_deref().filter(|e| !e.is_empty()) {
            cmd.arg("--merge-output-format").arg(ext);
        }
        cmd.arg(&job.url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        tools::isolate_process_group(&mut cmd);
        tools::apply_tool_env(&mut cmd, &self.inner.config.tool_env);
        prepend_ffmpeg_to_path(&mut cmd, self.ffmpeg().as_deref());

        let mut child = cmd
            .spawn()
            .map_err(|e| DownloadFailure::Failed(format!("无法启动 yt-dlp：{e}")))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| DownloadFailure::Failed("无法读取 yt-dlp 输出".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| DownloadFailure::Failed("无法读取 yt-dlp 输出".to_string()))?;
        let (tx, mut rx) = mpsc::unbounded_channel::<(bool, String)>();
        let tx_out = tx.clone();
        let stdout_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx_out.send((false, line)).is_err() {
                    break;
                }
            }
        });
        let stderr_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx.send((true, line)).is_err() {
                    break;
                }
            }
        });

        let mut final_hint: Option<PathBuf> = None;
        let mut recent: std::collections::VecDeque<String> = std::collections::VecDeque::new();
        let mut downloaded = job.downloaded_bytes;
        let mut total = job.total_bytes;
        let mut speed: Option<f64>;
        let mut eta: Option<u64>;
        let mut last_persist = Instant::now() - Duration::from_secs(2);
        let exit_status: Option<ExitStatus>;

        loop {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    tools::kill_process_tree(&mut child).await;
                    drop(rx);
                    let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
                    return Err(DownloadFailure::Canceled);
                }
                _ = self.inner.shutdown.cancelled() => {
                    tools::kill_process_tree(&mut child).await;
                    drop(rx);
                    let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
                    return Err(DownloadFailure::Canceled);
                }
                incoming = rx.recv() => {
                    let Some((_is_err, line)) = incoming else {
                        exit_status = Some(child.wait().await.map_err(|e| {
                            DownloadFailure::Failed(format!("等待 yt-dlp 失败：{e}"))
                        })?);
                        break;
                    };
                    if let Some(rest) = line.strip_prefix("__MERIDIAN_P__|") {
                        let parts: Vec<&str> = rest.split('|').collect();
                        if parts.len() >= 6 {
                            let status = parts[0].trim();
                            if status == "downloading" || status == "finished" {
                                let d = parse_progress_number(parts[1])
                                    .map(|v| v.max(0.0) as u64)
                                    .unwrap_or(downloaded);
                                let t = parse_progress_number(parts[2])
                                    .or_else(|| parse_progress_number(parts[3]))
                                    .filter(|v| *v > 0.0)
                                    .map(|v| v as u64);
                                let sp = parse_progress_number(parts[4]).filter(|v| *v >= 0.0);
                                let et = parse_progress_number(parts[5])
                                    .filter(|v| *v >= 0.0)
                                    .map(|v| v as u64);
                                if status == "finished" {
                                    downloaded = t.unwrap_or(d);
                                    total = t.or(total);
                                    speed = None;
                                    eta = None;
                                } else {
                                    downloaded = d;
                                    total = t.or(total);
                                    speed = sp;
                                    eta = et;
                                }
                                let stage = if status == "finished" { "processing" } else { "downloading" };
                                let persist = status == "finished"
                                    || last_persist.elapsed() >= Duration::from_millis(450);
                                if persist {
                                    self.persist_job_progress(
                                        &job.id, stage, downloaded, total, speed, eta,
                                    )
                                    .await;
                                    last_persist = Instant::now();
                                    self.publish("download");
                                }
                            }
                        }
                    } else if let Some(rest) = line.strip_prefix("__MERIDIAN_FILE__|") {
                        let path = rest.trim().trim_matches('"');
                        if !path.is_empty() {
                            final_hint = Some(PathBuf::from(path));
                        }
                    } else {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            if trimmed.contains("ERROR:")
                                || (!trimmed.starts_with("[download]")
                                    && !trimmed.starts_with("[info]"))
                            {
                                recent.push_back(trimmed.chars().take(500).collect());
                            }
                            while recent.len() > 16 {
                                recent.pop_front();
                            }
                        }
                    }
                }
            }
        }
        drop(rx);
        let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
        let status = exit_status
            .ok_or_else(|| DownloadFailure::Failed("yt-dlp 未返回退出状态".to_string()))?;
        if !status.success() {
            let fallback = format!("yt-dlp 退出码 {}", status.code().unwrap_or(-1));
            return Err(DownloadFailure::Failed(pick_error(&recent, fallback)));
        }
        if token.is_cancelled() {
            return Err(DownloadFailure::Canceled);
        }

        let canonical_temp = self
            .locate_final_file(final_hint, &dir_abs, &temp_stem)
            .await
            .ok_or_else(|| {
                DownloadFailure::Failed("下载进程已结束，但未找到生成的媒体文件".to_string())
            })?;

        self.finalize_downloaded_file(job, token, &canonical_temp, &dir_abs)
            .await
    }

    async fn finalize_downloaded_file(
        &self,
        job: &DownloadTask,
        token: &CancellationToken,
        canonical_temp: &Path,
        dir_abs: &Path,
    ) -> Result<(), DownloadFailure> {
        // HLS/DASH fragments merged with `-c copy` can remain fragmented MP4
        // (top-level `moof` boxes). Some players then show a wrong duration or
        // stall when seeking past the middle. Normalize to a regular faststart
        // MP4 before verification/promotion.
        if let Some(ffmpeg) = self.ffmpeg() {
            match tools::normalize_fragmented_mp4(
                canonical_temp,
                &ffmpeg,
                Duration::from_secs(self.inner.config.verify_timeout_secs.max(1)),
                token.clone(),
            )
            .await
            {
                Ok(true) => tracing::info!(
                    file = %canonical_temp.display(),
                    "remuxed fragmented mp4 to standard mp4"
                ),
                Ok(false) => {}
                Err(ToolRunError::Canceled) => return Err(DownloadFailure::Canceled),
                Err(error) => tracing::warn!(
                    ?error,
                    file = %canonical_temp.display(),
                    "mp4 remux skipped"
                ),
            }
        }

        self.persist_job_stage(&job.id, "verifying").await;
        self.publish("download");

        let mut verification_error: Option<String> = None;
        if let (Some(expected), Some(ffmpeg)) = (
            job.duration_secs.filter(|d| d.is_finite() && *d > 0.0),
            self.ffmpeg(),
        ) {
            match tools::scan_readable_duration(
                canonical_temp,
                &ffmpeg,
                Duration::from_secs(self.inner.config.verify_timeout_secs.max(1)),
                token.clone(),
            )
            .await
            {
                Err(ToolRunError::Canceled) => return Err(DownloadFailure::Canceled),
                Err(error) => {
                    tracing::warn!(?error, file = %canonical_temp.display(), "integrity scan skipped");
                }
                Ok(None) => {}
                Ok(Some(actual)) => {
                    let tolerance = (expected * 0.02).max(3.0);
                    if actual + tolerance < expected {
                        let missing = expected - actual;
                        verification_error = Some(format!(
                            "下载文件不完整：实际可读媒体约 {:.1} 秒（{}），解析时长 {:.1} 秒，缺少约 {:.1} 秒",
                            actual,
                            format_hms(actual),
                            expected,
                            missing
                        ));
                    }
                }
            }
        }

        // The file has been fully verified/decided; a cancellation accepted
        // before this point should not publish it under its final name.
        if token.is_cancelled() {
            return Err(DownloadFailure::Canceled);
        }
        let final_path = self
            .promote_download_file(canonical_temp, dir_abs, &job.output_stem)
            .await?;
        let rel = files::rel_from_final_path(&self.inner.root, &final_path).ok_or_else(|| {
            DownloadFailure::Failed("下载产物不在共享目录内，已拒绝归档".to_string())
        })?;
        let size = tokio::fs::metadata(&final_path)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        let (archive_status, archive_error) = match verification_error.as_deref() {
            Some(error) => ("error", Some(error)),
            None => ("done", None),
        };
        let archived = self
            .archive_job_retry(
                &job.id,
                archive_status,
                archive_error,
                Some(&rel),
                Some(size),
            )
            .await
            .map_err(|e| DownloadFailure::Failed(format!("归档下载结果失败：{e}")))?;
        if !archived {
            // A cancel request updated the row while we were finishing. Let
            // run_download archive it consistently as canceled.
            return Err(DownloadFailure::Canceled);
        }
        Ok(())
    }

    async fn run_fallback_download_inner(
        &self,
        job: &DownloadTask,
        token: &CancellationToken,
        engine: &str,
        dir_abs: &Path,
    ) -> Result<(), DownloadFailure> {
        let (program, label) = match engine {
            "lux" => (
                self.lux().ok_or_else(|| {
                    DownloadFailure::Failed(
                        "未找到 lux，请先安装 lux（如 scoop install lux / brew install lux）或配置 MERIDIAN_LUX"
                            .to_string(),
                    )
                })?,
                "lux",
            ),
            "you-get" => (
                self.you_get().ok_or_else(|| {
                    DownloadFailure::Failed(
                        "未找到 you-get，请先安装（pip install you-get）或配置 MERIDIAN_YOU_GET"
                            .to_string(),
                    )
                })?,
                "you-get",
            ),
            other => {
                return Err(DownloadFailure::Failed(format!(
                    "不支持的下载引擎：{other}"
                )))
            }
        };

        let temp_stem = Self::temp_stem(&job.id);
        let temp_dir = dir_abs.join(format!("{temp_stem}.dir"));
        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        tokio::fs::create_dir_all(&temp_dir)
            .await
            .map_err(|error| DownloadFailure::Failed(format!("无法创建临时下载目录：{error}")))?;

        let mut cmd = Command::new(&program);
        cmd.arg("-o").arg(&temp_dir).arg("-O").arg(&temp_stem);
        match engine {
            "lux" => {
                if !job.format_selector.trim().is_empty() {
                    cmd.arg("-f").arg(job.format_selector.trim());
                }
            }
            "you-get" => {
                cmd.arg("--no-caption");
                if !job.format_selector.trim().is_empty() {
                    cmd.arg("-F").arg(job.format_selector.trim());
                }
            }
            _ => {}
        }
        cmd.arg(&job.url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        tools::isolate_process_group(&mut cmd);
        tools::apply_tool_env(&mut cmd, &self.inner.config.tool_env);
        prepend_ffmpeg_to_path(&mut cmd, self.ffmpeg().as_deref());

        let mut child = cmd
            .spawn()
            .map_err(|error| DownloadFailure::Failed(format!("无法启动 {label}：{error}")))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| DownloadFailure::Failed(format!("无法读取 {label} 输出")))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| DownloadFailure::Failed(format!("无法读取 {label} 输出")))?;

        use std::sync::{Arc, Mutex as StdMutex};
        fn append_output(buf: &Arc<StdMutex<String>>, line: &str) {
            let Ok(mut guard) = buf.lock() else { return };
            guard.push_str(line);
            guard.push('\n');
            if guard.len() > 12_000 {
                let mut cut = guard.len() - 6_000;
                while cut < guard.len() && !guard.is_char_boundary(cut) {
                    cut += 1;
                }
                *guard = guard[cut..].to_string();
            }
        }
        let stdout_buf = Arc::new(StdMutex::new(String::new()));
        let stderr_buf = Arc::new(StdMutex::new(String::new()));
        let stdout_task = {
            let buf = stdout_buf.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    append_output(&buf, &line);
                }
            })
        };
        let stderr_task = {
            let buf = stderr_buf.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    append_output(&buf, &line);
                }
            })
        };

        self.persist_job_stage(&job.id, "downloading").await;
        self.publish("download");
        let mut last_persist = Instant::now() - Duration::from_secs(2);
        let exit_status: ExitStatus = loop {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    tools::kill_process_tree(&mut child).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
                    return Err(DownloadFailure::Canceled);
                }
                _ = self.inner.shutdown.cancelled() => {
                    tools::kill_process_tree(&mut child).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
                    return Err(DownloadFailure::Canceled);
                }
                _ = tokio::time::sleep(Duration::from_millis(200)) => {
                    match child.try_wait() {
                        Ok(Some(status)) => break status,
                        Ok(None) => {
                            if last_persist.elapsed() >= Duration::from_millis(400) {
                                let downloaded = directory_size(&temp_dir);
                                self.persist_job_progress(
                                    &job.id,
                                    "downloading",
                                    downloaded.max(job.downloaded_bytes),
                                    job.total_bytes,
                                    None,
                                    None,
                                )
                                .await;
                                last_persist = Instant::now();
                                self.publish("download");
                            }
                        }
                        Err(error) => {
                            return Err(DownloadFailure::Failed(format!(
                                "等待 {label} 失败：{error}"
                            )));
                        }
                    }
                }
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), stdout_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
        if token.is_cancelled() {
            return Err(DownloadFailure::Canceled);
        }
        if !exit_status.success() {
            let stderr_text = stderr_buf
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            let stdout_text = stdout_buf
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            let mut recent = std::collections::VecDeque::new();
            for line in stderr_text
                .lines()
                .chain(stdout_text.lines())
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .rev()
                .take(16)
            {
                recent.push_front(line.chars().take(500).collect());
            }
            let fallback = format!("{label} 退出码 {}", exit_status.code().unwrap_or(-1));
            return Err(DownloadFailure::Failed(pick_error(&recent, fallback)));
        }

        let found = largest_engine_output(&temp_dir).ok_or_else(|| {
            DownloadFailure::Failed("下载进程已结束，但未找到生成的媒体文件".to_string())
        })?;
        let canonical_temp = tokio::fs::canonicalize(&found)
            .await
            .map_err(|error| DownloadFailure::Failed(format!("无法访问下载产物：{error}")))?;
        if !canonical_temp.starts_with(dir_abs) || !canonical_temp.starts_with(&self.inner.root) {
            return Err(DownloadFailure::Failed(
                "下载产物位于保存目录之外，已拒绝归档".to_string(),
            ));
        }
        self.persist_job_stage(&job.id, "processing").await;
        self.publish("download");
        let result = self
            .finalize_downloaded_file(job, token, &canonical_temp, dir_abs)
            .await;
        if result.is_ok() {
            let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::CoreConfig;

    #[tokio::test]
    async fn claim_next_download_breaks_same_millisecond_ties_with_queue_seq() {
        let temp = tempfile::tempdir().unwrap();
        let mut config = CoreConfig::new(temp.path().join("share"), temp.path().join("data"));
        config.discover_tools = false;
        let svc = AppService::new(config).await.unwrap();
        let created_at = 1_700_000_000_000i64;
        // Same timestamp; ID order (`dl_aaaa` < `dl_zzzz`) is the opposite of submission order.
        for (id, seq) in [("dl_zzzz", 1i64), ("dl_aaaa", 2i64)] {
            sqlx::query(
                "INSERT INTO download_jobs(id, url, title, extractor, source_id, format_key, \
                 format_label, format_selector, download_dir, status, output_stem, created_at, \
                 updated_at, queue_seq) \
                 VALUES(?, 'https://example.com/v/x', 'Title', 'demo', 'x', 'best-mp4', 'Best', \
                 'best', 'Downloads', 'queued', 'Title [x]', ?, ?, ?)",
            )
            .bind(id)
            .bind(created_at)
            .bind(created_at)
            .bind(seq)
            .execute(svc.pool())
            .await
            .unwrap();
        }
        let first = svc.claim_next_download().await.unwrap().unwrap();
        assert_eq!(first.id, "dl_zzzz");
        let second = svc.claim_next_download().await.unwrap().unwrap();
        assert_eq!(second.id, "dl_aaaa");
        assert!(svc.claim_next_download().await.unwrap().is_none());
    }
}
