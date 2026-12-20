//! SQLite connection, schema and incremental migrations.

use crate::config::CoreConfig;
use crate::models::DownloadTask;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous};
use sqlx::{Row, SqlitePool};
use std::time::Duration;

pub const DOWNLOAD_COLUMNS: &str = "id, parse_id, video_id, url, title, uploader, extractor, source_id, \
    thumbnail_url, duration_secs, format_key, format_label, format_selector, merge_ext, download_dir, \
    status, error, downloaded_bytes, total_bytes, speed_bps, eta_secs, fragment_threads, output_stem, \
    page_url, file_name, file_rel, file_size, created_at, started_at, updated_at, finished_at, archived_at";

const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS videos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        extractor TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        uploader TEXT,
        duration_secs REAL,
        upload_date TEXT,
        view_count INTEGER,
        description TEXT,
        webpage_url TEXT NOT NULL,
        thumbnail_url TEXT,
        is_live INTEGER NOT NULL DEFAULT 0,
        formats_count INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_parsed_at INTEGER NOT NULL,
        parsed_count INTEGER NOT NULL DEFAULT 1,
        media_kind TEXT NOT NULL DEFAULT 'video',
        UNIQUE(extractor, source_id)
    )",
    "CREATE INDEX IF NOT EXISTS idx_videos_uploader ON videos(uploader)",
    "CREATE INDEX IF NOT EXISTS idx_videos_extractor ON videos(extractor)",
    "CREATE INDEX IF NOT EXISTS idx_videos_upload_date ON videos(upload_date)",
    "CREATE INDEX IF NOT EXISTS idx_videos_last_parsed ON videos(last_parsed_at)",
    "CREATE TABLE IF NOT EXISTS parse_items (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        video_id INTEGER,
        info_json TEXT,
        queue_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        download_job_id TEXT
    )",
    "CREATE INDEX IF NOT EXISTS idx_parse_current ON parse_items(archived_at, status, queue_seq)",
    "CREATE INDEX IF NOT EXISTS idx_parse_url ON parse_items(url, archived_at)",
    "CREATE TABLE IF NOT EXISTS tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS file_tags (
        file_key TEXT NOT NULL,
        tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        file_rel TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(file_key, tag_id)
    )",
    "CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag_id)",
    "CREATE TABLE IF NOT EXISTS video_tags (
        video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
        tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(video_id, tag_id)
    )",
    "CREATE TABLE IF NOT EXISTS file_links (
        file_key TEXT PRIMARY KEY,
        video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
        file_rel TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS download_jobs (
        id TEXT PRIMARY KEY,
        parse_id TEXT,
        video_id INTEGER,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        uploader TEXT,
        extractor TEXT NOT NULL,
        source_id TEXT NOT NULL,
        thumbnail_url TEXT,
        duration_secs REAL,
        format_key TEXT NOT NULL,
        format_label TEXT NOT NULL,
        format_selector TEXT NOT NULL,
        merge_ext TEXT,
        download_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER,
        speed_bps REAL,
        eta_secs INTEGER,
        fragment_threads INTEGER NOT NULL DEFAULT 4,
        output_stem TEXT NOT NULL,
        page_url TEXT,
        file_name TEXT,
        file_rel TEXT,
        file_size INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        archived_at INTEGER,
        queue_seq INTEGER NOT NULL DEFAULT 0
    )",
    "CREATE INDEX IF NOT EXISTS idx_download_jobs_status ON download_jobs(status, created_at)",
    "CREATE TABLE IF NOT EXISTS download_history (
        id TEXT PRIMARY KEY,
        parse_id TEXT,
        video_id INTEGER,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        uploader TEXT,
        extractor TEXT NOT NULL,
        source_id TEXT NOT NULL,
        thumbnail_url TEXT,
        duration_secs REAL,
        format_key TEXT NOT NULL,
        format_label TEXT NOT NULL,
        format_selector TEXT NOT NULL,
        merge_ext TEXT,
        download_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER,
        speed_bps REAL,
        eta_secs INTEGER,
        fragment_threads INTEGER NOT NULL DEFAULT 4,
        output_stem TEXT NOT NULL,
        page_url TEXT,
        file_name TEXT,
        file_rel TEXT,
        file_size INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        archived_at INTEGER
    )",
    "CREATE INDEX IF NOT EXISTS idx_download_history_archived ON download_history(archived_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_download_history_parse ON download_history(id)",
    "CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )",
];

pub async fn connect(config: &CoreConfig) -> Result<SqlitePool, sqlx::Error> {
    tokio::fs::create_dir_all(&config.data_dir).await?;
    let db_path = config.db_path();
    let options = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await?;
    migrate(&pool, config).await?;
    Ok(pool)
}

async fn migrate(pool: &SqlitePool, config: &CoreConfig) -> Result<(), sqlx::Error> {
    for statement in SCHEMA {
        sqlx::query(statement).execute(pool).await?;
    }
    ensure_download_queue_seq(pool).await?;
    ensure_videos_media_kind(pool).await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_download_jobs_queue ON download_jobs(status, queue_seq)",
    )
    .execute(pool)
    .await?;
    let now = crate::models::now_ms();
    let default_max = config.initial_max_downloads.clamp(1, 8).to_string();
    let default_dir = normalize_default_dir(&config.default_download_dir);
    for (key, value) in [
        ("max_concurrent_downloads", default_max.as_str()),
        ("default_download_dir", default_dir.as_str()),
        ("schema_version", "1"),
    ] {
        sqlx::query(
            "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO NOTHING",
        )
        .bind(key)
        .bind(value)
        .bind(now)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// Incremental migration: add `videos.media_kind` and classify existing rows
/// once based on their stored yt-dlp metadata.
async fn ensure_videos_media_kind(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('videos')")
        .fetch_all(pool)
        .await?;
    if !columns.iter().any(|name| name == "media_kind") {
        sqlx::query("ALTER TABLE videos ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'video'")
            .execute(pool)
            .await?;
    }
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_videos_media_kind ON videos(media_kind)")
        .execute(pool)
        .await?;
    let migrated: Option<String> = sqlx::query_scalar(
        "SELECT value FROM schema_meta WHERE key = 'videos_media_kind_v1'",
    )
    .fetch_optional(pool)
    .await?;
    if migrated.is_some() {
        return Ok(());
    }
    let rows = sqlx::query("SELECT id, metadata_json FROM videos")
        .fetch_all(pool)
        .await?;
    for row in rows {
        let id: i64 = row.try_get("id")?;
        let metadata: Option<String> = row.try_get("metadata_json").ok();
        let kind = metadata
            .as_deref()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .map(|raw| crate::modules::media::parse::classify_media_kind(&raw))
            .unwrap_or("video");
        sqlx::query("UPDATE videos SET media_kind = ? WHERE id = ?")
            .bind(kind)
            .bind(id)
            .execute(pool)
            .await?;
    }
    sqlx::query(
        "INSERT INTO schema_meta(key, value) VALUES('videos_media_kind_v1', '1') \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Incremental migration for pre-`queue_seq` databases: add the column when
/// missing and backfill existing rows in their historical FIFO order
/// (`created_at, id`). Positive sequences are never rewritten.
async fn ensure_download_queue_seq(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('download_jobs')")
            .fetch_all(pool)
            .await?;
    let has_column = columns.iter().any(|name| name == "queue_seq");
    if !has_column {
        sqlx::query("ALTER TABLE download_jobs ADD COLUMN queue_seq INTEGER NOT NULL DEFAULT 0")
            .execute(pool)
            .await?;
    }
    let rows = sqlx::query(
        "SELECT id FROM download_jobs WHERE queue_seq IS NULL OR queue_seq <= 0 \
         ORDER BY created_at ASC, id ASC",
    )
    .fetch_all(pool)
    .await?;
    if rows.is_empty() {
        return Ok(());
    }
    let max_existing: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM download_jobs")
            .fetch_one(pool)
            .await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut seq = max_existing.max(0);
    for row in rows {
        let id: String = row.try_get("id")?;
        seq += 1;
        sqlx::query("UPDATE download_jobs SET queue_seq = ? WHERE id = ?")
            .bind(seq)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

fn normalize_default_dir(dir: &str) -> String {
    let trimmed = dir.trim().replace('\\', "/");
    let trimmed = trimmed.trim_matches('/');
    if trimmed.is_empty() {
        "Downloads".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn download_from_row(row: &SqliteRow) -> Result<DownloadTask, sqlx::Error> {
    let downloaded: i64 = row.try_get("downloaded_bytes")?;
    let total: Option<i64> = row.try_get("total_bytes")?;
    let eta: Option<i64> = row.try_get("eta_secs")?;
    let threads: i64 = row.try_get("fragment_threads")?;
    let file_size: Option<i64> = row.try_get("file_size")?;
    Ok(DownloadTask {
        id: row.try_get("id")?,
        parse_id: row.try_get("parse_id")?,
        video_id: row.try_get("video_id")?,
        url: row.try_get("url")?,
        title: row.try_get("title")?,
        uploader: row.try_get("uploader")?,
        extractor: row.try_get("extractor")?,
        source_id: row.try_get("source_id")?,
        thumbnail_url: row.try_get("thumbnail_url")?,
        duration_secs: row.try_get("duration_secs")?,
        format_key: row.try_get("format_key")?,
        format_label: row.try_get("format_label")?,
        format_selector: row.try_get("format_selector")?,
        merge_ext: row.try_get("merge_ext")?,
        download_dir: row.try_get("download_dir")?,
        status: row.try_get("status")?,
        error: row.try_get("error")?,
        downloaded_bytes: downloaded.max(0) as u64,
        total_bytes: total.map(|v| v.max(0) as u64),
        speed_bps: row.try_get("speed_bps")?,
        eta_secs: eta.map(|v| v.max(0) as u64),
        fragment_threads: threads.max(1) as u32,
        output_stem: row.try_get("output_stem")?,
        page_url: row.try_get("page_url")?,
        file_name: row.try_get("file_name")?,
        file_rel: row.try_get("file_rel")?,
        file_size: file_size.map(|v| v.max(0) as u64),
        created_at: row.try_get("created_at")?,
        started_at: row.try_get("started_at")?,
        updated_at: row.try_get("updated_at")?,
        finished_at: row.try_get("finished_at")?,
        archived_at: row.try_get("archived_at")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrations_are_idempotent_and_set_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = CoreConfig::new(dir.path().join("share"), dir.path().join("data"));
        config.initial_max_downloads = 4;
        let pool = connect(&config).await.unwrap();
        // Running migrations twice must not reset changed settings.
        sqlx::query("UPDATE settings SET value='6' WHERE key='max_concurrent_downloads'")
            .execute(&pool)
            .await
            .unwrap();
        migrate(&pool, &config).await.unwrap();
        let value: String =
            sqlx::query_scalar("SELECT value FROM settings WHERE key='max_concurrent_downloads'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(value, "6");
    }

    #[tokio::test]
    async fn queue_seq_migration_backfills_old_rows_in_created_order() {
        let dir = tempfile::tempdir().unwrap();
        let config = CoreConfig::new(dir.path().join("share"), dir.path().join("data"));
        std::fs::create_dir_all(&config.data_dir).unwrap();
        let db_path = config.db_path();
        let options = SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true);
        let legacy = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        // Old schema: download_jobs without queue_seq.
        sqlx::query(
            "CREATE TABLE download_jobs (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )",
        )
        .execute(&legacy)
        .await
        .unwrap();
        for (id, created_at) in [("dl_z", 1000), ("dl_a", 1000), ("dl_m", 900)] {
            sqlx::query("INSERT INTO download_jobs(id, status, created_at) VALUES(?, 'queued', ?)")
                .bind(id)
                .bind(created_at)
                .execute(&legacy)
                .await
                .unwrap();
        }
        legacy.close().await;

        let pool = connect(&config).await.unwrap();
        let rows = sqlx::query("SELECT id, queue_seq FROM download_jobs ORDER BY queue_seq ASC")
            .fetch_all(&pool)
            .await
            .unwrap();
        let got: Vec<(String, i64)> = rows
            .iter()
            .map(|row| (row.get("id"), row.get("queue_seq")))
            .collect();
        assert_eq!(
            got,
            vec![
                ("dl_m".to_string(), 1),
                ("dl_a".to_string(), 2),
                ("dl_z".to_string(), 3),
            ]
        );
        let index_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_download_jobs_queue'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(index_count, 1);

        // Re-running migrations must not change already migrated sequences.
        migrate(&pool, &config).await.unwrap();
        let after = sqlx::query("SELECT id, queue_seq FROM download_jobs ORDER BY queue_seq ASC")
            .fetch_all(&pool)
            .await
            .unwrap();
        let got_after: Vec<(String, i64)> = after
            .iter()
            .map(|row| (row.get("id"), row.get("queue_seq")))
            .collect();
        assert_eq!(got_after, got);
    }
}
