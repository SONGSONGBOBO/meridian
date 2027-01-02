//! Explicit relationships between saved copies. Never reassign an old
//! chapter body or bookmark to a different URL.
use super::{absent, issue, Result};
use crate::{models::now_ms, AppService, CoreError};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Edition {
    pub id: String,
    pub source: String,
    pub title: String,
    pub author: String,
    pub sections: i64,
    pub linked: bool,
    pub enabled: bool,
    pub saved: i64,
    pub current: String,
}
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TransferPlan {
    pub target_id: String,
    pub section: i64,
    pub title: String,
    pub from_section: i64,
    pub from_read_at: Option<i64>,
    pub to_read_at: Option<i64>,
    pub suggested: Option<i64>,
    pub target_sections: i64,
    pub target_current: i64,
    pub current_title: String,
}

fn normalized(s: &str) -> String {
    s.nfkc()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

impl AppService {
    pub async fn book_editions(&self, id: &str) -> Result<Vec<Edition>> {
        let candidates=sqlx::query("SELECT other.id,src.name,other.title,other.author,other.sections,
            coalesce(e1.work_id=e2.work_id,0) AS linked,src.enabled,b.saved,h.title AS current
            FROM books origin JOIN online_books a ON origin.id=a.book_id
            LEFT JOIN book_editions e1 ON e1.book_id=origin.id
            JOIN books other ON other.root_id=origin.root_id AND origin.id<>other.id
            JOIN online_books b ON b.book_id=other.id JOIN book_sources src ON b.source_id=src.id
            JOIN book_sections h ON h.book_id=other.id AND h.ordinal=other.section
            LEFT JOIN book_editions e2 ON e2.book_id=other.id
            WHERE origin.root_id=(SELECT id FROM active_root) AND origin.id=?
            AND (e1.work_id=e2.work_id OR (other.title=origin.title AND (other.author=origin.author OR other.author='' OR origin.author='')))
            ORDER BY linked DESC,src.enabled DESC,other.read_at DESC,other.id LIMIT 60")
            .bind(id).map(|r:sqlx::sqlite::SqliteRow|Edition{id:r.get("id"),source:r.get("name"),title:r.get("title"),
                author:r.get("author"),sections:r.get("sections"),linked:r.get("linked"),enabled:r.get("enabled"),saved:r.get("saved"),current:r.get("current")})
            .fetch_all(self.pool()).await?;
        Ok(candidates)
    }

    pub async fn plan_edition(&self, id: &str, to: &str) -> Result<TransferPlan> {
        if !self.book_editions(id).await?.iter().any(|e| e.id == to) {
            return Err(absent());
        }
        let from = self.book(id).await?;
        let target = self.book(to).await?;
        let title = from.current_title.unwrap_or_default();
        let key = normalized(&title);
        // A duplicate heading (e.g. "序") can refer to different volumes. Only
        // offer a suggestion for a unique match, never silently use an offset.
        let suggested = if key.is_empty() {
            None
        } else {
            let entries:Vec<(i64,String)>=sqlx::query_as("SELECT s.ordinal,s.title FROM book_sections s JOIN books b
                ON b.id=s.book_id WHERE b.root_id=(SELECT id FROM active_root) AND s.book_id=? ORDER BY s.ordinal LIMIT 30000")
                .bind(to).fetch_all(self.pool()).await?;
            tokio::task::spawn_blocking(move || {
                let mut matches = entries.into_iter().filter(|(_, s)| normalized(s) == key);
                let first = matches.next()?.0;
                matches.next().is_none().then_some(first)
            })
            .await
            .map_err(|_| issue("章节对照中断"))?
        };
        Ok(TransferPlan {
            target_id: to.into(),
            section: suggested.unwrap_or(target.section),
            title,
            from_section: from.section,
            from_read_at: from.read_at,
            to_read_at: target.read_at,
            suggested,
            target_sections: target.sections,
            target_current: target.section,
            current_title: target.current_title.unwrap_or_default(),
        })
    }
    pub async fn switch_edition(&self, id: &str, plan: TransferPlan) -> Result<()> {
        let target = &plan.target_id;
        if id == target || plan.section < 0 || plan.section >= plan.target_sections {
            return Err(issue("目标章节无效"));
        }
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let changed = || CoreError::conflict("版本或阅读进度已变化，请重新核对章节");
        let row=sqlx::query("SELECT a.fraction,sa.title AS original,sb.title AS dest,e1.work_id AS left_id,e2.work_id AS right_id
            FROM books a JOIN books b ON b.root_id=a.root_id JOIN online_books oa ON oa.book_id=a.id
            JOIN online_books ob ON ob.book_id=b.id
            JOIN book_sections sa ON sa.book_id=a.id AND sa.ordinal=a.section
            JOIN book_sections sb ON sb.book_id=b.id AND sb.ordinal=?
            LEFT JOIN book_editions e1 ON e1.book_id=a.id LEFT JOIN book_editions e2 ON e2.book_id=b.id
            WHERE a.root_id=(SELECT id FROM active_root) AND a.id=? AND b.id=? AND a.section=?
            AND a.read_at IS ? AND b.read_at IS ? AND b.sections=?
            AND (e1.work_id=e2.work_id OR (a.title=b.title AND (a.author=b.author OR a.author='' OR b.author='')))")
            .bind(plan.section).bind(id).bind(target).bind(plan.from_section).bind(plan.from_read_at).bind(plan.to_read_at)
            .bind(plan.target_sections).fetch_optional(&mut *tx).await?.ok_or_else(changed)?;
        let a: Option<String> = row.get("left_id");
        let b: Option<String> = row.get("right_id");
        if a.is_some() && b.is_some() && a != b {
            return Err(issue("两个版本已分别关联到其他作品"));
        }
        let work = a.or(b).unwrap_or_else(|| Uuid::new_v4().to_string());
        let fraction = if normalized(row.get("original")) == normalized(row.get("dest")) {
            row.get::<f64, _>("fraction")
        } else {
            0.0
        };
        sqlx::query("INSERT OR IGNORE INTO book_editions(book_id,work_id) VALUES(?,?),(?,?)")
            .bind(id)
            .bind(&work)
            .bind(target)
            .bind(&work)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE books SET section=?,fraction=?,read_at=? WHERE id=?")
            .bind(plan.section)
            .bind(fraction)
            .bind(now_ms())
            .bind(target)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.publish("books");
        Ok(())
    }
}
