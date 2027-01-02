use super::{clean, missing, Bookmark, Chapter, Heading, Mark, Position, Result};
use crate::{models::now_ms, AppService, CoreError};
use sqlx::{sqlite::SqliteRow, Row};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};

impl Position {
    fn validate(&self) -> Result<()> {
        if !(1..=1_000_000).contains(&self.sections)
            || !(0..self.sections).contains(&self.section)
            || !(0.0..=1.0).contains(&self.fraction)
        {
            return Err(CoreError::bad_request("无效的阅读位置"));
        }
        Ok(())
    }
}

impl AppService {
    pub async fn book_original(&self, id: &str) -> Result<(String, std::path::PathBuf)> {
        let (key,name): (String,String) = sqlx::query_as("SELECT storage_key,original_name FROM books WHERE id=? AND root_id=(SELECT id FROM active_root)")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(missing)?;
        Ok((name, self.storage(&key)?.join("original")))
    }

    pub async fn book_chapter(&self, id: &str, section: i64) -> Result<Chapter> {
        let (key,title,offset,length): (String,String,i64,i64) = sqlx::query_as("SELECT b.storage_key,s.title,s.offset,s.length
            FROM books b JOIN book_sections s ON b.id=s.book_id WHERE b.id=? AND b.root_id=(SELECT id FROM active_root) AND s.ordinal=?")
            .bind(id).bind(section).fetch_optional(self.pool()).await?.ok_or_else(||CoreError::not_found("章节不存在"))?;
        if key.starts_with("web-") {
            let text = self.online_text(id, section, None).await?;
            return Ok(Chapter {
                section,
                title,
                text,
            });
        }
        if !(0..=super::text::BLOCK as i64).contains(&length) || offset < 0 {
            return Err(missing());
        }
        let mut file = File::open(self.storage(&key)?.join("text")).await?;
        file.seek(std::io::SeekFrom::Start(offset as u64)).await?;
        let mut buf = vec![0; length as usize];
        file.read_exact(&mut buf).await?;
        let text =
            String::from_utf8(buf).map_err(|_| CoreError::conflict("正文已损坏，请重新导入"))?;
        Ok(Chapter {
            section,
            title,
            text,
        })
    }

    pub async fn book_contents(&self, id: &str, start: u32, q: &str) -> Result<Vec<Heading>> {
        if q.len() > 600 {
            return Err(CoreError::bad_request("搜索词过长"));
        }
        Ok(sqlx::query(
            "SELECT s.ordinal,s.title,l.ordinal IS NOT NULL AS locked,c.url AS website,
                 CASE WHEN l.ordinal IS NOT NULL THEN 'locked' WHEN c.url IS NULL THEN 'local'
                      WHEN cache.saved=1 THEN 'saved' WHEN cache.saved=0 THEN 'cached'
                      WHEN src.enabled AND json_extract(p.features,'$.reader')=1 THEN 'online' ELSE 'unavailable' END AS availability,
                 coalesce(l.ordinal IS NULL AND src.enabled=1 AND json_extract(p.features,'$.download')=1,0) AS can_save
                FROM book_sections s
                LEFT JOIN online_books o ON o.book_id=s.book_id
                LEFT JOIN book_sources src ON src.id=o.source_id
                LEFT JOIN book_source_profiles p ON p.source_id=o.source_id AND p.revision=src.revision
                LEFT JOIN book_chapter_cache cache ON cache.book_id=s.book_id AND cache.ordinal=s.ordinal
                LEFT JOIN online_chapters c ON c.book_id=s.book_id AND c.ordinal=s.ordinal
                LEFT JOIN book_locked_chapters l ON l.book_id=s.book_id AND l.ordinal=s.ordinal
                WHERE s.book_id=? AND s.ordinal>=?
                AND EXISTS(SELECT 1 FROM books WHERE id=? AND root_id=(SELECT id FROM active_root))
                AND (?='' OR instr(lower(s.title),lower(?))>0) ORDER BY s.ordinal LIMIT 101",
        )
        .bind(id)
        .bind(start)
        .bind(id)
        .bind(q)
        .bind(q)
        .map(|r: SqliteRow| Heading {
            locked:r.get("locked"),url:r.get("website"),availability:r.get("availability"),can_save:r.get("can_save"),
            section: r.get("ordinal"),
            title: r.get("title"),
        })
        .fetch_all(self.pool())
        .await?)
    }

    pub async fn save_position(&self, id: &str, pos: Position) -> Result<()> {
        pos.validate()?;
        // Only PDF starts without a page count. Never allow a client to
        // change the bounds of a server-indexed text.
        if sqlx::query(
            "UPDATE books SET section=?,fraction=?,sections=CASE WHEN format='pdf' THEN ? ELSE sections END,read_at=? WHERE id=?
            AND root_id=(SELECT id FROM active_root) AND (sections=? OR format='pdf' OR (format='web' AND sections>=?))",
        )
        .bind(pos.section)
        .bind(pos.fraction)
        .bind(pos.sections)
        .bind(now_ms())
        .bind(id)
        .bind(pos.sections)
        .bind(pos.sections)
        .execute(self.pool())
        .await?
        .rows_affected()
            == 0
        {
            return Err(missing());
        }
        self.publish("books");
        Ok(())
    }

    /// Device readers may have been offline for days. Never overwrite newer
    /// progress (including another device's) without an explicit re-confirmation.
    pub async fn merge_book_position(
        &self,
        id: &str,
        pos: Position,
        expected: Option<i64>,
    ) -> Result<i64> {
        pos.validate()?;
        let now = now_ms().max(expected.unwrap_or(0).saturating_add(1));
        let changed=sqlx::query("UPDATE books SET section=?,fraction=?,read_at=? WHERE id=? AND root_id=(SELECT id FROM active_root) AND read_at IS ? AND sections=? AND format<>'pdf'")
            .bind(pos.section).bind(pos.fraction).bind(now).bind(id).bind(expected).bind(pos.sections)
            .execute(self.pool()).await?;
        if changed.rows_affected() != 1 {
            return Err(CoreError::conflict("主机进度或目录已变化，请核对后再同步"));
        }
        self.publish("books");
        Ok(now)
    }

    pub async fn book_marks(&self, id: &str) -> Result<Vec<Mark>> {
        Ok(sqlx::query("SELECT section,fraction,label FROM book_marks WHERE book_id=?
            AND EXISTS(SELECT 1 FROM books WHERE id=? AND root_id=(SELECT id FROM active_root)) ORDER BY section,fraction")
            .bind(id).bind(id)
            .map(|r:SqliteRow| Mark{section:r.get("section"),fraction:r.get("fraction"),label:r.get("label")})
            .fetch_all(self.pool()).await?)
    }

    pub async fn add_book_mark(&self, id: &str, mark: Bookmark) -> Result<()> {
        let pos = mark.position;
        pos.validate()?;
        let label = clean(&mark.label, 160)?;
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        if sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM book_marks WHERE book_id=? AND
            EXISTS(SELECT 1 FROM books WHERE id=? AND root_id=(SELECT id FROM active_root))",
        )
        .bind(id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
            >= 500
        {
            return Err(CoreError::conflict("每本书最多添加 500 个书签"));
        }
        if sqlx::query("INSERT INTO book_marks(book_id,section,fraction,label,created_at)
            SELECT id,?,?,?,? FROM books WHERE id=? AND root_id=(SELECT id FROM active_root)
            AND (sections=? OR format='pdf' OR (format='web' AND sections>=?)) ON CONFLICT(book_id,section,fraction) DO UPDATE SET label=excluded.label")
            .bind(pos.section).bind(pos.fraction).bind(label).bind(now_ms()).bind(id).bind(pos.sections).bind(pos.sections)
            .execute(&mut *tx).await?.rows_affected()==0 {
            return Err(missing());
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_book_mark(&self, id: &str, pos: Position) -> Result<()> {
        pos.validate()?;
        sqlx::query(
            "DELETE FROM book_marks WHERE book_id=? AND section=? AND fraction=?
            AND EXISTS(SELECT 1 FROM books WHERE id=? AND root_id=(SELECT id FROM active_root))",
        )
        .bind(id)
        .bind(pos.section)
        .bind(pos.fraction)
        .bind(id)
        .execute(self.pool())
        .await?;
        Ok(())
    }
}
