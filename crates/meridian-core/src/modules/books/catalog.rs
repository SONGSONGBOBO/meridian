use super::{check_group, clean, missing, Book, BookEdit, Group, Result, Shelf, ShelfQuery};
use crate::{AppService, CoreError};
use sqlx::{QueryBuilder, Row, Sqlite};
use std::path::PathBuf;
use tokio::fs;

pub(super) const BOOKS: &str =
    "SELECT b.*, o.url AS online_url,
    o.cached-(SELECT count(*) FROM book_locked_chapters l JOIN book_chapter_cache k ON k.book_id=l.book_id AND k.ordinal=l.ordinal WHERE l.book_id=b.id) AS cached,
    o.saved-(SELECT count(*) FROM book_locked_chapters l JOIN book_chapter_cache k ON k.book_id=l.book_id AND k.ordinal=l.ordinal WHERE l.book_id=b.id AND k.saved=1) AS saved,
    o.owner, o.job, o.failure, o.checked_at,
    o.source_id, coalesce(json_extract(p.features,'$.download'),0) AS download_allowed,
    coalesce(json_extract(p.features,'$.exportTxt'),json_extract(p.features,'$.download'),0) AS export_txt,
    coalesce(json_extract(p.features,'$.exportEpub'),0) AS export_epub,
    coalesce(json_extract(p.features,'$.deviceCopy'),0) AS device_copy,src.revision AS source_revision,
    jobstate.status AS download_status,jobstate.retry_at AS retry_at,
    (SELECT count(*) FROM book_locked_chapters l WHERE l.book_id=b.id) AS locked,
    r.first_ordinal,r.last_ordinal,ad.book_id IS NOT NULL AS auto_download,
    f.book_id IS NOT NULL AS following, f.additions, f.last_error AS follow_error,
    src.name AS source_name, src.enabled AS source_enabled, (SELECT title FROM book_sections s
    WHERE s.book_id=b.id AND s.ordinal=b.section) AS current_title
    FROM books b LEFT JOIN online_books o ON b.id=o.book_id
    LEFT JOIN book_sources src ON o.source_id=src.id LEFT JOIN book_follows f ON f.book_id=b.id
    LEFT JOIN book_source_profiles p ON p.source_id=o.source_id AND p.revision=src.revision
    LEFT JOIN book_download_jobs jobstate ON jobstate.book_id=b.id
    LEFT JOIN book_download_ranges r ON r.book_id=b.id LEFT JOIN book_follow_downloads ad ON ad.book_id=b.id
    WHERE b.root_id=(SELECT id FROM active_root)";

fn filtered<'a>(select: &str, query: &'a ShelfQuery) -> QueryBuilder<'a, Sqlite> {
    let mut sql = QueryBuilder::new(select.to_owned());
    match query.scope.as_str(){
        "web"=>sql.push(" AND b.format='web'"),
        "following"=>sql.push(" AND EXISTS(SELECT 1 FROM book_follows f WHERE f.book_id=b.id)"),
        "updates"=>sql.push(" AND EXISTS(SELECT 1 FROM book_follows f WHERE f.book_id=b.id AND f.additions>0)"),
        "downloads"=>sql.push(" AND EXISTS(SELECT 1 FROM online_books d WHERE d.book_id=b.id AND (d.saved>0 OR d.job IS NOT NULL OR d.failure IS NOT NULL))"),
        _=>&mut sql,
    };
    if let Some(group) = query.group_id {
        if group == 0 {
            sql.push(" AND b.group_id IS NULL");
        } else {
            sql.push(" AND b.group_id=").push_bind(group);
        }
    }
    if !query.q.trim().is_empty() {
        sql.push(" AND instr(lower(b.title || ' ' || b.author || ' ' || b.original_name), lower(")
            .push_bind(query.q.trim())
            .push("))>0");
    }
    sql
}

impl AppService {
    pub async fn shelf(&self, query: ShelfQuery) -> Result<Shelf> {
        if query.q.len() > 600 {
            return Err(CoreError::bad_request("搜索词过长"));
        }
        let order = match query.sort.as_str() {
            "title" => " ORDER BY b.title, b.id",
            "added" => " ORDER BY b.added_at DESC, b.id",
            _ => " ORDER BY b.read_at DESC, b.added_at DESC, b.id",
        };
        let mut tx = self.pool().begin().await?;
        let groups = sqlx::query(
            "SELECT g.id,g.name, (SELECT COUNT(*) FROM books b
            WHERE b.root_id=g.root_id AND b.group_id=g.id) AS n
            FROM book_groups g WHERE g.root_id=(SELECT id FROM active_root) ORDER BY g.id",
        )
        .map(|r: sqlx::sqlite::SqliteRow| Group {
            id: r.get("id"),
            name: r.get("name"),
            count: r.get("n"),
        })
        .fetch_all(&mut *tx)
        .await?;
        let ungrouped: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM books WHERE root_id=(SELECT id FROM active_root) AND group_id IS NULL")
            .fetch_one(&mut *tx).await?;
        let all = ungrouped + groups.iter().map(|g| g.count).sum::<i64>();
        let total = if query.q.trim().is_empty() && query.scope.is_empty() {
            match query.group_id {
                None => all,
                Some(0) => ungrouped,
                Some(id) => groups.iter().find(|g| g.id == id).map_or(0, |g| g.count),
            }
        } else {
            filtered(
                "SELECT COUNT(*) FROM books b WHERE b.root_id=(SELECT id FROM active_root)",
                &query,
            )
            .build_query_scalar()
            .fetch_one(&mut *tx)
            .await?
        };
        let books = filtered(BOOKS, &query)
            .push(order)
            .push(" LIMIT ")
            .push_bind(query.limit.unwrap_or(36).clamp(1, 100))
            .push(" OFFSET ")
            .push_bind(query.offset)
            .build()
            .map(Book::row)
            .fetch_all(&mut *tx)
            .await?;
        let resume = if query.offset == 0
            && query.q.trim().is_empty()
            && query.group_id.is_none()
            && query.scope.is_empty()
        {
            sqlx::query(&format!("{BOOKS} AND b.read_at IS NOT NULL ORDER BY b.read_at DESC, b.added_at DESC,b.id LIMIT 1"))
                .map(Book::row).fetch_optional(&mut *tx).await?
        } else {
            None
        };
        tx.commit().await?;
        Ok(Shelf {
            groups,
            all,
            ungrouped,
            total,
            books,
            resume,
        })
    }

    pub async fn book(&self, id: &str) -> Result<Book> {
        sqlx::query(&format!("{BOOKS} AND b.id=?"))
            .bind(id)
            .map(Book::row)
            .fetch_optional(self.pool())
            .await?
            .ok_or_else(missing)
    }

    pub async fn save_book_group(&self, id: Option<i64>, name: &str) -> Result<i64> {
        let name = clean(name, 48)?;
        let query = if let Some(id) = id {
            sqlx::query_scalar("UPDATE book_groups SET name=? WHERE id=? AND root_id=(SELECT id FROM active_root) RETURNING id")
                .bind(name).bind(id)
        } else {
            sqlx::query_scalar("INSERT INTO book_groups(root_id,name) VALUES((SELECT id FROM active_root),?) RETURNING id").bind(name)
        };
        let group = query
            .fetch_optional(self.pool())
            .await
            .map_err(|e| match e {
                sqlx::Error::Database(ref err) if err.is_unique_violation() => {
                    CoreError::conflict("分组名称已存在")
                }
                e => e.into(),
            })?
            .ok_or_else(|| CoreError::not_found("分组不存在"))?;
        self.publish("books");
        Ok(group)
    }

    pub async fn delete_book_group(&self, id: i64) -> Result<()> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        check_group(&mut tx, Some(id)).await?;
        sqlx::query("UPDATE books SET group_id=NULL WHERE root_id=(SELECT id FROM active_root) AND group_id=?")
            .bind(id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM book_groups WHERE id=? AND root_id=(SELECT id FROM active_root)")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.publish("books");
        Ok(())
    }

    pub async fn move_books(&self, ids: &[String], group: Option<i64>) -> Result<()> {
        if ids.is_empty() || ids.len() > 100 {
            return Err(CoreError::bad_request("请选择 1 到 100 本书"));
        }
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        check_group(&mut tx, group).await?;
        let mut sql = QueryBuilder::<Sqlite>::new("UPDATE books SET group_id=");
        sql.push_bind(group)
            .push(" WHERE root_id=(SELECT id FROM active_root) AND id IN (");
        let mut selected = sql.separated(",");
        for id in ids {
            selected.push_bind(id);
        }
        let result = sql.push(")").build().execute(&mut *tx).await?;
        if result.rows_affected() != ids.len() as u64 {
            return Err(CoreError::conflict("所选书籍已变更，请刷新后重试"));
        }
        tx.commit().await?;
        self.publish("books");
        Ok(())
    }

    pub async fn edit_book(&self, id: &str, edit: BookEdit) -> Result<()> {
        let title = clean(&edit.title, 200)?;
        let author = if edit.author.trim().is_empty() {
            ""
        } else {
            clean(&edit.author, 100)?
        };
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        check_group(&mut tx, edit.group_id).await?;
        if sqlx::query("UPDATE books SET title=?,author=?,group_id=? WHERE root_id=(SELECT id FROM active_root) AND id=?")
            .bind(title).bind(author).bind(edit.group_id).bind(id).execute(&mut *tx).await?.rows_affected()==0 {
            return Err(missing());
        }
        tx.commit().await?;
        self.publish("books");
        Ok(())
    }

    pub(super) fn storage(&self, key: &str) -> Result<PathBuf> {
        if !key.starts_with("book-") || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(missing());
        }
        Ok(self.inner.config.data_dir.join("books").join(key))
    }

    pub async fn remove_book(&self, id: &str) -> Result<()> {
        let key: String = sqlx::query_scalar("DELETE FROM books WHERE root_id=(SELECT id FROM active_root) AND id=? RETURNING storage_key")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(missing)?;
        self.publish("books");
        if key.starts_with("web-") {
            self.publish("book-sources");
            return Ok(());
        }
        let dir = self.storage(&key)?;
        for name in ["original", "text"] {
            if let Err(e) = fs::remove_file(dir.join(name)).await {
                if e.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(%e, "无法移除书架副本");
                }
            }
        }
        if let Err(e) = fs::remove_dir(dir).await {
            tracing::warn!(%e, "无法移除书架目录");
        }
        Ok(())
    }
}
