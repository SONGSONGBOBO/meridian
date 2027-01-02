use super::absent;
use crate::{models::now_ms, modules::books::Result, AppService, CoreError};
use std::time::Duration;

impl AppService {
    pub async fn follow_book(&self, id: &str, enabled: bool) -> Result<()> {
        self.ensure_running()?;
        if enabled {
            let res=sqlx::query("INSERT INTO book_follows(book_id,due_at)
                SELECT book_id,? FROM online_books WHERE book_id=? AND root_id=(SELECT id FROM active_root)
                ON CONFLICT(book_id) DO UPDATE SET due_at=excluded.due_at")
                .bind(now_ms()+7_200_000).bind(id).execute(self.pool()).await?;
            if res.rows_affected() == 0 {
                return Err(absent());
            }
        } else {
            sqlx::query("DELETE FROM book_follows WHERE book_id=? AND EXISTS
                (SELECT 1 FROM online_books WHERE book_id=? AND root_id=(SELECT id FROM active_root))")
                .bind(id).bind(id).execute(self.pool()).await?;
        }
        self.publish("books");
        Ok(())
    }

    pub async fn auto_download_follow(&self, id: &str, on: bool) -> Result<()> {
        self.ensure_source_profiles().await?;
        if on {
            let saved=sqlx::query("INSERT INTO book_follow_downloads(book_id)
                SELECT f.book_id FROM book_follows f JOIN online_books o ON o.book_id=f.book_id
                JOIN book_sources s ON s.id=o.source_id JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
                WHERE f.book_id=? AND o.root_id=(SELECT id FROM active_root) AND s.enabled AND json_extract(p.features,'$.download')=1
                ON CONFLICT(book_id) DO UPDATE SET book_id=excluded.book_id")
                .bind(id).execute(self.pool()).await?;
            if saved.rows_affected() == 0 {
                return Err(super::issue("请先开启追更并检查书源下载权限"));
            }
        } else {
            sqlx::query("DELETE FROM book_follow_downloads WHERE book_id=? AND EXISTS(SELECT 1 FROM online_books
                WHERE book_id=? AND root_id=(SELECT id FROM active_root))").bind(id).bind(id).execute(self.pool()).await?;
        }
        self.publish("books");
        Ok(())
    }
    // Only the runtime holding the workspace's scheduler lease may run this.
    // One site at a time. No website requests before a user opts in.
    pub(crate) async fn follow_books_loop(self) {
        loop {
            if self.inner.shutdown.is_cancelled() {
                return;
            }
            if let Err(err) = self.recover_book_downloads().await {
                tracing::warn!(%err,"恢复书籍下载失败");
            }
            tokio::select! {
                _=self.inner.shutdown.cancelled()=>return,
                _=tokio::time::sleep(Duration::from_secs(60))=>{}
            }
            let due = sqlx::query_scalar::<_, String>(
                "SELECT f.book_id FROM book_follows f
                JOIN online_books b ON f.book_id=b.book_id JOIN book_sources s ON b.source_id=s.id
                WHERE f.due_at<=? AND s.enabled=1 AND b.root_id=(SELECT id FROM active_root)
                ORDER BY f.due_at LIMIT 8",
            )
            .bind(now_ms())
            .fetch_all(self.pool())
            .await;
            let Ok(books) = due else { continue };
            for id in books {
                let result = tokio::select! {
                    _=self.inner.shutdown.cancelled()=>return,
                    result=self.refresh_online(&id)=>result,
                };
                if let Err(e) = result {
                    let msg = match e {
                        CoreError::BadRequest(m)
                        | CoreError::Conflict(m)
                        | CoreError::NotFound(m) => m,
                        _ => "检查更新失败".into(),
                    };
                    let _ = sqlx::query(
                        "UPDATE book_follows SET due_at=?,last_error=? WHERE book_id=?",
                    )
                    .bind(now_ms() + 14_400_000)
                    .bind(msg)
                    .bind(id)
                    .execute(self.pool())
                    .await;
                    self.publish("books");
                }
            }
        }
    }
}
