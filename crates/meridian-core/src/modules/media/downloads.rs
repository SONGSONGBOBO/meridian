//! Parse and download queue operations, history and related persistence helpers.

use crate::error::CoreError;
use crate::models::*;
use crate::modules::files::paths as files;
use crate::modules::media::duplicates::{self, MediaIdentity};
use crate::modules::media::parse as media;
use crate::platform::db::{download_from_row, DOWNLOAD_COLUMNS};
use crate::service::AppService;
use sqlx::sqlite::Sqlite;
use sqlx::{QueryBuilder, Row, Transaction};
use std::collections::HashSet;

fn parse_item_from_row(
    row: &sqlx::sqlite::SqliteRow,
    position: Option<u32>,
) -> Result<ParseItem, sqlx::Error> {
    let info_json: Option<String> = row.try_get("info_json")?;
    let info = info_json.and_then(|s| serde_json::from_str::<ParsedInfo>(&s).ok());
    let url: String = row.try_get("url")?;
    Ok(ParseItem {
        site: super::parse_scheduler::site_key(&url),
        attempt: row.try_get("attempt")?,
        retry_at: row.try_get("retry_at")?,
        site_paused_until: None,
        error_kind: row.try_get("error_kind")?,
        parse_engine: row.try_get("parse_engine")?,
        deadline_at: row.try_get("deadline_at")?,
        id: row.try_get("id")?,
        url,
        status: row.try_get("status")?,
        error: row.try_get("error")?,
        video_id: row.try_get("video_id")?,
        queue_seq: row.try_get("queue_seq")?,
        position,
        created_at: row.try_get("created_at")?,
        started_at: row.try_get("started_at")?,
        finished_at: row.try_get("finished_at")?,
        updated_at: row.try_get("updated_at")?,
        info,
    })
}

const ACTIVE_PARSE_COLUMNS: &str = "id, url, status, error, video_id, info_json, queue_seq, attempt, retry_at, error_kind, parse_engine, deadline_at, \
    created_at, started_at, finished_at, updated_at";

fn bind_task_builder(
    mut qb: QueryBuilder<'static, Sqlite>,
    job: &DownloadTask,
) -> QueryBuilder<'static, Sqlite> {
    qb.push_bind(job.id.clone())
        .push(",")
        .push_bind(job.parse_id.clone())
        .push(",")
        .push_bind(job.video_id)
        .push(",")
        .push_bind(job.url.clone())
        .push(",")
        .push_bind(job.title.clone())
        .push(",")
        .push_bind(job.uploader.clone())
        .push(",")
        .push_bind(job.extractor.clone())
        .push(",")
        .push_bind(job.source_id.clone())
        .push(",")
        .push_bind(job.thumbnail_url.clone())
        .push(",")
        .push_bind(job.duration_secs)
        .push(",")
        .push_bind(job.format_key.clone())
        .push(",")
        .push_bind(job.format_label.clone())
        .push(",")
        .push_bind(job.format_selector.clone())
        .push(",")
        .push_bind(job.merge_ext.clone())
        .push(",")
        .push_bind(job.engine.clone())
        .push(",")
        .push_bind(job.download_dir.clone())
        .push(",")
        .push_bind(job.status.clone())
        .push(",")
        .push_bind(job.error.clone())
        .push(",")
        .push_bind(job.downloaded_bytes as i64)
        .push(",")
        .push_bind(job.total_bytes.map(|v| v as i64))
        .push(",")
        .push_bind(job.speed_bps)
        .push(",")
        .push_bind(job.eta_secs.map(|v| v as i64))
        .push(",")
        .push_bind(job.fragment_threads as i64)
        .push(",")
        .push_bind(job.output_stem.clone())
        .push(",")
        .push_bind(job.page_url.clone())
        .push(",")
        .push_bind(job.file_name.clone())
        .push(",")
        .push_bind(job.file_rel.clone())
        .push(",")
        .push_bind(job.file_size.map(|v| v as i64))
        .push(",")
        .push_bind(job.created_at)
        .push(",")
        .push_bind(job.started_at)
        .push(",")
        .push_bind(job.updated_at)
        .push(",")
        .push_bind(job.finished_at)
        .push(",")
        .push_bind(job.archived_at)
        .push(",")
        .push_bind(job.retry_count)
        .push(",")
        .push_bind(job.retry_at)
        .push(",")
        .push_bind(job.replace_path.clone())
        .push(",")
        .push_bind(job.replace_version.clone())
        .push(",")
        .push_bind(job.replacement_note.clone());
    qb
}

fn insert_task_query(table: &'static str, job: &DownloadTask) -> QueryBuilder<'static, Sqlite> {
    let mut qb = QueryBuilder::new(format!("INSERT INTO {table} ("));
    qb.push(DOWNLOAD_COLUMNS).push(") VALUES (");
    let qb = bind_task_builder(qb, job);
    let mut qb = qb;
    qb.push(")");
    qb
}

pub(crate) async fn insert_job_tx(
    tx: &mut Transaction<'_, Sqlite>,
    job: &DownloadTask,
    queue_seq: i64,
) -> Result<(), sqlx::Error> {
    let mut qb = QueryBuilder::new("INSERT INTO download_jobs (");
    qb.push(DOWNLOAD_COLUMNS)
        .push(", queue_seq, transfer_root) VALUES (");
    let qb = bind_task_builder(qb, job);
    let mut qb = qb;
    qb.push(",")
        .push_bind(queue_seq)
        .push(", (SELECT id FROM active_root))");
    qb.build().execute(&mut **tx).await?;
    Ok(())
}

pub(crate) async fn insert_history_tx(
    tx: &mut Transaction<'_, Sqlite>,
    job: &DownloadTask,
) -> Result<(), sqlx::Error> {
    insert_task_query("download_history", job)
        .build()
        .execute(&mut **tx)
        .await?;
    Ok(())
}

struct NewDownloadJob<'a> {
    id: String,
    url: &'a str,
    info: &'a ParsedInfo,
    parse_id: Option<String>,
    video_id: Option<i64>,
    format: &'a media::SelectedFormat,
    download_dir: &'a str,
    fragment_threads: u32,
    now: i64,
}

fn task_from_bytes(job: NewDownloadJob<'_>) -> DownloadTask {
    let NewDownloadJob {
        id,
        url,
        info,
        parse_id,
        video_id,
        format,
        download_dir,
        fragment_threads,
        now,
    } = job;
    DownloadTask {
        id,
        parse_id,
        video_id,
        url: url.to_string(),
        title: info.title.clone(),
        uploader: info.uploader.clone(),
        extractor: info.extractor.clone(),
        source_id: info.source_id.clone(),
        thumbnail_url: info.thumbnail_url.clone(),
        duration_secs: info.duration_secs,
        format_key: format.key.clone(),
        format_label: format.label.clone(),
        format_selector: format.selector.clone(),
        merge_ext: format.merge_ext.clone(),
        engine: if info.engine.trim().is_empty() {
            crate::models::default_engine()
        } else {
            info.engine.clone()
        },
        download_dir: download_dir.to_string(),
        status: "queued".to_string(),
        error: None,
        downloaded_bytes: 0,
        total_bytes: None,
        speed_bps: None,
        eta_secs: None,
        fragment_threads,
        output_stem: info.suggested_stem.clone(),
        page_url: Some(info.webpage_url.clone()),
        file_name: None,
        file_rel: None,
        file_size: None,
        created_at: now,
        started_at: None,
        updated_at: now,
        finished_at: None,
        archived_at: None,
        retry_count: 0,
        retry_at: None,
        replace_path: None,
        replace_version: None,
        replacement_note: None,
    }
}

impl AppService {
    fn engine_available(&self, engine: &str) -> bool {
        match engine.trim().to_ascii_lowercase().as_str() {
            "lux" => self.lux().is_some(),
            "you-get" => self.you_get().is_some(),
            _ => self.yt_dlp().is_some(),
        }
    }

    fn engine_missing_message(engine: &str) -> String {
        match engine.trim().to_ascii_lowercase().as_str() {
            "lux" => "未找到 lux，请先安装 lux（如 scoop install lux / brew install lux）或配置 MERIDIAN_LUX".to_string(),
            "you-get" => "未找到 you-get，请先安装（pip install you-get）或配置 MERIDIAN_YOU_GET".to_string(),
            _ => "未找到 yt-dlp，请先安装或配置 MERIDIAN_YTDLP".to_string(),
        }
    }

    // ------------------------------------------------------------------
    // Parse queue
    // ------------------------------------------------------------------

    pub(crate) async fn fetch_active_parse_item(
        &self,
        id: &str,
    ) -> Result<Option<ParseItem>, CoreError> {
        let sql = format!(
            "SELECT {ACTIVE_PARSE_COLUMNS} FROM parse_items WHERE id = ? AND archived_at IS NULL"
        );
        let row = sqlx::query(&sql)
            .bind(id)
            .fetch_optional(&self.inner.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(parse_item_from_row(&row, None)?)),
            None => Ok(None),
        }
    }

    /// Fetch a parse item regardless of whether it has been archived. Read-only
    /// checks (such as duplicate previews) may still inspect an archived row
    /// while the UI is transitioning after a successful download start.
    async fn fetch_parse_item_any(&self, id: &str) -> Result<Option<ParseItem>, CoreError> {
        let sql = format!("SELECT {ACTIVE_PARSE_COLUMNS} FROM parse_items WHERE id = ?");
        let row = sqlx::query(&sql)
            .bind(id)
            .fetch_optional(&self.inner.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(parse_item_from_row(&row, None)?)),
            None => Ok(None),
        }
    }

    fn sort_parse_items(items: &mut [ParseItem]) {
        fn group(status: &str) -> u8 {
            match status {
                "parsing" => 0,
                "queued" => 1,
                "retry_wait" => 2,
                _ => 3,
            }
        }
        items.sort_by(|a, b| {
            let ga = group(&a.status);
            let gb = group(&b.status);
            ga.cmp(&gb).then_with(|| match ga {
                0 => a
                    .started_at
                    .unwrap_or(a.created_at)
                    .cmp(&b.started_at.unwrap_or(b.created_at))
                    .then_with(|| a.queue_seq.cmp(&b.queue_seq)),
                1 => a.queue_seq.cmp(&b.queue_seq),
                2 => a.retry_at.cmp(&b.retry_at),
                _ => b
                    .finished_at
                    .unwrap_or(b.updated_at)
                    .cmp(&a.finished_at.unwrap_or(a.updated_at))
                    .then_with(|| b.updated_at.cmp(&a.updated_at))
                    .then_with(|| a.id.cmp(&b.id)),
            })
        });
        let mut position = 0u32;
        for item in items.iter_mut() {
            if item.status == "queued" {
                position += 1;
                item.position = Some(position);
            } else {
                item.position = None;
            }
        }
    }

    pub async fn list_parse_items(&self) -> Result<ParseList, CoreError> {
        let sql =
            format!("SELECT {ACTIVE_PARSE_COLUMNS} FROM parse_items WHERE archived_at IS NULL");
        let rows = sqlx::query(&sql).fetch_all(&self.inner.pool).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(parse_item_from_row(&row, None)?);
        }
        let pauses = self.parse_pauses().await?;
        for item in &mut items {
            item.site_paused_until = pauses.get(&item.site).copied();
        }
        Self::sort_parse_items(&mut items);
        let mut counts = ParseCounts {
            retry_wait: 0,
            failed: 0,
            parsing: 0,
            queued: 0,
            ready: 0,
            ended: 0,
        };
        for item in &items {
            match item.status.as_str() {
                "parsing" => counts.parsing += 1,
                "queued" => counts.queued += 1,
                "retry_wait" => counts.retry_wait += 1,
                "error" => {
                    counts.ended += 1;
                    counts.failed += 1;
                }
                "ready" => counts.ready += 1,
                _ => counts.ended += 1,
            }
        }
        Ok(ParseList { items, counts })
    }

    fn validate_url(raw: &str) -> Result<String, CoreError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(CoreError::bad_request("请输入视频链接"));
        }
        if trimmed.len() > 4096 {
            return Err(CoreError::bad_request("链接过长"));
        }
        let parsed = url::Url::parse(trimmed).map_err(|_| {
            CoreError::bad_request(format!(
                "链接格式不正确：{}",
                trimmed.chars().take(80).collect::<String>()
            ))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(CoreError::bad_request("仅支持 http/https 链接"));
        }
        if parsed.host_str().is_none() {
            return Err(CoreError::bad_request("链接缺少有效的主机名"));
        }
        Ok(trimmed.to_string())
    }

    pub async fn enqueue_parses(&self, urls: &[String]) -> Result<Vec<ParseItem>, CoreError> {
        if urls.len() > 30 {
            return Err(CoreError::bad_request("一次最多提交 30 条链接"));
        }
        let mut cleaned: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for raw in urls {
            let url = Self::validate_url(raw)?;
            if seen.insert(url.clone()) {
                cleaned.push(url);
            }
        }
        if cleaned.is_empty() {
            return Err(CoreError::bad_request("请粘贴至少一个视频链接"));
        }

        let _guard = self.inner.enqueue_lock.lock().await;
        self.ensure_running()?;
        let mut ids: Vec<String> = Vec::new();
        let mut changed = false;
        let now = now_ms();
        for url in &cleaned {
            let existing = sqlx::query(
                "SELECT id, status FROM parse_items WHERE url = ? AND archived_at IS NULL \
                 ORDER BY created_at DESC, id DESC LIMIT 1",
            )
            .bind(url)
            .fetch_optional(&self.inner.pool)
            .await?;
            if let Some(row) = existing {
                let id: String = row.try_get("id")?;
                let status: String = row.try_get("status")?;
                if matches!(
                    status.as_str(),
                    "queued" | "parsing" | "retry_wait" | "ready"
                ) {
                    ids.push(id);
                    continue;
                }
                // Failed or canceled links are requeued at the tail.
                let seq = self.next_queue_seq();
                sqlx::query(
                    "UPDATE parse_items SET status = 'queued', error = NULL, error_kind=NULL, retry_at=NULL, attempt=0, deadline_at=NULL, parse_engine=NULL, video_id = NULL, \
                     info_json = NULL, queue_seq = ?, started_at = NULL, finished_at = NULL, \
                     updated_at = ? WHERE id = ? AND archived_at IS NULL",
                )
                .bind(seq)
                .bind(now)
                .bind(&id)
                .execute(&self.inner.pool)
                .await?;
                ids.push(id);
                changed = true;
                continue;
            }
            let id = format!("par_{}", uuid::Uuid::new_v4().simple());
            let seq = self.next_queue_seq();
            sqlx::query(
                "INSERT INTO parse_items(id, url, status, queue_seq, created_at, updated_at) \
                 VALUES(?, ?, 'queued', ?, ?, ?)",
            )
            .bind(&id)
            .bind(url)
            .bind(seq)
            .bind(now)
            .bind(now)
            .execute(&self.inner.pool)
            .await?;
            ids.push(id);
            changed = true;
        }
        if changed {
            self.inner.parse_notify.notify_one();
            self.publish("parse");
        }
        let mut items = Vec::new();
        for id in ids {
            if let Some(item) = self.fetch_active_parse_item(&id).await? {
                items.push(item);
            }
        }
        Ok(items)
    }

    pub async fn retry_parse(&self, id: &str) -> Result<ParseItem, CoreError> {
        let _guard = self.inner.enqueue_lock.lock().await;
        self.ensure_running()?;
        let mut item = self
            .fetch_active_parse_item(id)
            .await?
            .ok_or_else(|| CoreError::not_found("解析任务不存在或已进入历史"))?;
        if !matches!(item.status.as_str(), "error" | "canceled" | "retry_wait") {
            return Err(CoreError::conflict("当前状态无需重试解析"));
        }
        let now = now_ms();
        let seq = self.next_queue_seq();
        sqlx::query(
            "UPDATE parse_items SET status = 'queued', error = NULL, error_kind=NULL, retry_at=NULL, attempt=0, deadline_at=NULL, parse_engine=NULL, video_id = NULL, info_json = NULL, \
             queue_seq = ?, started_at = NULL, finished_at = NULL, updated_at = ? \
             WHERE id = ? AND archived_at IS NULL",
        )
        .bind(seq)
        .bind(now)
        .bind(id)
        .execute(&self.inner.pool)
        .await?;
        self.inner.parse_notify.notify_one();
        self.publish("parse");
        item.attempt = 0;
        item.deadline_at = None;
        item.retry_at = None;
        item.error_kind = None;
        item.parse_engine = None;
        item.status = "queued".to_string();
        item.error = None;
        item.video_id = None;
        item.queue_seq = seq;
        item.position = None;
        item.started_at = None;
        item.finished_at = None;
        item.updated_at = now;
        item.info = None;
        Ok(item)
    }

    pub async fn cancel_parse(&self, id: &str) -> Result<ParseItem, CoreError> {
        let _guard = self.inner.enqueue_lock.lock().await;
        self.ensure_running()?;
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let now = now_ms();
        let updated=sqlx::query("UPDATE parse_items SET status='canceled', error=NULL,error_kind=NULL,retry_at=NULL,finished_at=?1,updated_at=?1
            WHERE id=?2 AND archived_at IS NULL AND status IN ('queued','parsing','retry_wait')")
            .bind(now).bind(id).execute(&mut *tx).await?;
        if updated.rows_affected() == 0 {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM parse_items WHERE id=? AND archived_at IS NULL)",
            )
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
            return Err(if exists {
                CoreError::bad_request("仅排队、解析或等待重试中的任务可以取消")
            } else {
                CoreError::not_found("解析任务不存在或已进入历史")
            });
        }
        sqlx::query("UPDATE parse_attempts SET status='canceled',finished_at=? WHERE parse_id=? AND finished_at IS NULL")
            .bind(now).bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
        if let Some(token) = self.inner.parse_cancels.lock().await.get(id) {
            token.cancel();
        }
        self.inner.parse_notify.notify_one();
        self.publish("parse");
        self.fetch_active_parse_item(id)
            .await?
            .ok_or_else(|| CoreError::not_found("解析任务不存在"))
    }

    pub async fn remove_parse(&self, id: &str) -> Result<(), CoreError> {
        let _guard = self.inner.enqueue_lock.lock().await;
        self.ensure_running()?;
        let item = self
            .fetch_active_parse_item(id)
            .await?
            .ok_or_else(|| CoreError::not_found("解析任务不存在或已进入历史"))?;
        if item.status == "parsing" {
            return Err(CoreError::conflict("解析进行中，请先取消解析再移除"));
        }
        let result = sqlx::query(
            "DELETE FROM parse_items WHERE id = ? AND archived_at IS NULL AND status != 'parsing'",
        )
        .bind(id)
        .execute(&self.inner.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(CoreError::conflict("解析任务状态已变化，请刷新后重试"));
        }
        self.publish("parse");
        Ok(())
    }

    pub async fn clear_finished_parses(&self) -> Result<u64, CoreError> {
        let _guard = self.inner.enqueue_lock.lock().await;
        self.ensure_running()?;
        let result = sqlx::query(
            "DELETE FROM parse_items WHERE archived_at IS NULL AND status IN ('ready', 'error', 'canceled')",
        )
        .execute(&self.inner.pool)
        .await?;
        if result.rows_affected() > 0 {
            self.publish("parse");
        }
        Ok(result.rows_affected())
    }

    // ------------------------------------------------------------------
    // Duplicate checks, starting & retrying downloads
    // ------------------------------------------------------------------

    /// Normalize and validate a download directory relative to the shared root.
    /// An empty value (the shared root itself) is valid, and there is no depth
    /// limit; only length, traversal, colon/drive, reserved-name and control
    /// character rules apply.
    pub(crate) fn normalize_download_dir(&self, raw: &str) -> Result<String, CoreError> {
        let norm = files::normalize_rel(raw)?;
        for part in norm.split('/').filter(|part| !part.is_empty()) {
            files::validate_directory_component(part)?;
        }
        Ok(norm)
    }

    fn validate_threads(value: Option<u32>) -> Result<u32, CoreError> {
        let threads = value.unwrap_or(4);
        if !(1..=16).contains(&threads) {
            return Err(CoreError::bad_request("分片并发线程需在 1–16 之间"));
        }
        Ok(threads)
    }

    pub(super) async fn duplicate_report_for(
        &self,
        identity: &MediaIdentity,
        format: &FormatOption,
        dir_rel: &str,
    ) -> Result<DuplicateReport, CoreError> {
        let mut items: Vec<DuplicateItem> = Vec::new();
        let mut checked_files = 0usize;
        if let Some((_, dir_abs)) = files::existing_directory(&self.inner.root, dir_rel)? {
            let ffprobe = self.ffprobe();
            let (mut file_items, checked) = duplicates::find_file_duplicates(
                &self.inner.root,
                &dir_abs,
                identity,
                ffprobe.as_deref(),
                &self.inner.probe_cache,
            )
            .await;
            checked_files = checked;
            items.append(&mut file_items);
        }
        let rows = sqlx::query(
            "SELECT * FROM download_jobs WHERE transfer_root=(SELECT id FROM active_root) AND download_dir = ? ORDER BY queue_seq ASC, created_at ASC, id ASC",
        )
        .bind(dir_rel)
        .fetch_all(&self.inner.pool)
        .await?;
        for row in rows {
            let job = download_from_row(&row)?;
            if job.extractor.eq_ignore_ascii_case(&identity.extractor)
                && job.source_id.eq_ignore_ascii_case(&identity.source_id)
            {
                let stage = match job.status.as_str() {
                    "queued" => "排队中",
                    "downloading" => "下载中",
                    "processing" => "合并处理中",
                    "verifying" => "校验中",
                    _ => "进行中",
                };
                items.push(DuplicateItem {
                    file_version: None,
                    kind: "queue".to_string(),
                    confidence: "high".to_string(),
                    reason_code: "queue_same_source".to_string(),
                    reason: format!("下载队列中已有同源任务（{stage}）"),
                    file_name: None,
                    path: None,
                    job_id: Some(job.id.clone()),
                    title: job.title.clone(),
                    size_bytes: job.total_bytes,
                    duration_secs: None,
                    expected_duration_secs: identity.duration_secs,
                    width: None,
                    height: None,
                    video_codec: None,
                    audio_codec: None,
                    modified_at: None,
                });
            }
        }
        let probe_available = self.ffprobe().is_some();
        let mut report =
            duplicates::duplicate_report(identity, dir_rel, format, items, probe_available);
        report.checked_files = checked_files;
        Ok(report)
    }

    pub async fn check_duplicates(
        &self,
        req: CheckDuplicatesRequest,
    ) -> Result<DuplicateReport, CoreError> {
        let dir = self.normalize_download_dir(&req.download_dir)?;
        let item = self
            .fetch_parse_item_any(&req.parse_id)
            .await?
            .ok_or_else(|| CoreError::not_found("解析结果不存在或已进入历史"))?;
        if item.status != "ready" {
            return Err(CoreError::bad_request("该解析任务尚未完成"));
        }
        let info = item
            .info
            .as_ref()
            .ok_or_else(|| CoreError::bad_request("解析结果缺少媒体信息"))?;
        let format = media::choose_format(info, req.format_key.as_deref())?;
        let identity = MediaIdentity::from_info(info, &item.url);
        self.duplicate_report_for(&identity, format, &dir).await
    }

    pub async fn start_download(
        &self,
        req: StartDownloadRequest,
    ) -> Result<DownloadTask, CoreError> {
        self.start_with_target(req, None).await
    }
    pub(super) async fn start_with_target(
        &self,
        req: StartDownloadRequest,
        target: Option<&str>,
    ) -> Result<DownloadTask, CoreError> {
        let _guard = self.inner.start_lock.lock().await;
        self.ensure_running()?;
        let threads = Self::validate_threads(req.fragment_threads)?;
        let dir = self.normalize_download_dir(&req.download_dir)?;
        let item = self
            .fetch_active_parse_item(&req.parse_id)
            .await?
            .ok_or_else(|| CoreError::conflict("该解析结果已处理或不存在，请刷新列表"))?;
        if item.status != "ready" {
            return Err(CoreError::bad_request("该解析结果尚未准备好，无法开始下载"));
        }
        let info = item
            .info
            .as_ref()
            .ok_or_else(|| CoreError::bad_request("解析结果缺少媒体信息"))?
            .clone();
        let format = media::choose_format(&info, req.format_key.as_deref())?.clone();
        let engine = if info.engine.trim().is_empty() {
            "yt-dlp".to_string()
        } else {
            info.engine.clone()
        };
        if !self.engine_available(&engine) {
            return Err(CoreError::ToolUnavailable(Self::engine_missing_message(
                &engine,
            )));
        }
        // Only create the target directory after all validation passed.
        files::ensure_directory(&self.inner.root, &dir)?;
        let identity = MediaIdentity::from_info(&info, &item.url);
        let report = self.duplicate_report_for(&identity, &format, &dir).await?;
        if !report.items.is_empty() && req.duplicate_token.as_deref() != Some(report.token.as_str())
        {
            return Err(CoreError::Duplicate(Box::new(report)));
        }
        let now = now_ms();
        let job_id = format!("dl_{}", uuid::Uuid::new_v4().simple());
        let mut job = task_from_bytes(NewDownloadJob {
            id: job_id.clone(),
            url: &item.url,
            info: &info,
            parse_id: Some(item.id.clone()),
            video_id: item.video_id,
            format: &media::SelectedFormat {
                key: format.key.clone(),
                label: format.label.clone(),
                selector: format.selector.clone(),
                merge_ext: format.merge_ext.clone(),
            },
            download_dir: &dir,
            fragment_threads: threads,
            now,
        });
        self.bind_replacement(&mut job, target, &report, req.duplicate_token.as_deref())?;
        let queue_seq = self.next_download_queue_seq();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        insert_job_tx(&mut tx, &job, queue_seq).await?;
        let archived = sqlx::query(
            "UPDATE parse_items SET archived_at = ?, download_job_id = ?, updated_at = ? \
             WHERE id = ? AND archived_at IS NULL",
        )
        .bind(now)
        .bind(&job_id)
        .bind(now)
        .bind(&item.id)
        .execute(&mut *tx)
        .await?;
        if archived.rows_affected() == 0 {
            return Err(CoreError::conflict(
                "该解析结果已被其他操作处理，请刷新列表",
            ));
        }
        tx.commit().await?;
        self.inner.download_notify.notify_waiters();
        self.publish("parse");
        self.publish("download");
        self.publish("history");
        Ok(job)
    }

    pub async fn retry_download(
        &self,
        history_id: &str,
        req: RetryDownloadRequest,
    ) -> Result<DownloadTask, CoreError> {
        self.retry_with_target(history_id, req, None).await
    }
    pub(super) async fn retry_with_target(
        &self,
        history_id: &str,
        req: RetryDownloadRequest,
        target: Option<&str>,
    ) -> Result<DownloadTask, CoreError> {
        let _guard = self.inner.start_lock.lock().await;
        self.ensure_running()?;
        let row = sqlx::query("SELECT * FROM download_history WHERE id = ?")
            .bind(history_id)
            .fetch_optional(&self.inner.pool)
            .await?
            .ok_or_else(|| CoreError::not_found("历史下载记录不存在"))?;
        let history = download_from_row(&row)?;
        if history.status == "done" {
            return Err(CoreError::conflict("已完成的下载无需重试"));
        }
        let threads =
            Self::validate_threads(req.fragment_threads.or(Some(history.fragment_threads)))?;
        let dir_raw = req
            .download_dir
            .unwrap_or_else(|| history.download_dir.clone());
        let dir = self.normalize_download_dir(&dir_raw)?;
        if !self.engine_available(&history.engine) {
            return Err(CoreError::ToolUnavailable(Self::engine_missing_message(
                &history.engine,
            )));
        }
        files::ensure_directory(&self.inner.root, &dir)?;
        let identity = MediaIdentity::from_task(&history);
        let format = Self::history_format(&history);
        let report = self.duplicate_report_for(&identity, &format, &dir).await?;
        if !report.items.is_empty() && req.duplicate_token.as_deref() != Some(report.token.as_str())
        {
            return Err(CoreError::Duplicate(Box::new(report)));
        }
        let now = now_ms();
        let mut new_job = DownloadTask {
            id: format!("dl_{}", uuid::Uuid::new_v4().simple()),
            parse_id: None,
            video_id: history.video_id,
            url: history.url.clone(),
            title: history.title.clone(),
            uploader: history.uploader.clone(),
            extractor: history.extractor.clone(),
            source_id: history.source_id.clone(),
            thumbnail_url: history.thumbnail_url.clone(),
            duration_secs: history.duration_secs,
            format_key: history.format_key.clone(),
            format_label: history.format_label.clone(),
            format_selector: history.format_selector.clone(),
            merge_ext: history.merge_ext.clone(),
            engine: history.engine.clone(),
            download_dir: dir,
            status: "queued".to_string(),
            error: None,
            downloaded_bytes: 0,
            total_bytes: None,
            speed_bps: None,
            eta_secs: None,
            fragment_threads: threads,
            output_stem: media::build_output_stem(
                history.uploader.as_deref(),
                &history.title,
                &history.source_id,
            ),
            page_url: history.page_url.clone(),
            file_name: None,
            file_rel: None,
            file_size: None,
            created_at: now,
            started_at: None,
            updated_at: now,
            finished_at: None,
            archived_at: None,
            retry_count: 0,
            retry_at: None,
            replace_path: None,
            replace_version: None,
            replacement_note: None,
        };
        self.bind_replacement(
            &mut new_job,
            target,
            &report,
            req.duplicate_token.as_deref(),
        )?;
        let queue_seq = self.next_download_queue_seq();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        insert_job_tx(&mut tx, &new_job, queue_seq).await?;
        tx.commit().await?;
        self.inner.download_notify.notify_waiters();
        self.publish("download");
        Ok(new_job)
    }

    pub(crate) async fn fetch_job(&self, id: &str) -> Result<Option<DownloadTask>, CoreError> {
        let sql = format!("SELECT {DOWNLOAD_COLUMNS} FROM download_jobs WHERE id = ? AND (transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root))");
        let row = sqlx::query(&sql)
            .bind(id)
            .fetch_optional(&self.inner.pool)
            .await?;
        Ok(match row {
            Some(row) => Some(download_from_row(&row)?),
            None => None,
        })
    }

    pub async fn list_downloads(&self) -> Result<DownloadList, CoreError> {
        let sql = format!(
            "SELECT {DOWNLOAD_COLUMNS} FROM download_jobs WHERE transfer_root IS NULL OR transfer_root=(SELECT id FROM active_root) ORDER BY \
             CASE status WHEN 'resuming' THEN 0 WHEN 'downloading' THEN 0 WHEN 'processing' THEN 1 WHEN 'verifying' THEN 2 ELSE 3 END, \
             queue_seq ASC, created_at ASC, id ASC"
        );
        let rows = sqlx::query(&sql).fetch_all(&self.inner.pool).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(download_from_row(&row)?);
        }
        Ok(DownloadList { items })
    }

    /// Cancel a queued/active download. If a worker already owns the job, it
    /// receives the cancellation signal, kills the child and archives it. If
    /// no worker owns it yet, archive synchronously.
    pub async fn cancel_download(&self, id: &str) -> Result<DownloadTask, CoreError> {
        let _guard = self.inner.download_control.lock().await;
        self.ensure_running()?;
        let job = self
            .fetch_job(id)
            .await?
            .ok_or_else(|| CoreError::not_found("下载任务不存在或已结束"))?;
        let now = now_ms();
        let updated = sqlx::query(
            "UPDATE download_jobs SET status = 'canceled', updated_at = ? \
             WHERE id = ? AND status != 'canceled'",
        )
        .bind(now)
        .bind(id)
        .execute(&self.inner.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(CoreError::conflict("下载任务已结束，请刷新列表"));
        }
        // Read the token only after the status update. Combined with the worker
        // registering its token before checking the row, exactly one side
        // becomes responsible for killing the process and archiving.
        let token = self.inner.download_cancels.lock().await.get(id).cloned();
        if let Some(token) = token {
            token.cancel();
            self.publish("download");
            if let Some(current) = self.fetch_job(id).await? {
                return Ok(current);
            }
            let mut fallback = job;
            fallback.status = "canceled".to_string();
            fallback.updated_at = now;
            return Ok(fallback);
        }
        self.archive_job(id, "canceled", Some("已取消"), None, None)
            .await?;
        self.discard_transfer(id).await;
        let mut canceled = job;
        canceled.status = "canceled".to_string();
        canceled.error = Some("已取消".to_string());
        canceled.updated_at = now;
        Ok(canceled)
    }

    // ------------------------------------------------------------------
    // History
    // ------------------------------------------------------------------

    pub async fn parse_history(&self, limit: u32) -> Result<ParseHistoryPage, CoreError> {
        self.parse_history_page(limit, 0).await
    }

    pub async fn parse_history_page(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<ParseHistoryPage, CoreError> {
        let limit = limit.clamp(1, 500) as i64;
        let offset = offset as i64;
        let total: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM parse_items WHERE archived_at IS NOT NULL")
                .fetch_one(&self.inner.pool)
                .await?;
        let rows = sqlx::query(
            "SELECT p.id AS id, p.url AS url, p.video_id AS video_id, p.queue_seq AS queue_seq, \
             p.created_at AS created_at, p.started_at AS started_at, p.finished_at AS finished_at, \
             p.updated_at AS updated_at, p.archived_at AS archived_at, p.download_job_id AS download_job_id, \
             p.info_json AS info_json, COALESCE(h.status, j.status) AS download_status, \
             COALESCE(h.error, j.error) AS download_error \
             FROM parse_items p LEFT JOIN download_history h ON h.id = p.download_job_id \
             LEFT JOIN download_jobs j ON j.id = p.download_job_id \
             WHERE p.archived_at IS NOT NULL ORDER BY p.archived_at DESC, p.finished_at DESC \
             LIMIT ? OFFSET ?",
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.inner.pool)
        .await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let info_json: Option<String> = row.try_get("info_json")?;
            items.push(ParseHistoryItem {
                id: row.try_get("id")?,
                url: row.try_get("url")?,
                video_id: row.try_get("video_id")?,
                queue_seq: row.try_get("queue_seq")?,
                created_at: row.try_get("created_at")?,
                started_at: row.try_get("started_at")?,
                finished_at: row.try_get("finished_at")?,
                updated_at: row.try_get("updated_at")?,
                archived_at: row.try_get("archived_at")?,
                download_job_id: row.try_get("download_job_id")?,
                download_status: row.try_get("download_status")?,
                download_error: row.try_get("download_error")?,
                info: info_json.and_then(|s| serde_json::from_str::<ParsedInfo>(&s).ok()),
            });
        }
        Ok(ParseHistoryPage {
            items,
            total: total.max(0) as u32,
        })
    }

    pub async fn download_history(&self, limit: u32) -> Result<DownloadHistoryPage, CoreError> {
        self.download_history_page(limit, 0).await
    }

    pub async fn download_history_page(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<DownloadHistoryPage, CoreError> {
        let limit = limit.clamp(1, 500) as i64;
        let offset = offset as i64;
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM download_history")
            .fetch_one(&self.inner.pool)
            .await?;
        let sql = format!(
            "SELECT {DOWNLOAD_COLUMNS} FROM download_history \
             ORDER BY archived_at DESC, finished_at DESC LIMIT ? OFFSET ?"
        );
        let rows = sqlx::query(&sql)
            .bind(limit)
            .bind(offset)
            .fetch_all(&self.inner.pool)
            .await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(download_from_row(&row)?);
        }
        Ok(DownloadHistoryPage {
            items,
            total: total.max(0) as u32,
        })
    }

    pub async fn remove_parse_history(&self, id: &str) -> Result<(), CoreError> {
        let result =
            sqlx::query("DELETE FROM parse_items WHERE id = ? AND archived_at IS NOT NULL")
                .bind(id)
                .execute(&self.inner.pool)
                .await?;
        if result.rows_affected() == 0 {
            return Err(CoreError::not_found("历史解析记录不存在"));
        }
        self.publish("history");
        Ok(())
    }

    pub async fn clear_parse_history(&self) -> Result<u64, CoreError> {
        let result = sqlx::query("DELETE FROM parse_items WHERE archived_at IS NOT NULL")
            .execute(&self.inner.pool)
            .await?;
        self.publish("history");
        Ok(result.rows_affected())
    }

    pub async fn remove_download_history(&self, id: &str) -> Result<(), CoreError> {
        let result = sqlx::query("DELETE FROM download_history WHERE id = ?")
            .bind(id)
            .execute(&self.inner.pool)
            .await?;
        if result.rows_affected() == 0 {
            return Err(CoreError::not_found("历史下载记录不存在"));
        }
        self.publish("history");
        Ok(())
    }

    pub async fn clear_download_history(&self) -> Result<u64, CoreError> {
        let result = sqlx::query("DELETE FROM download_history")
            .execute(&self.inner.pool)
            .await?;
        self.publish("history");
        Ok(result.rows_affected())
    }
}

impl AppService {
    pub(super) fn history_format(history: &DownloadTask) -> FormatOption {
        FormatOption {
            key: history.format_key.clone(),
            label: history.format_label.clone(),
            detail: String::new(),
            selector: history.format_selector.clone(),
            merge_ext: history.merge_ext.clone(),
            ext: None,
            kind: "video".to_string(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: history.merge_ext.is_some(),
        }
    }
}
