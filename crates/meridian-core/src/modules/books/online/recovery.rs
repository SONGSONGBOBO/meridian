//! Only the scheduler lease owner may recover work. A manual pause, a
//! stale source revision or an access denial must never start new traffic.
use crate::{models::now_ms, modules::books::Result, AppService};

#[derive(Clone, Copy)]
pub(super) struct Resume {
    pub revision: i64,
    pub attempt: i64,
    pub updated: i64,
}

fn retry_delay(reason: &str, attempt: i64) -> Option<i64> {
    let transient = reason.contains("超时")
        || reason.starts_with("无法连接书源")
        || reason == "读取书源响应失败"
        || reason.starts_with("书源返回 HTTP 5");
    if !transient {
        return None;
    }
    match attempt {
        0 => Some(60_000),
        1 => Some(180_000),
        _ => None,
    }
}

impl AppService {
    pub(super) async fn recover_book_downloads(&self) -> Result<()> {
        let due:Vec<(String,i64,i64,i64,i64,i64)>=sqlx::query_as("SELECT j.book_id,j.revision,j.attempt,j.updated_at,r.first_ordinal,r.last_ordinal
            FROM book_download_jobs j JOIN online_books b ON b.book_id=j.book_id JOIN book_sources s ON b.source_id=s.id
            JOIN book_download_ranges r ON r.book_id=b.book_id
            WHERE b.root_id=(SELECT id FROM active_root) AND s.enabled AND s.revision=j.revision
            AND ((j.status='running' AND (b.owner IS NULL OR b.owner<>?)) OR (j.status='retry' AND j.retry_at<=?))
            ORDER BY j.updated_at LIMIT 16")
            .bind(self.workspace_id()).bind(now_ms()).fetch_all(self.pool()).await?;
        for (id, revision, attempt, updated, first, last) in due {
            self.ensure_running()?;
            let resume = Resume {
                revision,
                attempt,
                updated,
            };
            let _ = self
                .queue_book_download(&id, Some((first, last)), Some(resume))
                .await;
        }
        Ok(())
    }
    pub(super) async fn finish_book_job(
        &self,
        id: &str,
        job: &str,
        failure: Option<String>,
        attempt: i64,
    ) -> Result<()> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        // An old worker cannot overwrite a manual pause, clear or replacement.
        let changed=sqlx::query("UPDATE online_books SET job=NULL,owner=NULL,failure=? WHERE book_id=? AND job=? AND root_id=(SELECT id FROM active_root)")
            .bind(&failure).bind(id).bind(job).execute(&mut *tx).await?;
        if changed.rows_affected() == 0 {
            return Ok(());
        }
        if let Some(reason) = failure {
            let next = retry_delay(&reason, attempt);
            sqlx::query("UPDATE book_download_jobs SET status=?,attempt=?,retry_at=?,updated_at=? WHERE book_id=?")
                .bind(if next.is_some(){"retry"}else{"failed"}).bind(attempt+1).bind(next.map_or(0,|d|now_ms()+d)).bind(now_ms()).bind(id).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM book_download_ranges WHERE book_id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM book_download_jobs WHERE book_id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[test]
fn access_denials_never_retry_and_transient_retries_are_bounded() {
    for blocked in [
        "原站要求验证",
        "网站限制请求频率，请稍后重试",
        "书源返回 HTTP 403",
        "解析失败",
        "磁盘空间不足",
    ] {
        assert!(retry_delay(blocked, 0).is_none());
    }
    assert_eq!(retry_delay("正文加载超时", 0), Some(60000));
    assert_eq!(retry_delay("书源返回 HTTP 503", 1), Some(180000));
    assert_eq!(retry_delay("无法连接书源", 2), None);
}
