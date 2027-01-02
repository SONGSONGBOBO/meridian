//! Root-scoped bookshelf. Only the catalog knows the private storage keys.
mod archive;
mod catalog;
mod export;
mod output;
pub use export::BookExport;
pub use output::BookWindow;
mod import;
pub use import::TemporaryBook;
pub mod online;
mod reading;
mod text;

use crate::CoreError;
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, Row};

type Result<T> = std::result::Result<T, CoreError>;
pub const MAX_BOOK_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub id: String,
    pub title: String,
    pub author: String,
    pub original_name: String,
    pub format: String,
    pub size: i64,
    pub group_id: Option<i64>,
    pub encoding: Option<String>,
    pub sections: i64,
    pub section: i64,
    pub fraction: f64,
    pub read_at: Option<i64>,
    pub added_at: i64,
    pub current_title: Option<String>,
    pub online: Option<online::State>,
}

impl Book {
    fn row(row: SqliteRow) -> Self {
        Self {
            id: row.get("id"),
            title: row.get("title"),
            author: row.get("author"),
            original_name: row.get("original_name"),
            format: row.get("format"),
            size: row.get("size"),
            group_id: row.get("group_id"),
            encoding: row.get("encoding"),
            sections: row.get("sections"),
            section: row.get("section"),
            fraction: row.get("fraction"),
            read_at: row.get("read_at"),
            added_at: row.get("added_at"),
            current_title: row.get("current_title"),
            online: online::State::read(&row),
        }
    }
}

#[derive(Serialize)]
pub struct Group {
    pub id: i64,
    pub name: String,
    pub count: i64,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ShelfQuery {
    pub scope: String,
    pub group_id: Option<i64>, // 0 = ungrouped
    pub q: String,
    pub sort: String,
    pub offset: u32,
    pub limit: Option<u32>,
}

#[derive(Serialize)]
pub struct Shelf {
    pub groups: Vec<Group>,
    pub all: i64,
    pub ungrouped: i64,
    pub total: i64,
    pub books: Vec<Book>,
    pub resume: Option<Book>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookEdit {
    pub title: String,
    pub author: String,
    pub group_id: Option<i64>,
}

#[derive(Serialize, Debug)]
pub struct Imported {
    pub id: String,
    pub duplicate: bool,
}

#[derive(Deserialize, Serialize)]
pub struct Position {
    pub section: i64,
    pub fraction: f64,
    pub sections: i64,
}

#[derive(Deserialize)]
pub struct Bookmark {
    #[serde(flatten)]
    pub position: Position,
    pub label: String,
}

#[derive(Serialize)]
pub struct Mark {
    pub section: i64,
    pub fraction: f64,
    pub label: String,
}

#[derive(Serialize)]
pub struct Chapter {
    pub section: i64,
    pub title: String,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Heading {
    pub section: i64,
    pub availability: String,
    pub can_save: bool,
    pub locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub title: String,
}

fn clean(value: &str, max: usize) -> Result<&str> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > max || value.chars().any(char::is_control) {
        return Err(CoreError::bad_request(format!(
            "请输入 1 到 {max} 个字符，不含控制字符"
        )));
    }
    Ok(value)
}

fn missing() -> CoreError {
    CoreError::not_found("书籍或文档不存在，可能已移出书架")
}

async fn check_group(conn: &mut sqlx::SqliteConnection, group: Option<i64>) -> Result<()> {
    if let Some(id) = group {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM book_groups WHERE root_id=(SELECT id FROM active_root) AND id=?)")
            .bind(id).fetch_one(conn).await?;
        if !exists {
            return Err(CoreError::not_found("分组不存在，请刷新书架"));
        }
    }
    Ok(())
}
