use super::{absent, issue, recovery::Resume};
use crate::{models::now_ms, modules::books::Result, AppService, CoreError};
use sha2::{Digest, Sha256};
use std::hash::{DefaultHasher, Hash, Hasher};
use uuid::Uuid;

impl AppService {
    pub(in crate::modules::books) async fn online_text(
        &self,
        id: &str,
        ordinal: i64,
        job: Option<&str>,
    ) -> Result<String> {
        let save = job.is_some();
        let runtime = &self.inner.book_sources;
        let mut hash = DefaultHasher::new();
        (id, ordinal).hash(&mut hash);
        let _guard = runtime.chapters[hash.finish() as usize % runtime.chapters.len()]
            .lock()
            .await;
        let (source,url,body,pinned,locked):(String,String,Option<String>,Option<bool>,bool)=sqlx::query_as(
            "SELECT o.source_id,c.url,k.body,k.saved,EXISTS(SELECT 1 FROM book_locked_chapters l WHERE l.book_id=c.book_id AND l.ordinal=c.ordinal) FROM online_books o JOIN online_chapters c ON c.book_id=o.book_id
            LEFT JOIN book_chapter_cache k ON c.book_id=k.book_id AND c.ordinal=k.ordinal
            WHERE o.book_id=? AND o.root_id=(SELECT id FROM active_root) AND c.ordinal=?")
            .bind(id).bind(ordinal).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        if locked {
            return Err(issue("本章需在原站登录或确认阅读权限"));
        }
        if let Some(body) = body {
            if let Err(reason) = self.verify_book_text(id, ordinal, &body).await {
                // A damaged row can be fetched again after the reader retries.
                if matches!(reason, CoreError::BadRequest(_)) {
                    sqlx::query(
                        "DELETE FROM book_chapter_cache WHERE book_id=? AND ordinal=? AND body=?",
                    )
                    .bind(id)
                    .bind(ordinal)
                    .bind(&body)
                    .execute(self.pool())
                    .await?;
                }
                return Err(reason);
            }
            if save && pinned != Some(true) {
                let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
                let changed=sqlx::query("UPDATE book_chapter_cache SET saved=1 WHERE book_id=? AND ordinal=? AND EXISTS (SELECT 1 FROM online_books o JOIN book_sources s ON s.id=o.source_id WHERE o.book_id=? AND o.job=? AND s.enabled AND o.root_id=(SELECT id FROM active_root)) AND NOT EXISTS(SELECT 1 FROM book_locked_chapters WHERE book_id=? AND ordinal=?)")
                    .bind(id).bind(ordinal).bind(id).bind(job).bind(id).bind(ordinal)
                    .execute(&mut *tx).await?;
                if changed.rows_affected() != 1 {
                    return Err(absent());
                }
                Self::record_book_integrity(&mut tx, id, ordinal, &body).await?;
                tx.commit().await?;
            }
            return Ok(body);
        }
        let (revision, engine) = self.engine(&source).await?;
        if save && !engine.capabilities.download {
            return Err(issue("书源未开放离线保存"));
        }
        let started = std::time::Instant::now();
        // The next-page selector on many sites also matches the next chapter.
        // Only read its URL on a cache miss and stop before requesting it.
        let (title,author,chapter,next):(String,String,String,Option<String>)=sqlx::query_as(
            "SELECT b.title,b.author,s.title,n.url FROM books b JOIN book_sections s ON s.book_id=b.id
              LEFT JOIN online_chapters n ON n.book_id=b.id AND n.ordinal=s.ordinal+1
              WHERE b.root_id=(SELECT id FROM active_root) AND b.id=? AND s.ordinal=?"
        ).bind(id).bind(ordinal).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        let text = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            engine.chapter(
                self.book_http()?,
                &url,
                meridian_book_source::ChapterContext {
                    title,
                    author,
                    chapter,
                    next,
                },
            ),
        )
        .await
        .unwrap_or_else(|_| Err("正文加载超时".to_owned()));
        if !save || text.is_err() || ordinal % 32 == 0 {
            self.source_health(
                &source,
                revision,
                "chapter",
                started,
                text.as_ref().err().map(String::as_str),
            )
            .await;
        }
        let text = text.map_err(issue)?;
        if !engine.capabilities.download {
            return Ok(text);
        }
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let inserted=sqlx::query("INSERT INTO book_chapter_cache(book_id,ordinal,body,saved,fetched_at)
            SELECT o.book_id,?,?,?,? FROM online_books o JOIN book_sources s ON o.source_id=s.id
            WHERE o.book_id=? AND o.root_id=(SELECT id FROM active_root) AND s.enabled AND s.revision=? AND (? IS NULL OR o.job=?) AND NOT EXISTS(SELECT 1 FROM book_locked_chapters l WHERE l.book_id=o.book_id AND l.ordinal=?)
            ON CONFLICT(book_id,ordinal) DO UPDATE SET saved=max(saved,excluded.saved)")
            .bind(ordinal).bind(&text).bind(save).bind(now_ms()).bind(id).bind(revision).bind(job).bind(job).bind(ordinal).execute(&mut *tx).await?;
        if inserted.rows_affected() == 0 {
            return Err(absent());
        }
        Self::record_book_integrity(&mut tx, id, ordinal, &text).await?;
        if !save {
            sqlx::query("DELETE FROM book_chapter_cache WHERE book_id=? AND saved=0 AND ordinal IN
                (SELECT ordinal FROM book_chapter_cache WHERE book_id=? AND saved=0 ORDER BY fetched_at DESC LIMIT -1 OFFSET 24)")
                .bind(id).bind(id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(text)
    }

    async fn record_book_integrity(
        tx: &mut sqlx::SqliteConnection,
        id: &str,
        ordinal: i64,
        body: &str,
    ) -> Result<()> {
        let digest = Sha256::digest(body.as_bytes()).to_vec();
        if body.len()>=512 && sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM book_cache_integrity WHERE book_id=? AND digest=? AND ordinal<>?)")
           .bind(id).bind(&digest).bind(ordinal).fetch_one(&mut *tx).await?{
           return Err(issue("多个章节返回了相同的正文，已停止保存，请检查书源"));
        }
        sqlx::query("INSERT INTO book_cache_integrity(book_id,ordinal,revision,byte_length,digest) SELECT ?,?,s.revision,?,? FROM online_books o JOIN book_sources s ON s.id=o.source_id WHERE o.book_id=? ON CONFLICT(book_id,ordinal) DO UPDATE SET revision=excluded.revision,byte_length=excluded.byte_length,digest=excluded.digest")
           .bind(id).bind(ordinal).bind(body.len() as i64).bind(digest).bind(id).execute(&mut *tx).await?;
        Ok(())
    }
    pub(in crate::modules::books) async fn verify_book_text(
        &self,
        id: &str,
        ordinal: i64,
        body: &str,
    ) -> Result<()> {
        let integrity: Option<(i64, Vec<u8>)> = sqlx::query_as(
            "SELECT byte_length,digest FROM book_cache_integrity WHERE book_id=? AND ordinal=?",
        )
        .bind(id)
        .bind(ordinal)
        .fetch_optional(self.pool())
        .await?;
        if let Some((len, digest)) = integrity {
            if len != body.len() as i64 || digest != Sha256::digest(body.as_bytes()).to_vec() {
                return Err(issue("离线正文校验失败，请重新保存本章"));
            }
        } else {
            meridian_book_source::check_text(body).map_err(issue)?;
        }
        Ok(())
    }
    pub async fn start_book_download(&self, id: &str) -> Result<()> {
        self.download_book_range(id, None).await
    }

    pub async fn download_book_range(&self, id: &str, range: Option<(i64, i64)>) -> Result<()> {
        self.queue_book_download(id, range, None).await
    }
    pub(super) async fn queue_book_download(
        &self,
        id: &str,
        range: Option<(i64, i64)>,
        resume: Option<Resume>,
    ) -> Result<()> {
        self.ensure_running()?;
        self.ensure_source_profiles().await?;
        let token = self.inner.shutdown.child_token();
        let job = Uuid::new_v4().to_string();
        let mut jobs = self.inner.book_sources.jobs.lock().await;
        if jobs.len() >= 16 {
            return Err(CoreError::conflict("书籍下载队列已满"));
        }
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let (total,revision):(i64,i64)=sqlx::query_as("SELECT b.sections,s.revision FROM books b JOIN online_books o ON o.book_id=b.id
            JOIN book_sources s ON s.id=o.source_id JOIN book_source_profiles p ON p.source_id=s.id AND s.revision=p.revision
            WHERE b.id=? AND b.root_id=(SELECT id FROM active_root) AND s.enabled AND json_extract(p.features,'$.download')=1")
            .bind(id).fetch_optional(&mut *tx).await?.ok_or_else(||issue("此书源已停用或未开放下载"))?;
        if let Some(expected) = resume {
            let valid:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM book_download_jobs WHERE book_id=? AND revision=? AND status IN ('running','retry') AND updated_at=? AND attempt=?)")
                .bind(id).bind(revision).bind(expected.updated).bind(expected.attempt).fetch_one(&mut *tx).await?;
            if !valid || expected.revision != revision {
                return Err(absent());
            }
        }
        let attempt = resume.map_or(0, |x| x.attempt);
        let (first, last) = range.unwrap_or((0, total - 1));
        if !(0..total).contains(&first) || last < first || last >= total {
            return Err(issue("请选择有效的起止章节"));
        }
        let locked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM book_locked_chapters WHERE book_id=? AND ordinal BETWEEN ? AND ?",
        )
        .bind(id)
        .bind(first)
        .bind(last)
        .fetch_one(&mut *tx)
        .await?;
        if locked == last - first + 1 {
            return Err(issue("所选章节均需在原站确认阅读权限"));
        }
        let changed = sqlx::query(
            "UPDATE online_books SET job=?,owner=?,failure=NULL
            WHERE root_id=(SELECT id FROM active_root) AND book_id=? AND (job IS NULL OR owner<>?)
            AND EXISTS(SELECT 1 FROM book_sources WHERE id=online_books.source_id AND enabled=1)",
        )
        .bind(&job)
        .bind(self.workspace_id())
        .bind(id)
        .bind(self.workspace_id())
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() == 0 {
            return Err(CoreError::conflict("书源已停用、书籍已移除或正在下载"));
        }
        sqlx::query("INSERT INTO book_download_ranges(book_id,first_ordinal,last_ordinal) VALUES(?,?,?)
            ON CONFLICT(book_id) DO UPDATE SET first_ordinal=excluded.first_ordinal,last_ordinal=excluded.last_ordinal")
            .bind(id).bind(first).bind(last).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO book_download_jobs(book_id,revision,status,attempt,updated_at) VALUES(?,?,'running',?,?) ON CONFLICT(book_id) DO UPDATE SET revision=excluded.revision,status='running',attempt=excluded.attempt,retry_at=0,updated_at=excluded.updated_at")
            .bind(id).bind(revision).bind(attempt).bind(crate::models::now_ms()).execute(&mut *tx).await?;
        tx.commit().await?;
        jobs.insert(job.clone(), token.clone());
        drop(jobs);
        let app = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let failure = tokio::select! {
                _=token.cancelled()=>Some("已暂停，可继续下载".to_owned()),
                result=app.fill_book(&id,&job,revision)=>result.err().map(|e|match e{
                    CoreError::BadRequest(msg)|CoreError::NotFound(msg)|CoreError::Conflict(msg)=>msg,
                    _=>"保存失败，请检查磁盘空间后重试".into(),
                })
            };
            // Shutdown leaves the durable intent for the next lease owner.
            if !app.inner.shutdown.is_cancelled() {
                if let Err(e) = app.finish_book_job(&id, &job, failure, attempt).await {
                    tracing::warn!(%e,"书籍下载状态更新失败");
                }
            }
            app.inner.book_sources.jobs.lock().await.remove(&job);
            app.publish("books");
        });
        self.publish("books");
        Ok(())
    }

    async fn fill_book(&self, id: &str, job: &str, revision: i64) -> Result<()> {
        let _slot = self
            .inner
            .book_sources
            .downloads
            .acquire()
            .await
            .map_err(|_| absent())?;
        let remaining:Vec<i64>=sqlx::query_scalar("SELECT c.ordinal FROM online_chapters c LEFT JOIN book_chapter_cache k
            ON c.book_id=k.book_id AND c.ordinal=k.ordinal JOIN book_download_ranges r ON r.book_id=c.book_id WHERE c.book_id=? AND c.ordinal BETWEEN r.first_ordinal AND r.last_ordinal AND coalesce(k.saved,0)=0 AND NOT EXISTS(SELECT 1 FROM book_locked_chapters l WHERE l.book_id=c.book_id AND l.ordinal=c.ordinal) ORDER BY c.ordinal")
            .bind(id).fetch_all(self.pool()).await?;
        for (i, section) in remaining.into_iter().enumerate() {
            let current: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM online_books b JOIN book_sources s ON s.id=b.source_id WHERE b.book_id=? AND b.job=? AND s.enabled AND s.revision=?)",
            )
            .bind(id)
            .bind(job).bind(revision)
            .fetch_one(self.pool())
            .await?;
            if !current {
                return Err(absent());
            }
            // Leave two of the transport's six slots for foreground chapter requests.
            let _low = self
                .inner
                .book_sources
                .browse
                .background
                .acquire()
                .await
                .map_err(|_| absent())?;
            self.online_text(id, section, Some(job)).await?;
            if i % 5 == 0 {
                self.publish("books");
            }
        }
        Ok(())
    }
    pub async fn pause_book_download(&self, id: &str) -> Result<()> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let job:Option<String>=sqlx::query_scalar("SELECT job FROM online_books WHERE root_id=(SELECT id FROM active_root) AND book_id=? AND EXISTS(SELECT 1 FROM book_download_jobs j WHERE j.book_id=online_books.book_id AND j.status IN ('retry','running'))")
            .bind(id).fetch_optional(&mut *tx).await?.ok_or_else(absent)?;
        sqlx::query("UPDATE book_download_jobs SET status='paused',updated_at=? WHERE book_id=?")
            .bind(now_ms())
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE online_books SET job=NULL,owner=NULL,failure='已暂停，可继续下载' WHERE book_id=?").bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
        if let Some(job) = job {
            if let Some(token) = self.inner.book_sources.jobs.lock().await.get(&job) {
                token.cancel();
            }
        }
        self.publish("books");
        Ok(())
    }

    pub async fn clear_book_cache(&self, id: &str) -> Result<()> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let changed=sqlx::query("UPDATE online_books SET job=NULL,owner=NULL,failure=NULL WHERE book_id=? AND root_id=(SELECT id FROM active_root) AND (job IS NULL OR owner<>?)")
            .bind(id).bind(self.workspace_id()).execute(&mut *tx).await?;
        if changed.rows_affected() == 0 {
            return Err(CoreError::conflict("请先暂停正在进行的下载"));
        }
        sqlx::query("DELETE FROM book_download_jobs WHERE book_id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM book_download_ranges WHERE book_id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM book_chapter_cache WHERE book_id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.publish("books");
        Ok(())
    }

    // Never trigger website requests while streaming a local export.
    pub async fn export_chapter(&self, id: &str, index: i64) -> Result<String> {
        self.ensure_source_profiles().await?;
        let (title,body):(String,String)=sqlx::query_as("SELECT s.title,c.body FROM book_sections s JOIN book_chapter_cache c
            ON s.book_id=c.book_id AND s.ordinal=c.ordinal JOIN online_books o ON o.book_id=c.book_id
            JOIN book_source_profiles p ON p.source_id=o.source_id
            WHERE o.root_id=(SELECT id FROM active_root) AND c.book_id=? AND c.ordinal=?
            AND c.saved=1 AND json_extract(p.features,'$.exportTxt')=1
            AND NOT EXISTS(SELECT 1 FROM book_locked_chapters l WHERE l.book_id=c.book_id AND l.ordinal=c.ordinal)")
            .bind(id).bind(index).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        self.verify_book_text(id, index, &body).await?;
        Ok(format!("{title}\n\n{body}\n\n"))
    }
}
