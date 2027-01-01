use super::{absent, issue};
use crate::{models::now_ms, modules::books::Result, AppService, CoreError};
use std::hash::{DefaultHasher, Hash, Hasher};
use uuid::Uuid;

impl AppService {
    pub(in crate::modules::books) async fn online_text(
        &self,
        id: &str,
        ordinal: i64,
        save: bool,
    ) -> Result<String> {
        let runtime = &self.inner.book_sources;
        let mut hash = DefaultHasher::new();
        (id, ordinal).hash(&mut hash);
        let _guard = runtime.chapters[hash.finish() as usize % runtime.chapters.len()]
            .lock()
            .await;
        let (source,url,body,pinned):(String,String,Option<String>,Option<bool>)=sqlx::query_as(
            "SELECT o.source_id,c.url,k.body,k.saved FROM online_books o JOIN online_chapters c ON c.book_id=o.book_id
            LEFT JOIN book_chapter_cache k ON c.book_id=k.book_id AND c.ordinal=k.ordinal
            WHERE o.book_id=? AND o.root_id=(SELECT id FROM active_root) AND c.ordinal=?")
            .bind(id).bind(ordinal).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        if let Some(body) = body {
            if save && pinned != Some(true) {
                sqlx::query("UPDATE book_chapter_cache SET saved=1 WHERE book_id=? AND ordinal=?")
                    .bind(id)
                    .bind(ordinal)
                    .execute(self.pool())
                    .await?;
            }
            return Ok(body);
        }
        let (revision, engine) = self.engine(&source).await?;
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
        .map_err(|_| issue("正文加载超时"))?
        .map_err(issue)?;
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let inserted=sqlx::query("INSERT INTO book_chapter_cache(book_id,ordinal,body,saved,fetched_at)
            SELECT o.book_id,?,?,?,? FROM online_books o JOIN book_sources s ON o.source_id=s.id
            WHERE o.book_id=? AND o.root_id=(SELECT id FROM active_root) AND s.enabled AND s.revision=?
            ON CONFLICT(book_id,ordinal) DO UPDATE SET saved=max(saved,excluded.saved)")
            .bind(ordinal).bind(&text).bind(save).bind(now_ms()).bind(id).bind(revision).execute(&mut *tx).await?;
        if inserted.rows_affected() == 0 {
            return Err(absent());
        }
        if !save {
            sqlx::query("DELETE FROM book_chapter_cache WHERE book_id=? AND saved=0 AND ordinal IN
                (SELECT ordinal FROM book_chapter_cache WHERE book_id=? AND saved=0 ORDER BY fetched_at DESC LIMIT -1 OFFSET 24)")
                .bind(id).bind(id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(text)
    }

    pub async fn start_book_download(&self, id: &str) -> Result<()> {
        let token = self.inner.shutdown.child_token();
        let job = Uuid::new_v4().to_string();
        let mut jobs = self.inner.book_sources.jobs.lock().await;
        if jobs.len() >= 16 {
            return Err(CoreError::conflict("书籍下载队列已满"));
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
        .execute(self.pool())
        .await?;
        if changed.rows_affected() == 0 {
            return Err(CoreError::conflict("书源已停用、书籍已移除或正在下载"));
        }
        jobs.insert(job.clone(), token.clone());
        drop(jobs);
        let app = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let failure = tokio::select! {
                _=token.cancelled()=>Some("已暂停，可继续下载".to_owned()),
                result=app.fill_book(&id,&job)=>result.err().map(|e|match e{
                    CoreError::BadRequest(msg)|CoreError::NotFound(msg)|CoreError::Conflict(msg)=>msg,
                    _=>"保存失败，请检查磁盘空间后重试".into(),
                })
            };
            if let Err(e) = sqlx::query(
                "UPDATE online_books SET job=NULL,owner=NULL,failure=? WHERE book_id=? AND job=?",
            )
            .bind(failure)
            .bind(&id)
            .bind(&job)
            .execute(app.pool())
            .await
            {
                tracing::warn!(%e,"书籍下载状态更新失败");
            }
            app.inner.book_sources.jobs.lock().await.remove(&job);
            app.publish("books");
        });
        self.publish("books");
        Ok(())
    }

    async fn fill_book(&self, id: &str, job: &str) -> Result<()> {
        let _slot = self
            .inner
            .book_sources
            .downloads
            .acquire()
            .await
            .map_err(|_| absent())?;
        let remaining:Vec<i64>=sqlx::query_scalar("SELECT c.ordinal FROM online_chapters c LEFT JOIN book_chapter_cache k
            ON c.book_id=k.book_id AND c.ordinal=k.ordinal WHERE c.book_id=? AND coalesce(k.saved,0)=0 ORDER BY c.ordinal")
            .bind(id).fetch_all(self.pool()).await?;
        for (i, section) in remaining.into_iter().enumerate() {
            let current: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM online_books WHERE book_id=? AND job=?)",
            )
            .bind(id)
            .bind(job)
            .fetch_one(self.pool())
            .await?;
            if !current {
                return Err(absent());
            }
            self.online_text(id, section, true).await?;
            if i % 5 == 0 {
                self.publish("books");
            }
        }
        Ok(())
    }
    pub async fn pause_book_download(&self, id: &str) -> Result<()> {
        let job:String=sqlx::query_scalar("SELECT job FROM online_books WHERE root_id=(SELECT id FROM active_root) AND book_id=? AND owner=? AND job IS NOT NULL")
            .bind(id).bind(self.workspace_id()).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        if let Some(token) = self.inner.book_sources.jobs.lock().await.get(&job) {
            token.cancel();
        }
        Ok(())
    }

    pub async fn clear_book_cache(&self, id: &str) -> Result<()> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let changed=sqlx::query("UPDATE online_books SET job=NULL,owner=NULL,failure=NULL WHERE book_id=? AND root_id=(SELECT id FROM active_root) AND (job IS NULL OR owner<>?)")
            .bind(id).bind(self.workspace_id()).execute(&mut *tx).await?;
        if changed.rows_affected() == 0 {
            return Err(CoreError::conflict("请先暂停正在进行的下载"));
        }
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
        let (title,body):(String,String)=sqlx::query_as("SELECT s.title,c.body FROM book_sections s JOIN book_chapter_cache c
            ON s.book_id=c.book_id AND s.ordinal=c.ordinal JOIN online_books o ON o.book_id=c.book_id
            WHERE o.root_id=(SELECT id FROM active_root) AND c.book_id=? AND c.ordinal=?")
            .bind(id).bind(index).fetch_optional(self.pool()).await?.ok_or_else(absent)?;
        Ok(format!("{title}\n\n{body}\n\n"))
    }
}
