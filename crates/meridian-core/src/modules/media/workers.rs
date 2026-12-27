use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::paths as files;
use crate::modules::media::{downloads, parse as media};
use crate::platform::db::download_from_row;
use crate::platform::tools::{self, ToolRunError};
use crate::service::AppService;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

pub(super) enum DownloadFailure {
    Unavailable(String),
    Invalid(String),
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
        sqlx::query("UPDATE parse_attempts SET status='error',error_kind='interrupted',error='服务重启，解析被中断',finished_at=? WHERE finished_at IS NULL").bind(now).execute(&self.inner.pool).await?;
        let repaired = sqlx::query(
            "UPDATE parse_items SET status = 'error', error_kind='interrupted', error = ?, finished_at = ?, updated_at = ? \
             WHERE archived_at IS NULL AND status = 'parsing'",
        )
        .bind("服务重启，解析被中断，请点击重试")
        .bind(now)
        .bind(now)
        .execute(&self.inner.pool)
        .await?;
        self.recover_transfers().await?;
        if repaired.rows_affected() > 0 {
            self.publish("parse");
            self.publish("history");
            self.publish("download");
        }
        Ok(())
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
                let _guard = self.inner.download_control.lock().await;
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
            // notify_one stores a permit if an enqueue raced this query.
            // Sleep until the next retry instead of issuing an UPDATE every 400 ms.
            let delay = if tasks.len() < max {
                match sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT MIN(retry_at) FROM download_jobs WHERE status='retry_wait' AND (transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root))"
                ).fetch_one(&self.inner.pool).await {
                    Ok(Some(at)) => Duration::from_millis(at.saturating_sub(now_ms()).clamp(10, 30_000) as u64),
                    Ok(None) => Duration::from_secs(30),
                    Err(_) => Duration::from_secs(1),
                }
            } else {
                Duration::from_secs(30)
            };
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
                _ = tokio::time::sleep(delay) => {}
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
            "UPDATE download_jobs SET status = CASE WHEN downloaded_bytes>0 THEN 'resuming' ELSE 'downloading' END, retry_at=NULL, started_at = COALESCE(started_at, ?1), \
             updated_at = ?1, error = NULL \
             WHERE id = (SELECT id FROM download_jobs WHERE (status = 'queued' OR (status = 'retry_wait' AND retry_at<=?1)) AND (transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root)) \
                         ORDER BY queue_seq ASC, created_at ASC, id ASC LIMIT 1) \
             AND status IN ('queued','retry_wait') RETURNING id",
        )
        .bind(now)
        .fetch_optional(&self.inner.pool)
        .await?;
        let Some(id) = id else { return Ok(None) };
        self.fetch_job(&id).await
    }

    pub(super) async fn persist_job_progress(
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
             eta_secs = ?, updated_at = ? WHERE id = ? AND status IN ('resuming','downloading','processing','verifying')",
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
             WHERE id = ? AND status IN ('resuming','downloading','processing','verifying')",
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
        if task.replace_path.is_some() {
            task.replacement_note = Some(
                if status == "done" {
                    "替换未完成，请检查旧文件"
                } else {
                    "旧文件已保留"
                }
                .into(),
            );
        }
        downloads::insert_history_tx(&mut tx, &task).await?;
        sqlx::query("DELETE FROM download_jobs WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if status == "done" {
            if let (Some(video_id), Some(rel)) = (task.video_id, file_rel) {
                Self::link_media_file(&mut tx, video_id, rel, now).await?;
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
    pub(super) async fn archive_job_retry(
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

    /// Move the fully downloaded temporary output to its public file name.
    /// Never overwrites an existing file: confirmed duplicates and retries are
    /// preserved side by side using a ` (2)`, ` (3)` suffix when necessary.
    async fn promote_download_file(
        &self,
        temp_path: &Path,
        dir_abs: &Path,
        job: &DownloadTask,
        verification_error: Option<&str>,
    ) -> Result<PathBuf, DownloadFailure> {
        // Preserve the selected file’s custom name across format changes, too.
        let output_stem = job
            .replace_path
            .as_deref()
            .filter(|_| verification_error.is_none())
            .and_then(|rel| Path::new(rel).file_stem())
            .and_then(|stem| stem.to_str())
            .unwrap_or(&job.output_stem);
        let size = tokio::fs::metadata(temp_path)
            .await
            .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?
            .len();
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
            let candidate = dir_abs.join(&file_name);
            if tokio::fs::symlink_metadata(&candidate).await.is_ok() {
                continue;
            }
            let rel = if job.download_dir.is_empty() {
                file_name.clone()
            } else {
                format!("{}/{}", job.download_dir, file_name)
            };
            sqlx::query(
                "UPDATE download_jobs SET publish_path=?,publish_size=?,publish_error=? WHERE id=?",
            )
            .bind(rel)
            .bind(size as i64)
            .bind(verification_error)
            .bind(&job.id)
            .execute(&self.inner.pool)
            .await
            .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?;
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
        let result = self.run_download_inner(&job, &token).await;
        let _guard = self.inner.download_control.lock().await;
        if let Err(error) = self.finish_transfer(&id, result).await {
            tracing::error!(%id,%error,"failed to persist download state");
        }
        self.inner.download_cancels.lock().await.remove(&id);
        self.publish("download");
        self.publish("history");
        self.publish("parse");
        self.inner.download_notify.notify_one();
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
                if canonical.parent() == Some(dir_abs)
                    && canonical.file_stem().is_some_and(|s| s == stem)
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
            if !rest.starts_with('.') || rest[1..].contains('.') || rest.contains("-Frag") {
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
                if canonical.parent() == Some(dir_abs) {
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
            .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?;
        let dir_abs = if dir_norm.is_empty() {
            self.inner.root.clone()
        } else {
            std::fs::canonicalize(self.inner.root.join(&dir_norm))
                .map_err(|e| DownloadFailure::Unavailable(format!("无法访问保存目录：{e}")))?
        };
        let stage = self
            .transfer_dir(&job.id, true)
            .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?
            .ok_or_else(|| DownloadFailure::Unavailable("暂存目录不可用".into()))?;
        // Only a successful downloader exit creates this marker. Verification
        // can then resume offline, even if the original page is unavailable.
        let ready = stage.join(".ready");
        if let Ok(name) = std::fs::read_to_string(&ready) {
            let candidate = stage.join(&name);
            if candidate.parent() == Some(stage.as_path())
                && candidate
                    .file_stem()
                    .is_some_and(|s| s == Self::temp_stem(&job.id).as_str())
                && std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file() && m.len() > 0)
                && std::fs::canonicalize(&candidate).is_ok_and(|p| p == candidate)
            {
                return self
                    .finalize_downloaded_file(job, token, &candidate, &dir_abs)
                    .await;
            }
            return Err(DownloadFailure::Invalid(
                "待校验文件已移动或丢失，请从头下载".into(),
            ));
        }
        if engine != "yt-dlp" {
            return self
                .run_fallback_download_inner(job, token, engine, &dir_abs, &stage)
                .await;
        }
        let yt_dlp = self.yt_dlp().ok_or_else(|| {
            DownloadFailure::Failed("未找到 yt-dlp，请先安装或配置 MERIDIAN_YTDLP".to_string())
        })?;
        let policy = self
            .download_policy()
            .await
            .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?;
        let metadata = self
            .prepare_transfer(job, &stage, &policy, &yt_dlp, token)
            .await?;
        if token.is_cancelled() {
            return Err(DownloadFailure::Canceled);
        }
        self.persist_job_stage(&job.id, "downloading").await;
        let temp_stem = Self::temp_stem(&job.id);
        let template = format!("{}.%(ext)s", media::escape_output_template(&temp_stem));

        let mut cmd = Command::new(&yt_dlp);
        cmd.args([
            "--ignore-config","--continue","--part","--downloader","dash,m3u8:native","--retries","0","--extractor-retries","0",
            "--newline",
            "--no-playlist",
            "--no-warnings",
            "--no-color",
            "--socket-timeout",
            &policy.socket_timeout_secs.to_string(),
            "--fragment-retries",
            &policy.fragment_retries.to_string(),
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
            .arg(&stage)
            .arg("-o")
            .arg(&template);
        if let Some(ext) = job.merge_ext.as_deref().filter(|e| !e.is_empty()) {
            cmd.arg("--merge-output-format").arg(ext);
        }
        cmd.args(["--load-info-json", "-"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        tools::isolate_process_group(&mut cmd);
        tools::apply_tool_env(&mut cmd, &self.inner.config.tool_env);
        prepend_ffmpeg_to_path(&mut cmd, self.ffmpeg().as_deref());

        let mut child = cmd
            .spawn()
            .map_err(|e| DownloadFailure::Failed(format!("无法启动 yt-dlp：{e}")))?;
        #[cfg(windows)]
        let _process_tree = tools::hold_process_tree(&child)
            .map_err(|e| DownloadFailure::Unavailable(format!("无法托管下载进程：{e}")))?;
        let mut input = child.stdin.take().expect("piped yt-dlp input");
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = input.write_all(&metadata).await;
        });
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
            .locate_final_file(final_hint, &stage, &temp_stem)
            .await
            .ok_or_else(|| {
                DownloadFailure::Failed("下载进程已结束，但未找到生成的媒体文件".to_string())
            })?;

        if let Some(name) = canonical_temp.file_name().and_then(|s| s.to_str()) {
            tokio::fs::write(ready, name)
                .await
                .map_err(|e| DownloadFailure::Unavailable(e.to_string()))?;
        }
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

        let verify = self
            .download_policy()
            .await
            .map(|p| p.verify_integrity)
            .unwrap_or(true);
        let replacing = job.replace_path.is_some();
        let mut verification_error: Option<String> = None;
        if replacing
            && !tokio::fs::metadata(canonical_temp)
                .await
                .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        {
            return Err(DownloadFailure::Failed("新文件为空，已保留原文件".into()));
        }
        if let (Some(expected), Some(ffmpeg)) = (
            job.duration_secs
                .filter(|d| (verify || replacing) && d.is_finite() && *d > 0.0)
                .or_else(|| replacing.then_some(0.0)),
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
                Ok(None) | Err(_) if replacing => {
                    verification_error = Some("无法确认新文件可读，已保留原文件".into());
                }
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

        let _files = self.inner.file_mutations.lock().await;
        let _guard = self.inner.download_control.lock().await;
        // The file has been fully verified/decided; a cancellation accepted
        // before this point should not publish it under its final name.
        if token.is_cancelled() || self.inner.shutdown.is_cancelled() {
            return Err(DownloadFailure::Canceled);
        }
        let final_path = self
            .promote_download_file(canonical_temp, dir_abs, job, verification_error.as_deref())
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
        let new_version = if replacing && verification_error.is_none() {
            super::duplicate_actions::file_version(&final_path).ok()
        } else {
            None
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
        if replacing && archive_status == "done" {
            let note = match new_version {
                Some(version) => match self.complete_replacement(job, &rel, &version).await {
                    Ok(()) => "已替换旧文件".to_string(),
                    Err(err) => {
                        tracing::warn!(%err,job_id=%job.id,"did not complete replacement");
                        "新文件已保存，旧文件已变化或无法删除，请检查原路径".to_string()
                    }
                },
                None => "新文件已保存，但无法确认文件身份，已保留旧文件".to_string(),
            };
            if let Err(err) =
                sqlx::query("UPDATE download_history SET replacement_note=? WHERE id=?")
                    .bind(note)
                    .bind(&job.id)
                    .execute(&self.inner.pool)
                    .await
            {
                tracing::warn!(%err,"failed to record replacement outcome");
            }
            let _ = self.mark_library_scan_stale().await;
            for bucket in ["history", "files", "library"] {
                self.publish(bucket);
            }
        }
        Ok(())
    }

    async fn run_fallback_download_inner(
        &self,
        job: &DownloadTask,
        token: &CancellationToken,
        engine: &str,
        dir_abs: &Path,
        stage: &Path,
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
        let temp_dir = stage.join(format!("{temp_stem}.dir"));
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
        #[cfg(windows)]
        let _process_tree = tools::hold_process_tree(&child)
            .map_err(|e| DownloadFailure::Unavailable(format!("无法托管下载进程：{e}")))?;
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
        if !canonical_temp.starts_with(&temp_dir) || !canonical_temp.starts_with(&self.inner.root) {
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
