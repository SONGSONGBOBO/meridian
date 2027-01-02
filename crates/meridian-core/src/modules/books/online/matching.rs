//! Discovery → readable edition. The client supplies a short-lived ticket,
//! never a raw URL/title to search other people's libraries.
use super::{issue, Result};
use crate::{models::now_ms, modules::books::Book, AppService, CoreError};
use serde::Serialize;
use sqlx::{QueryBuilder, Row};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingVersion {
    pub book: Book,
    pub confirmed: bool,
    pub author_matches: bool,
    pub chapter_matches: usize,
    pub compared: usize,
    pub suggested: Option<i64>,
    pub score: i32,
}

fn key(value: &str) -> String {
    value
        .nfkc()
        .filter(|c| !c.is_whitespace() && !matches!(c, '《' | '》' | '「' | '」' | '『' | '』'))
        .flat_map(char::to_lowercase)
        .collect()
}
fn author(value: &str) -> String {
    let key = key(value);
    let name = key.trim_start_matches("作者:");
    if matches!(name, "佚名" | "未知" | "无名氏" | "匿名" | "unknown") {
        String::new()
    } else {
        name.to_owned()
    }
}

impl AppService {
    async fn update_work_keys(&self) -> Result<()> {
        self.ensure_source_profiles().await?;
        let _guard = self.inner.book_sources.index.lock().await;
        loop {
            let rows:Vec<(String,String,String)>=sqlx::query_as("SELECT b.id,b.title,b.author FROM book_work_keys k JOIN books b ON k.book_id=b.id WHERE k.root_id=(SELECT id FROM active_root) AND k.title_key IS NULL LIMIT 100").fetch_all(self.pool()).await?;
            if rows.is_empty() {
                return Ok(());
            }
            let mut q = QueryBuilder::new("WITH batch(id,title,author,tk,ak) AS (");
            q.push_values(rows.iter(), |mut row, (id, t, a)| {
                row.push_bind(id)
                    .push_bind(t)
                    .push_bind(a)
                    .push_bind(key(t))
                    .push_bind(author(a));
            });
            // Author/title edits racing with the batch leave the key dirty.
            q.push(") UPDATE book_work_keys SET title_key=batch.tk,author_key=batch.ak FROM batch JOIN books b ON batch.id=b.id AND b.title=batch.title COLLATE BINARY AND b.author=batch.author WHERE book_work_keys.book_id=batch.id AND book_work_keys.title_key IS NULL");
            q.build().execute(self.pool()).await?;
            if rows.len() < 100 {
                return Ok(());
            }
            tokio::task::yield_now().await;
        }
    }

    pub async fn readable_versions(
        &self,
        source: &str,
        ticket: &str,
        chapter: Option<&str>,
    ) -> Result<Vec<ReadingVersion>> {
        let (rev, private, detail) = self.version_origin(source, ticket).await?;
        let title = key(&detail.book.title);
        if title.is_empty() {
            return Ok(vec![]);
        }
        let writer = author(&detail.book.author);
        self.update_work_keys().await?;
        // An explicit choice is preferred. An unknown author can be confirmed
        // manually, two different known authors never match automatically.
        let total = detail
            .catalog_hint
            .map_or(detail.chapters.len(), |h| h.total);
        let selected = chapter
            .and_then(|url| detail.chapters.iter().find(|l| l.url == url))
            .map(|c| c.title.as_str())
            .filter(|s| !s.is_empty());
        let n = detail.chapters.len();
        // One round-trip even for twelve matches. Probe three indexed headings
        // per candidate; the optional full title check only runs on deep links.
        let sql=format!("WITH candidates AS MATERIALIZED (
            SELECT b.id, coalesce(w.book_id=b.id,0) AS linked, (k.author_key<>'' AND k.author_key=?1) AS same_writer
            FROM book_work_keys k JOIN books b ON b.id=k.book_id
            LEFT JOIN book_work_sources w ON w.root_id=k.root_id AND w.source_id=?2 AND w.url=?3 AND w.revision=?4 AND w.book_id=b.id AND ?5=0
            LEFT JOIN online_books o ON o.book_id=b.id LEFT JOIN book_source_profiles p ON p.source_id=o.source_id
            LEFT JOIN book_sources src ON src.id=o.source_id
            WHERE k.root_id=(SELECT id FROM active_root) AND k.title_key=?6 AND (k.author_key='' OR ?1='' OR k.author_key=?1)
            AND (o.book_id IS NULL OR (p.private=0 AND json_extract(p.features,'$.reader')=1 AND (src.enabled=1 OR o.cached>0)))
            ORDER BY linked DESC,same_writer DESC,b.format<>'web' DESC,b.read_at DESC,b.id LIMIT 12)
            SELECT book.*,m.linked,m.same_writer,
            (SELECT title FROM book_sections WHERE book_id=book.id AND ordinal=0) AS h0,
            (SELECT title FROM book_sections WHERE book_id=book.id AND ordinal=?7) AS h1,
            (SELECT title FROM book_sections WHERE book_id=book.id AND ordinal=?8) AS h2,
            CASE WHEN ?9 IS NOT NULL THEN (SELECT min(ordinal) FROM book_sections WHERE book_id=book.id AND title=?9 HAVING count(*)=1) END AS suggested
            FROM candidates m JOIN ({}) book ON book.id=m.id
            ORDER BY m.linked DESC,m.same_writer DESC,book.read_at DESC,book.id",super::super::catalog::BOOKS);
        let candidates = sqlx::query(&sql)
            .bind(&writer)
            .bind(source)
            .bind(&detail.book.url)
            .bind(rev)
            .bind(private)
            .bind(&title)
            .bind((n / 2) as i64)
            .bind(n.saturating_sub(1) as i64)
            .bind(selected)
            .fetch_all(self.pool())
            .await?;
        let mut out = Vec::with_capacity(candidates.len());
        for row in candidates {
            let confirmed = row.get("linked");
            let author_matches = row.get("same_writer");
            let suggested = row.get("suggested");
            let mut matches = 0;
            let mut compared = 0;
            let mut previous = None;
            for (i, field) in [(0, "h0"), (n / 2, "h1"), (n.saturating_sub(1), "h2")] {
                if previous == Some(i) {
                    continue;
                }
                previous = Some(i);
                if let (Some(tab), Some(t)) =
                    (detail.chapters.get(i), row.get::<Option<String>, _>(field))
                {
                    compared += 1;
                    if key(&t) == key(&tab.title) {
                        matches += 1;
                    }
                }
            }
            let book = Book::row(row);
            let score = 40
                + if author_matches { 30 } else { 0 }
                + if book.sections > 0 && total == book.sections as usize {
                    12
                } else {
                    0
                }
                + 6 * matches as i32;
            out.push(ReadingVersion {
                book,
                confirmed,
                author_matches,
                chapter_matches: matches,
                compared,
                suggested,
                score,
            });
        }
        out.sort_by_key(|x| std::cmp::Reverse((x.confirmed, x.score)));
        Ok(out)
    }

    pub async fn set_reading_version(
        &self,
        source: &str,
        ticket: &str,
        book: &str,
        remove: bool,
    ) -> Result<()> {
        let (rev, private, detail) = self.version_origin(source, ticket).await?;
        if private {
            return Err(issue("私密书源仅允许在此设备关联版本"));
        }
        if remove {
            sqlx::query("DELETE FROM book_work_sources WHERE source_id=? AND url=? AND book_id=? AND revision=? AND root_id=(SELECT id FROM active_root)")
                .bind(source).bind(&detail.book.url).bind(book).bind(rev).execute(self.pool()).await?;
            return Ok(());
        }
        self.update_work_keys().await?;
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let writer = author(&detail.book.author);
        let work_id:Option<String>=sqlx::query_scalar("INSERT INTO book_works(id,root_id,book_id,created_at)
            SELECT ?,k.root_id,k.book_id,? FROM book_work_keys k JOIN book_sources s ON s.root_id=k.root_id
            JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision
            WHERE k.book_id=? AND k.root_id=(SELECT id FROM active_root) AND k.title_key=? AND (k.author_key='' OR ?='' OR k.author_key=?)
            AND s.id=? AND s.enabled=1 AND s.revision=? AND p.private=0
            ON CONFLICT(book_id) DO UPDATE SET book_id=excluded.book_id RETURNING id")
            .bind(Uuid::new_v4().to_string()).bind(now_ms()).bind(book).bind(key(&detail.book.title)).bind(&writer).bind(&writer).bind(source).bind(rev).fetch_optional(&mut *tx).await?;
        let work_id = work_id.ok_or_else(|| CoreError::conflict("版本或书源已变更，请重新选择"))?;
        sqlx::query("INSERT INTO book_work_sources(root_id,source_id,url,work_id,book_id,revision,confirmed_at) VALUES((SELECT id FROM active_root),?,?,?,?,?,?)
            ON CONFLICT(root_id,source_id,url) DO UPDATE SET work_id=excluded.work_id,book_id=excluded.book_id,revision=excluded.revision,confirmed_at=excluded.confirmed_at")
            .bind(source).bind(&detail.book.url).bind(work_id).bind(book).bind(rev).bind(now_ms()).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
}
