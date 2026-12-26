use crate::error::CoreError;
use crate::models::{now_ms, FileTagsResponse, TagRef};
use crate::modules::files::paths::{file_key, resolve_existing};
use sha2::{Digest, Sha256};
use sqlx::{Row, SqlitePool};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

pub const MAX_TAG_CHARS: usize = 24;
pub const MAX_TAGS_PER_FILE: usize = 20;

const TAG_COLORS: &[&str] = &[
    "#0A84FF", "#5E5CE6", "#30B0C7", "#32ADE6", "#FF9F0A", "#FF375F", "#BF5AF2", "#248A3D",
];

fn collapse_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_was_space = false;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !last_was_space && !out.is_empty() {
                out.push(' ');
            }
            last_was_space = true;
        } else {
            out.push(ch);
            last_was_space = false;
        }
    }
    out.trim_end().to_string()
}

/// NFKC-normalize, strip leading `#`, trim and collapse whitespace.
pub fn normalize_tag_input(input: &str) -> String {
    let normalized: String = input.nfkc().collect();
    let mut current = normalized.as_str();
    loop {
        let trimmed = current.trim_start();
        if let Some(rest) = trimmed.strip_prefix('#') {
            current = rest;
        } else {
            current = trimmed;
            break;
        }
    }
    collapse_whitespace(current)
}

pub fn tag_key_from_input(input: &str) -> Result<String, CoreError> {
    let display = normalize_tag_input(input);
    if display.is_empty() {
        return Err(CoreError::bad_request("标签不能为空"));
    }
    if display.chars().count() > MAX_TAG_CHARS {
        return Err(CoreError::bad_request(format!(
            "单个标签最多 {MAX_TAG_CHARS} 个字符"
        )));
    }
    Ok(display.to_lowercase())
}

pub fn tag_color(key: &str) -> &'static str {
    let digest = Sha256::digest(key.as_bytes());
    let idx = digest[0] as usize % TAG_COLORS.len();
    TAG_COLORS[idx]
}

pub(crate) async fn tags_for_logical(
    pool: &SqlitePool,
    rel: &str,
) -> Result<FileTagsResponse, CoreError> {
    let file_key_value = file_key(rel);
    let rows = sqlx::query(
        "SELECT t.name AS name, t.color AS color FROM file_tags ft \
         JOIN tags t ON t.id = ft.tag_id WHERE ft.root_id=(SELECT id FROM active_root) AND ft.file_key = ? ORDER BY t.key COLLATE NOCASE ASC",
    )
    .bind(&file_key_value)
    .fetch_all(pool)
    .await?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(TagRef {
            name: row.try_get("name")?,
            color: row.try_get("color")?,
        });
    }
    Ok(FileTagsResponse {
        path: rel.to_string(),
        tags,
    })
}

pub async fn get_file_tags(
    pool: &SqlitePool,
    root: &Path,
    rel: &str,
) -> Result<FileTagsResponse, CoreError> {
    let root = root.to_path_buf();
    let rel_owned = rel.to_string();
    let (norm, canonical) =
        tokio::task::spawn_blocking(move || resolve_existing(&root, &rel_owned))
            .await
            .map_err(|e| CoreError::bad_request(format!("读取文件失败: {e}")))??;
    if !canonical.is_file() {
        return Err(CoreError::bad_request("只能给普通文件添加标签"));
    }
    tags_for_logical(pool, &norm).await
}

pub async fn add_file_tag(
    pool: &SqlitePool,
    root: &Path,
    rel: &str,
    name: &str,
) -> Result<FileTagsResponse, CoreError> {
    let root_owned = root.to_path_buf();
    let rel_owned = rel.to_string();
    let (norm, canonical) =
        tokio::task::spawn_blocking(move || resolve_existing(&root_owned, &rel_owned))
            .await
            .map_err(|e| CoreError::bad_request(format!("读取文件失败: {e}")))??;
    if !canonical.is_file() {
        return Err(CoreError::bad_request("只能给普通文件添加标签"));
    }
    add_file_tag_for_logical(pool, &norm, name).await
}

pub(crate) async fn add_file_tag_for_logical(
    pool: &SqlitePool,
    rel: &str,
    name: &str,
) -> Result<FileTagsResponse, CoreError> {
    let display = normalize_tag_input(name);
    let key = tag_key_from_input(name)?;
    let fk = file_key(rel);
    let now = now_ms();
    // Acquire the write lock up front. A deferred transaction that starts with
    // a read and upgrades later can fail immediately with SQLITE_BUSY when two
    // tag edits race, without waiting for busy_timeout. BEGIN IMMEDIATE also
    // makes the per-file 20-tag limit check atomic across concurrent writers.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing_tag_id: Option<i64> = sqlx::query_scalar("SELECT id FROM tags WHERE key = ?")
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some(tag_id) = existing_tag_id {
        let already: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM file_tags WHERE root_id=(SELECT id FROM active_root) AND file_key = ? AND tag_id = ?)",
        )
        .bind(&fk)
        .bind(tag_id)
        .fetch_one(&mut *tx)
        .await?;
        if already {
            tx.commit().await?;
            return tags_for_logical(pool, rel).await;
        }
    }
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM file_tags WHERE root_id=(SELECT id FROM active_root) AND file_key = ?")
        .bind(&fk)
        .fetch_one(&mut *tx)
        .await?;
    if count >= MAX_TAGS_PER_FILE as i64 {
        return Err(CoreError::bad_request(format!(
            "每个文件最多添加 {MAX_TAGS_PER_FILE} 个标签"
        )));
    }
    let tag_id = if let Some(id) = existing_tag_id {
        id
    } else {
        let color = tag_color(&key);
        sqlx::query(
            "INSERT INTO tags(name, key, color, created_at) VALUES(?, ?, ?, ?) \
             ON CONFLICT(key) DO NOTHING",
        )
        .bind(&display)
        .bind(&key)
        .bind(color)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        sqlx::query_scalar("SELECT id FROM tags WHERE key = ?")
            .bind(&key)
            .fetch_one(&mut *tx)
            .await?
    };
    sqlx::query(
        "INSERT OR IGNORE INTO file_tags(root_id,file_key, tag_id, file_rel, created_at) VALUES((SELECT id FROM active_root),?, ?, ?, ?)",
    )
    .bind(&fk)
    .bind(tag_id)
    .bind(rel)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    tags_for_logical(pool, rel).await
}

pub async fn remove_file_tag(
    pool: &SqlitePool,
    root: &Path,
    rel: &str,
    name: &str,
) -> Result<FileTagsResponse, CoreError> {
    let root_owned = root.to_path_buf();
    let rel_owned = rel.to_string();
    let (norm, canonical) =
        tokio::task::spawn_blocking(move || resolve_existing(&root_owned, &rel_owned))
            .await
            .map_err(|e| CoreError::bad_request(format!("读取文件失败: {e}")))??;
    if !canonical.is_file() {
        return Err(CoreError::bad_request("只能操作普通文件的标签"));
    }
    remove_file_tag_for_logical(pool, &norm, name).await
}

pub(crate) async fn remove_file_tag_for_logical(
    pool: &SqlitePool,
    rel: &str,
    name: &str,
) -> Result<FileTagsResponse, CoreError> {
    let key = tag_key_from_input(name)?;
    let fk = file_key(rel);
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let tag_id: Option<i64> = sqlx::query_scalar("SELECT id FROM tags WHERE key = ?")
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some(tag_id) = tag_id {
        sqlx::query("DELETE FROM file_tags WHERE root_id=(SELECT id FROM active_root) AND file_key = ? AND tag_id = ?")
            .bind(&fk)
            .bind(tag_id)
            .execute(&mut *tx)
            .await?;
        // Drop dictionary entries whose last reference is gone.
        sqlx::query(
            "DELETE FROM tags WHERE id = ? \
             AND NOT EXISTS(SELECT 1 FROM file_tags WHERE tag_id = ?) \
             AND NOT EXISTS(SELECT 1 FROM video_tags WHERE tag_id = ?)",
        )
        .bind(tag_id)
        .bind(tag_id)
        .bind(tag_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    tags_for_logical(pool, rel).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tag_normalization_matches_the_spec() {
        assert_eq!(normalize_tag_input("  # 旅行 "), "旅行");
        assert_eq!(normalize_tag_input("##  My   TAG "), "My TAG");
        assert_eq!(normalize_tag_input("ＡＢＣ　１２３"), "ABC 123");
        assert_eq!(tag_key_from_input("My  TAG").unwrap(), "my tag");
        assert_eq!(tag_key_from_input("旅行").unwrap(), "旅行");
        assert!(tag_key_from_input("   ").is_err());
        assert!(tag_key_from_input(&"字".repeat(25)).is_err());
        assert!(tag_key_from_input(&"字".repeat(24)).is_ok());
    }
}
