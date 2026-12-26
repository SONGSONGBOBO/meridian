//! Persistent queue transitions. Only a worker may finish an in-flight pause.
use super::{parse_diagnostics, workers::DownloadFailure};
use crate::{
    models::*,
    platform::db::{download_from_row, root_identity},
    AppService, CoreError,
};
use sqlx::Row;

impl AppService {
    pub async fn download_policy(&self) -> Result<DownloadPolicy, CoreError> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key='download_policy'")
                .fetch_optional(&self.inner.pool)
                .await?;
        Ok(raw
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default())
    }

    pub async fn save_download_policy(
        &self,
        policy: DownloadPolicy,
    ) -> Result<DownloadPolicy, CoreError> {
        if policy.max_retries > 20
            || policy.fragment_retries > 50
            || !(10..=120).contains(&policy.socket_timeout_secs)
            || policy.orphan_days > 3650
            || policy.retry_delays.iter().any(|v| !(1..=3600).contains(v))
        {
            return Err(CoreError::bad_request("下载恢复设置超出允许范围"));
        }
        let _guard = self.inner.download_control.lock().await;
        self.ensure_running()?;
        let mut tx = self.inner.pool.begin().await?;
        sqlx::query("INSERT INTO settings(key,value,updated_at) VALUES('download_policy',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
            .bind(serde_json::to_string(&policy)?).bind(now_ms()).execute(&mut *tx).await?;
        sqlx::query("UPDATE download_jobs SET status='interrupted',retry_at=NULL WHERE status='retry_wait' AND retry_count>?")
            .bind(policy.max_retries).execute(&mut *tx).await?;
        tx.commit().await?;
        self.publish("settings");
        self.publish("download");
        Ok(policy)
    }

    pub async fn control_download(
        &self,
        id: &str,
        action: &str,
    ) -> Result<DownloadTask, CoreError> {
        let _guard = self.inner.download_control.lock().await;
        self.ensure_running()?;
        let job = self
            .fetch_job(id)
            .await?
            .ok_or_else(|| CoreError::not_found("任务已结束"))?;
        let token = self.inner.download_cancels.lock().await.get(id).cloned();
        let status = job.status.as_str();
        match action {
            "pause"
                if matches!(
                    status,
                    "queued"
                        | "resuming"
                        | "downloading"
                        | "retry_wait"
                        | "processing"
                        | "verifying"
                ) =>
            {
                sqlx::query("UPDATE download_jobs SET status=?,retry_at=NULL,speed_bps=NULL,eta_secs=NULL,error=NULL,updated_at=? WHERE id=?")
                    .bind(if token.is_some(){"pausing"}else{"paused"}).bind(now_ms()).bind(id).execute(&self.inner.pool).await?;
                if let Some(t) = token {
                    t.cancel();
                }
            }
            "resume" | "restart"
                if token.is_none()
                    && (matches!(status, "paused" | "interrupted" | "retry_wait")
                        || (action == "restart" && status == "restart_required")) =>
            {
                let valid:bool=sqlx::query_scalar("SELECT transfer_root=(SELECT id FROM active_root) FROM download_jobs WHERE id=?")
                    .bind(id).fetch_one(&self.inner.pool).await?;
                if !valid {
                    return Err(CoreError::conflict("原共享目录不可用，请先恢复原目录"));
                }
                let restart = action == "restart";
                if restart {
                    self.remove_transfer(id).await?;
                }
                sqlx::query("UPDATE download_jobs SET status='queued',retry_count=0,retry_at=NULL,error=NULL,updated_at=?1,
                    downloaded_bytes=CASE WHEN ?2 THEN 0 ELSE downloaded_bytes END,total_bytes=CASE WHEN ?2 THEN NULL ELSE total_bytes END,
                    started_at=CASE WHEN ?2 THEN NULL ELSE started_at END WHERE id=?3")
                   .bind(now_ms()).bind(restart).bind(id).execute(&self.inner.pool).await?;
            }
            "remove"
                if token.is_none()
                    && matches!(
                        status,
                        "paused" | "interrupted" | "restart_required" | "retry_wait" | "queued"
                    ) =>
            {
                self.remove_transfer(id).await?;
                sqlx::query("DELETE FROM download_jobs WHERE id=?")
                    .bind(id)
                    .execute(&self.inner.pool)
                    .await?;
                self.publish("download");
                self.publish("parse");
                return Ok(job);
            }
            _ => return Err(CoreError::conflict("任务状态已变化，请刷新后重试")),
        }
        self.publish("download");
        self.inner.download_notify.notify_one();
        self.fetch_job(id)
            .await?
            .ok_or_else(|| CoreError::not_found("下载已结束"))
    }

    pub(super) async fn recover_transfers(&self) -> Result<(), CoreError> {
        let policy = self.download_policy().await?;
        let rows = sqlx::query("SELECT * FROM download_jobs WHERE transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root) ORDER BY queue_seq")
            .fetch_all(&self.inner.pool)
            .await?;
        let root = root_identity(&self.inner.root);
        for row in rows {
            let job = download_from_row(&row)?;
            let id = &job.id;
            let original: Option<String> = row.try_get("transfer_root")?;
            if job.status == "canceled" {
                self.archive_job(id, "canceled", Some("已取消"), None, None)
                    .await?;
                if original.as_ref() == Some(&root) {
                    self.discard_transfer(id).await;
                }
                continue;
            }
            if original.is_none() {
                self.archive_job(
                    id,
                    "error",
                    Some("服务重启，旧版任务缺少原目录记录，下载被中断，请重试"),
                    None,
                    None,
                )
                .await?;
                continue;
            }
            if let Some(rel) = row.try_get::<Option<String>, _>("publish_path")? {
                // A crash between publishing and archiving must not create a second file.
                let size: i64 = row.try_get("publish_size")?;
                let error: Option<String> = row.try_get("publish_error")?;
                if let Ok((_, path)) =
                    crate::modules::files::paths::resolve_existing(&self.inner.root, &rel)
                {
                    if std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() == size as u64)
                    {
                        self.archive_job(
                            id,
                            if error.is_some() { "error" } else { "done" },
                            error.as_deref(),
                            Some(&rel),
                            Some(size as u64),
                        )
                        .await?;
                        self.discard_transfer(id).await;
                        continue;
                    }
                }
                sqlx::query("UPDATE download_jobs SET publish_path=NULL WHERE id=?")
                    .bind(id)
                    .execute(&self.inner.pool)
                    .await?;
            }
            let status = match job.status.as_str() {
                "paused" | "pausing" => "paused",
                "restart_required" | "interrupted" => continue,
                _ if !policy.restore_on_launch => "interrupted",
                "retry_wait" if job.retry_count <= policy.max_retries => "retry_wait",
                "retry_wait" => "interrupted",
                _ => "queued",
            };
            let bytes = self.checkpoint_size(id).unwrap_or(job.downloaded_bytes);
            sqlx::query("UPDATE download_jobs SET status=?1,speed_bps=NULL,eta_secs=NULL,downloaded_bytes=?2,retry_at=CASE WHEN ?1='retry_wait' THEN retry_at END,updated_at=?3 WHERE id=?4")
                .bind(status).bind(bytes as i64).bind(now_ms()).bind(id).execute(&self.inner.pool).await?;
        }
        if policy.orphan_days > 0 {
            if let Err(err) = self.transfer_storage(Some(policy.orphan_days)).await {
                tracing::warn!(%err,"download cache unavailable");
            }
        }
        self.publish("download");
        Ok(())
    }

    pub(super) async fn finish_transfer(
        &self,
        id: &str,
        result: Result<(), DownloadFailure>,
    ) -> Result<(), CoreError> {
        let Some(job) = self.fetch_job(id).await? else {
            self.discard_transfer(id).await;
            return Ok(());
        };
        let policy = self.download_policy().await?;
        let mut bytes = self.checkpoint_size(id).unwrap_or(job.downloaded_bytes);
        let mut retry_at = None;
        let mut count = job.retry_count;
        let mut reason = None;
        let status = if job.status == "canceled" {
            self.archive_job_retry(id, "canceled", Some("已取消"), None, None)
                .await?;
            self.discard_transfer(id).await;
            return Ok(());
        } else if job.status == "pausing" {
            "paused"
        } else if self.inner.shutdown.is_cancelled() {
            if !policy.keep_on_exit {
                self.remove_transfer(id).await?;
                bytes = 0;
                "interrupted"
            } else {
                "queued"
            }
        } else if let Err(failure) = result {
            match failure {
                DownloadFailure::Canceled => "interrupted",
                DownloadFailure::Invalid(message) => {
                    reason = Some(message);
                    "restart_required"
                }
                DownloadFailure::Unavailable(message) => {
                    reason = Some(message);
                    "interrupted"
                }
                DownloadFailure::Failed(message) => {
                    let kind = parse_diagnostics::classify(&message);
                    let transient = parse_diagnostics::retryable(kind)
                        || message.contains("操作超时")
                        || message.contains("HTTP Error 500")
                        || message.contains("bytes read")
                        || (policy.refresh_expired
                            && (message.contains("HTTP Error 403")
                                || message.contains("URL expired")));
                    if transient && count < policy.max_retries {
                        let delay = policy.retry_delays[(count as usize).min(4)];
                        retry_at = Some(
                            now_ms()
                                + i64::from(if kind == "rate_limited" {
                                    delay.max(30)
                                } else {
                                    delay
                                }) * 1000,
                        );
                        count += 1;
                        reason = Some(message);
                        "retry_wait"
                    } else if bytes > 0 || transient {
                        reason = Some(message);
                        "interrupted"
                    } else {
                        self.archive_job_retry(id, "error", Some(&message), None, None)
                            .await?;
                        self.discard_transfer(id).await;
                        return Ok(());
                    }
                }
            }
        } else {
            return Ok(());
        };
        sqlx::query("UPDATE download_jobs SET status=?,error=?,retry_at=?,retry_count=?,speed_bps=NULL,eta_secs=NULL,downloaded_bytes=?,updated_at=? WHERE id=?")
            .bind(status).bind(reason).bind(retry_at).bind(count).bind(bytes as i64).bind(now_ms()).bind(id).execute(&self.inner.pool).await?;
        Ok(())
    }
}
