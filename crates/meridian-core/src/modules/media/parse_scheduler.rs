//! One scheduler controls all engine processes. Retry timers hold no worker slot.
use super::{
    parse as media,
    parse_diagnostics::{classify, retryable},
};
use crate::{
    models::*,
    platform::tools::{self, ToolRunError},
    AppService, CoreError,
};
use serde_json::Value;
use sqlx::{Row, Sqlite, Transaction};
use std::{collections::HashMap, path::Path, time::Duration};
use tokio::task::{Id, JoinSet};
use tokio_util::sync::CancellationToken;

pub(super) fn site_key(url: &str) -> String {
    let Ok(url) = url::Url::parse(url) else {
        return String::new();
    };
    match url.host() {
        Some(url::Host::Domain(name)) => {
            let host = name.trim_end_matches('.');
            psl::domain_str(host).unwrap_or(host).to_owned()
        }
        Some(ip) => ip.to_string(),
        None => String::new(),
    }
}

#[derive(Clone)]
struct Job {
    id: String,
    seq: i64,
    site: String,
    url: String,
    attempt: u32,
    deadline: Millis,
}

struct Failure {
    kind: &'static str,
    message: String,
}
impl Failure {
    fn timeout() -> Self {
        Self {
            kind: "process_timeout",
            message: "已达到整体解析时间上限".into(),
        }
    }
    fn canceled() -> Self {
        Self {
            kind: "canceled",
            message: "已取消".into(),
        }
    }
    fn from_message(message: String) -> Self {
        Self {
            kind: classify(&message),
            message: message.chars().take(600).collect(),
        }
    }
}

impl AppService {
    pub(super) async fn parse_scheduler_loop(self) {
        let mut running = HashMap::<Id, Job>::new();
        let mut tasks = JoinSet::new();
        loop {
            if self.inner.shutdown.is_cancelled() {
                break;
            }
            let delay = match self.fill_parse_slots(&mut tasks, &mut running).await {
                Ok(next) => next,
                Err(e) => {
                    tracing::error!(%e,"scheduling parses failed");
                    Duration::from_millis(500)
                }
            };
            tokio::select! {
                _=self.inner.shutdown.cancelled()=>break,
                _=self.inner.parse_notify.notified()=>{},
                _=tokio::time::sleep(delay)=>{},
                Some(joined)=tasks.join_next_with_id(), if !tasks.is_empty()=>{
                    let (task_id,problem)=match joined{
                        Ok((task_id,result))=>(task_id,result.err().map(|e|e.to_string())),
                        Err(e)=>(e.id(),Some(e.to_string()))
                    };
                    if let Some(job)=running.remove(&task_id){
                        self.inner.parse_cancels.lock().await.remove(&job.id);
                        if let Some(reason)=problem{
                            tracing::error!(%reason,parse_id=%job.id,"parse task failed");
                            if let Err(error)=self.fail_parse_task(&job).await{
                                tracing::error!(%error,"could not close failed parse");
                            }
                        }
                        self.publish("parse");
                    }
                }
            }
        }
        for token in self.inner.parse_cancels.lock().await.values() {
            token.cancel();
        }
        while tasks.join_next().await.is_some() {}
        self.inner.parse_cancels.lock().await.clear();
    }

    async fn fill_parse_slots(
        &self,
        tasks: &mut JoinSet<Result<(), CoreError>>,
        running: &mut HashMap<Id, Job>,
    ) -> Result<Duration, CoreError> {
        // Serialize claims with explicit cancel, manual retry and desktop handoff.
        // Handoff keeps the enqueue lock until this scheduler has stopped.
        // Shutdown must also interrupt a pending lock acquisition.
        let _guard = tokio::select! {
            biased;
            _=self.inner.shutdown.cancelled()=>return Ok(Duration::ZERO),
            guard=self.inner.enqueue_lock.lock()=>guard,
        };
        if self.inner.shutdown.is_cancelled() {
            return Ok(Duration::ZERO);
        }
        let candidates=sqlx::query("SELECT id,url,queue_seq,retry_at,deadline_at,attempt FROM parse_items
            WHERE archived_at IS NULL AND status IN ('queued','retry_wait') ORDER BY queue_seq,created_at,id")
            .fetch_all(&self.inner.pool).await?;
        if candidates.is_empty() {
            return Ok(Duration::from_secs(30));
        }
        let pauses = self.parse_pauses().await?;
        let mut next = now_ms() + 30_000;
        let mut changed = false;
        for row in candidates {
            let now = now_ms();
            let id: String = row.try_get("id")?;
            let seq: i64 = row.try_get("queue_seq")?;
            let deadline: Option<Millis> = row.try_get("deadline_at")?;
            if let Some(end) = deadline {
                if end <= now {
                    sqlx::query("UPDATE parse_items SET status='error',error_kind='process_timeout',error='等待重试时达到整体时间上限',
                        finished_at=?1,updated_at=?1,retry_at=NULL WHERE id=?2 AND queue_seq=?3 AND status='retry_wait'")
                        .bind(now).bind(&id).bind(seq).execute(&self.inner.pool).await?;
                    changed = true;
                    continue;
                }
                next = next.min(end);
            }
            let options = self.parser_options();
            let previous_attempts = row.try_get::<u32, _>("attempt")?;
            if deadline.is_some() && previous_attempts > options.parse_retries {
                sqlx::query(
                    "UPDATE parse_items SET status='error', retry_at=NULL,updated_at=?
                    WHERE id=? AND queue_seq=? AND status='retry_wait'",
                )
                .bind(now)
                .bind(&id)
                .bind(seq)
                .execute(&self.inner.pool)
                .await?;
                changed = true;
                continue;
            }
            if running.len() >= options.parse_concurrency {
                continue;
            }
            let url: String = row.try_get("url")?;
            let site = site_key(&url);
            let eligible = row
                .try_get::<Option<Millis>, _>("retry_at")?
                .unwrap_or(0)
                .max(*pauses.get(&site).unwrap_or(&0));
            if eligible > now {
                next = next.min(eligible);
                continue;
            }
            // A canceled process may still be draining; never reuse its token.
            if running.values().any(|j| j.id == id)
                || running.values().filter(|j| j.site == site).count()
                    >= options.parse_site_concurrency
            {
                continue;
            }
            let attempt = previous_attempts + 1;
            let deadline = deadline.unwrap_or(now + options.parse_timeout_secs as i64 * 1000);
            let claim=sqlx::query("UPDATE parse_items SET status='parsing', started_at=?1, updated_at=?1,finished_at=NULL, error=NULL,
                error_kind=NULL, retry_at=NULL, deadline_at=?2,attempt=?3,parse_engine=NULL
                WHERE id=?4 AND queue_seq=?5 AND archived_at IS NULL AND status IN ('queued','retry_wait')")
                .bind(now).bind(deadline).bind(attempt).bind(&id).bind(seq).execute(&self.inner.pool).await?;
            if claim.rows_affected() == 0 {
                continue;
            }
            let token = self.inner.shutdown.child_token();
            self.inner
                .parse_cancels
                .lock()
                .await
                .insert(id.clone(), token.clone());
            let job = Job {
                id,
                site,
                url,
                attempt,
                seq,
                deadline,
            };
            let this = self.clone();
            let item = job.clone();
            let task = tasks.spawn(async move { this.process_parse(&item, options, token).await });
            running.insert(task.id(), job);
            changed = true;
        }
        if changed {
            self.publish("parse");
        }
        Ok(Duration::from_millis((next - now_ms()).max(1) as u64))
    }

    pub(super) async fn parse_pauses(&self) -> Result<HashMap<String, Millis>, CoreError> {
        let rows: Vec<(String, i64)> =
            sqlx::query_as("SELECT site,until_ms FROM parse_site_pauses WHERE until_ms>?")
                .bind(now_ms())
                .fetch_all(&self.inner.pool)
                .await?;
        Ok(rows.into_iter().collect())
    }

    async fn fail_parse_task(&self, job: &Job) -> Result<(), CoreError> {
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = now_ms();
        sqlx::query("UPDATE parse_attempts SET status='error',error_kind='internal_error',error='解析任务异常中止',finished_at=? WHERE parse_id=? AND queue_seq=? AND finished_at IS NULL")
            .bind(now).bind(&job.id).bind(job.seq).execute(&mut *tx).await?;
        sqlx::query("UPDATE parse_items SET status='error', error_kind='internal_error',error='解析任务异常中止，请重试',finished_at=?1,updated_at=?1
            WHERE id=?2 AND queue_seq=?3 AND status='parsing'")
            .bind(now).bind(&job.id).bind(job.seq).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn begin_engine(&self, job: &Job, engine: &str) -> Result<Option<i64>, CoreError> {
        let version = {
            let t = self
                .inner
                .tool_info
                .read()
                .unwrap_or_else(|e| e.into_inner());
            match engine {
                "yt-dlp" => &t.yt_dlp,
                "lux" => &t.lux,
                _ => &t.you_get,
            }
            .version
            .clone()
        };
        let now = now_ms();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let changed=sqlx::query("UPDATE parse_items SET parse_engine=?,updated_at=? WHERE id=? AND queue_seq=? AND status='parsing'")
            .bind(engine).bind(now).bind(&job.id).bind(job.seq).execute(&mut *tx).await?;
        if changed.rows_affected() == 0 {
            return Ok(None);
        }
        let event=sqlx::query("INSERT INTO parse_attempts(parse_id,queue_seq,attempt,engine,version,status,started_at)
            VALUES(?,?,?,?,?,'parsing',?)").bind(&job.id).bind(job.seq).bind(job.attempt)
            .bind(engine).bind(version).bind(now).execute(&mut *tx).await?;
        tx.commit().await?;
        self.publish("parse");
        Ok(Some(event.last_insert_rowid()))
    }

    async fn extract(
        &self,
        job: &Job,
        engine: &str,
        program: Option<&Path>,
        options: ParseSettings,
        token: CancellationToken,
    ) -> Result<(Value, ParsedInfo), Failure> {
        if token.is_cancelled() {
            return Err(Failure::canceled());
        }
        let remaining = job.deadline - now_ms();
        if remaining <= 0 {
            return Err(Failure::timeout());
        }
        let Some(path) = program else {
            return Err(Failure::from_message(
                "未找到可用的解析引擎，请在媒体工具设置中检测 yt-dlp".into(),
            ));
        };
        let timeout = Duration::from_millis(remaining as u64);
        let env = &self.inner.config.tool_env;
        let raw = match engine {
            "yt-dlp" => {
                tools::run_ytdlp_parse(
                    &job.url,
                    path,
                    timeout,
                    token,
                    env,
                    &tools::yt_dlp_plugin_dirs(&self.inner.config),
                    options.parse_socket_timeout_secs,
                )
                .await
            }
            "lux" => tools::run_lux_parse(&job.url, path, timeout, token, env).await,
            _ => tools::run_youget_parse(&job.url, path, timeout, token, env).await,
        }
        .map_err(|error| match error {
            ToolRunError::Canceled => Failure::canceled(),
            ToolRunError::Timeout => Failure::timeout(),
            ToolRunError::Failed(text) => Failure::from_message(text),
        })?;
        let info = match engine {
            "yt-dlp" => media::parse_info_from_raw(&raw, &job.url),
            "lux" => media::parse_lux_info(&raw, &job.url),
            _ => media::parse_youget_info(&raw, &job.url),
        }
        .map_err(Failure::from_message)?;
        Ok((raw, info))
    }

    async fn process_parse(
        &self,
        job: &Job,
        options: ParseSettings,
        token: CancellationToken,
    ) -> Result<(), CoreError> {
        let mut engines = vec![
            ("yt-dlp", self.yt_dlp()),
            ("lux", self.lux()),
            ("you-get", self.you_get()),
        ];
        engines.retain(|(_, p)| p.is_some());
        if engines.is_empty() {
            engines.push(("yt-dlp", None));
        }
        for (index, (engine, path)) in engines.iter().enumerate() {
            let Some(event) = self.begin_engine(job, engine).await? else {
                return Ok(());
            };
            let mut result = self
                .extract(job, engine, path.as_deref(), options, token.clone())
                .await;
            if token.is_cancelled() {
                result = Err(Failure::canceled());
            } else if now_ms() >= job.deadline {
                result = Err(Failure::timeout());
            }
            let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
            let active:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM parse_items WHERE id=? AND queue_seq=? AND status='parsing' AND archived_at IS NULL)")
                .bind(&job.id).bind(job.seq).fetch_one(&mut *tx).await?;
            if !active {
                return Ok(());
            }
            let now = now_ms();
            let failure = result.as_ref().err();
            let status = match failure.map(|e| e.kind) {
                Some("canceled") => "canceled",
                Some(_) => "error",
                None => "ready",
            };
            sqlx::query("UPDATE parse_attempts SET status=?,error_kind=?,error=?,finished_at=? WHERE id=? AND finished_at IS NULL")
                .bind(status).bind(failure.map(|e|e.kind)).bind(failure.map(|e|&e.message)).bind(now).bind(event).execute(&mut *tx).await?;
            match result {
                Ok((raw, info)) => {
                    let video_id = Self::upsert_video(&mut tx, &raw, &info).await?;
                    sqlx::query("UPDATE parse_items SET status='ready', video_id=?,info_json=?,error=NULL,error_kind=NULL,
                        finished_at=?,updated_at=? WHERE id=? AND queue_seq=? AND status='parsing'")
                        .bind(video_id).bind(serde_json::to_string(&info)?).bind(now).bind(now)
                        .bind(&job.id).bind(job.seq).execute(&mut *tx).await?;
                    tx.commit().await?;
                    self.mark_library_scan_stale().await?;
                    self.publish("library");
                }
                Err(failure) => {
                    if index + 1 < engines.len()
                        && matches!(failure.kind, "unsupported_url" | "extractor_error")
                    {
                        tx.commit().await?;
                        continue;
                    }
                    self.finish_failure(&mut tx, job, failure, now).await?;
                    tx.commit().await?;
                }
            }
            break;
        }
        Ok(())
    }

    async fn finish_failure(
        &self,
        tx: &mut Transaction<'_, Sqlite>,
        job: &Job,
        failure: Failure,
        now: Millis,
    ) -> Result<(), CoreError> {
        let options = self.parser_options();
        let delay =
            options.parse_retry_delays_secs[(job.attempt as usize - 1).min(2)] as i64 * 1000;
        let mut next = now + delay;
        if failure.kind == "rate_limited" {
            next = next.max(now + 30_000);
            sqlx::query("DELETE FROM parse_site_pauses WHERE until_ms<=?")
                .bind(now)
                .execute(&mut **tx)
                .await?;
            sqlx::query("INSERT INTO parse_site_pauses(site,until_ms) VALUES(?,?) ON CONFLICT(site) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)")
                .bind(&job.site).bind(next).execute(&mut **tx).await?;
        }
        let retry =
            retryable(failure.kind) && job.attempt <= options.parse_retries && next < job.deadline;
        let status = if retry {
            "retry_wait"
        } else if failure.kind == "canceled" {
            "canceled"
        } else {
            "error"
        };
        sqlx::query("UPDATE parse_items SET status=?,error_kind=?,error=?,retry_at=?,finished_at=?,updated_at=?
            WHERE id=? AND queue_seq=? AND status='parsing'")
            .bind(status).bind(failure.kind).bind(&failure.message).bind(retry.then_some(next)).bind(now).bind(now)
            .bind(&job.id).bind(job.seq).execute(&mut **tx).await?;
        Ok(())
    }

    async fn upsert_video(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        raw: &Value,
        info: &ParsedInfo,
    ) -> Result<i64, CoreError> {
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
        .fetch_one(&mut **tx)
        .await?;
        Ok(video_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn shutdown_while_waiting_for_enqueue_lock_completes() {
        let temp = tempfile::tempdir().unwrap();
        let mut config =
            crate::CoreConfig::new(temp.path().join("root"), temp.path().join("state"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        let _guard = service.inner.enqueue_lock.lock().await;
        service.start_background().await.unwrap();
        tokio::task::yield_now().await;
        tokio::time::timeout(Duration::from_secs(2), service.shutdown())
            .await
            .expect("handoff must not await its own lock");
    }
}
