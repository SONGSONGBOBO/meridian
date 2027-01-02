//! SQLite connection, schema and incremental migrations.

use crate::config::CoreConfig;
use crate::models::DownloadTask;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
};
use sqlx::{Row, SqlitePool};
use std::time::Duration;

pub const DOWNLOAD_COLUMNS: &str = "id, parse_id, video_id, url, title, uploader, extractor, source_id, \
    thumbnail_url, duration_secs, format_key, format_label, format_selector, merge_ext, engine, \
    download_dir, status, error, downloaded_bytes, total_bytes, speed_bps, eta_secs, fragment_threads, \
    output_stem, page_url, file_name, file_rel, file_size, created_at, started_at, updated_at, \
    finished_at, archived_at, retry_count, retry_at, replace_path, replace_version, replacement_note";

const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS upload_sessions (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, root_id TEXT NOT NULL, destination TEXT NOT NULL,
        spec TEXT NOT NULL, size INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
        touched INTEGER NOT NULL, result TEXT,
        UNIQUE(owner, root_id, destination, spec)
    )",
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
        engine TEXT NOT NULL DEFAULT 'yt-dlp',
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
        engine TEXT NOT NULL DEFAULT 'yt-dlp',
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
    "CREATE TABLE IF NOT EXISTS clipboard_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        source_device_id TEXT,
        source_name TEXT NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_items_order ON clipboard_items(pinned DESC, created_at DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_items_hash ON clipboard_items(content_hash)",
    "CREATE INDEX IF NOT EXISTS idx_clipboard_items_shared ON clipboard_items(shared, created_at DESC)",
    "CREATE TABLE IF NOT EXISTS library_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        file_name TEXT NOT NULL,
        category TEXT NOT NULL,
        file_kind TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        modified_at INTEGER NOT NULL DEFAULT 0,
        scanned_at INTEGER NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS idx_library_files_category ON library_files(category)",
    "CREATE TABLE IF NOT EXISTS share_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        updated_at INTEGER NOT NULL
    )",
    "CREATE TABLE IF NOT EXISTS remote_roots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    )",
];

const MEDIA_INDEXES: &[(&str, &str)] = &[
    (
        "idx_videos_order",
        "CREATE INDEX IF NOT EXISTS idx_videos_order ON videos(last_parsed_at DESC,id DESC)",
    ),
    (
        "idx_videos_video_order",
        "CREATE INDEX IF NOT EXISTS idx_videos_video_order ON videos(last_parsed_at DESC,id DESC) WHERE media_kind='video'",
    ),
    (
        "idx_library_files_time",
        "CREATE INDEX IF NOT EXISTS idx_library_files_time ON library_files(root_id,modified_at DESC,id ASC)",
    ),
    (
        "idx_library_files_category_time",
        "CREATE INDEX IF NOT EXISTS idx_library_files_category_time ON library_files(root_id,category,modified_at DESC,id ASC)",
    ),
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
    // Bind a root to every connection, including new ones opened after idle
    // eviction. A staged desktop switch can have two pools for one database.
    let root_id = root_identity(&config.root_dir);
    let pool = SqlitePoolOptions::new()
        .after_connect(move |conn, _| {
            let id = root_id.clone();
            Box::pin(async move {
                sqlx::query("CREATE TEMP TABLE active_root(id TEXT PRIMARY KEY)")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("INSERT INTO active_root VALUES(?)")
                    .bind(id)
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .max_connections(8)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await?;
    migrate(&pool, config).await?;
    Ok(pool)
}

pub(crate) fn root_identity(path: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(path.as_os_str().as_encoded_bytes()))
}

// All three tables are replaced in one transaction. Keep unassigned legacy
// rows isolated when an existing installation has no recorded root.
async fn migrate_file_scope(pool: &SqlitePool, config: &CoreConfig) -> Result<(), sqlx::Error> {
    // VACUUM INTO exports a consistent snapshot including WAL contents.
    // Only existing user data needs a backup, never an empty first run.
    let needs_backup:bool=sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('file_tags') WHERE name='root_id')
        AND (EXISTS(SELECT 1 FROM file_tags) OR EXISTS(SELECT 1 FROM file_links) OR EXISTS(SELECT 1 FROM library_files))")
        .fetch_one(pool).await?;
    if needs_backup {
        let backup = config.data_dir.join(format!(
            "before-root-migration-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        sqlx::query("VACUUM INTO ?")
            .bind(super::settings::display_path(&backup))
            .execute(pool)
            .await?;
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let scoped: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('file_tags') WHERE name='root_id')",
    )
    .fetch_one(&mut *tx)
    .await?;
    if !scoped {
        let previous: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key='desktop_root_dir'")
                .fetch_optional(&mut *tx)
                .await?;
        let has_legacy: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM file_tags) OR EXISTS(SELECT 1 FROM file_links) OR EXISTS(SELECT 1 FROM library_files)",
        )
        .fetch_one(&mut *tx)
        .await?;
        let legacy = match previous {
            Some(p) => std::fs::canonicalize(p)
                .map(|p| root_identity(&p))
                .unwrap_or_else(|_| "unassigned".into()),
            None if has_legacy => "unassigned".into(),
            None => root_identity(&config.root_dir),
        };
        if legacy == "unassigned" {
            tracing::warn!("旧库没有可确认的共享目录，保留未归属的文件标签和关联");
        }
        // The default used by older importers contains only a hex digest or
        // the literal "unassigned". Live writers always use active_root.
        for (name,columns,definition) in [
            ("file_tags","file_key,tag_id,file_rel,created_at","file_key TEXT NOT NULL, tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, file_rel TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(root_id,file_key,tag_id)"),
            ("file_links","file_key,video_id,file_rel,created_at","file_key TEXT NOT NULL, video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE, file_rel TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(root_id,file_key)"),
            ("library_files","id,path,file_name,category,file_kind,size,modified_at,scanned_at","id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, file_name TEXT NOT NULL, category TEXT NOT NULL, file_kind TEXT NOT NULL, size INTEGER NOT NULL, modified_at INTEGER NOT NULL, scanned_at INTEGER NOT NULL, search_text TEXT NOT NULL DEFAULT '', UNIQUE(root_id,path)"),
        ]{
            for sql in [
                format!("CREATE TABLE {name}_scoped(root_id TEXT NOT NULL DEFAULT '{legacy}',{definition})"),
                format!("INSERT INTO {name}_scoped({columns}) SELECT {columns} FROM {name}"),
                format!("DROP TABLE {name}"),
                format!("ALTER TABLE {name}_scoped RENAME TO {name}"),
            ]{sqlx::query(&sql).execute(&mut *tx).await?;}
        }
        sqlx::query("DELETE FROM settings WHERE key='library_last_scan_at'")
            .execute(&mut *tx)
            .await?;
    }
    for sql in [
        "CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag_id)",
        "CREATE INDEX IF NOT EXISTS idx_file_links_path ON file_links(root_id,file_rel)",
        "CREATE INDEX IF NOT EXISTS idx_file_links_video ON file_links(root_id,video_id,file_rel COLLATE NOCASE,file_rel)",
        "CREATE INDEX IF NOT EXISTS idx_library_files_category ON library_files(root_id,category)",
        // Backfill once on upgrade, then keep category totals in the same
        // transactions as indexed files (including pruning and journal repair).
        "CREATE TABLE IF NOT EXISTS library_counts(root_id TEXT NOT NULL,category TEXT NOT NULL,
            n INTEGER NOT NULL,PRIMARY KEY(root_id,category)) WITHOUT ROWID",
        "CREATE TRIGGER IF NOT EXISTS library_count_add AFTER INSERT ON library_files BEGIN
            INSERT INTO library_counts VALUES(new.root_id,new.category,1)
            ON CONFLICT(root_id,category) DO UPDATE SET n=n+1; END",
        "CREATE TRIGGER IF NOT EXISTS library_count_remove AFTER DELETE ON library_files BEGIN
            UPDATE library_counts SET n=n-1 WHERE root_id=old.root_id AND category=old.category; END",
        "CREATE TRIGGER IF NOT EXISTS library_count_change AFTER UPDATE OF category,root_id ON library_files
            WHEN new.category<>old.category OR new.root_id<>old.root_id BEGIN
            UPDATE library_counts SET n=n-1 WHERE root_id=old.root_id AND category=old.category;
            INSERT INTO library_counts VALUES(new.root_id,new.category,1)
            ON CONFLICT(root_id,category) DO UPDATE SET n=n+1; END",
        "CREATE TABLE IF NOT EXISTS root_bindings(id TEXT PRIMARY KEY, path TEXT NOT NULL)",
        "INSERT OR IGNORE INTO root_bindings(id,path) SELECT id,path FROM remote_roots",
        "CREATE TABLE IF NOT EXISTS file_operations(id TEXT PRIMARY KEY, root_id TEXT NOT NULL, old_path TEXT NOT NULL, new_path TEXT)",
    ]{sqlx::query(sql).execute(&mut *tx).await?;}
    let counts_exist: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM library_counts)")
        .fetch_one(&mut *tx)
        .await?;
    if !counts_exist {
        sqlx::query(
            "INSERT INTO library_counts(root_id,category,n)
             SELECT root_id,category,COUNT(*) FROM library_files GROUP BY root_id,category",
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

async fn migrate(pool: &SqlitePool, config: &CoreConfig) -> Result<(), sqlx::Error> {
    for statement in SCHEMA {
        sqlx::query(statement).execute(pool).await?;
    }
    migrate_file_scope(pool, config).await?;
    // Recording recovery starts as soon as a router is built. Its initial
    // catalogue read must not perform DDL during another module's first write.
    #[cfg(feature = "videos")]
    {
        sqlx::query("CREATE TABLE IF NOT EXISTS live_tv (root_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, body TEXT NOT NULL)").execute(pool).await?;
        sqlx::query("CREATE TABLE IF NOT EXISTS live_guide (root_id TEXT NOT NULL, source TEXT NOT NULL, tvg TEXT NOT NULL, programs TEXT NOT NULL, PRIMARY KEY(root_id,source,tvg))").execute(pool).await?;
    }
    #[cfg(feature = "music")]
    sqlx::raw_sql(include_str!("../modules/music/schema.sql"))
        .execute(pool)
        .await?;
    #[cfg(feature = "books")]
    sqlx::raw_sql(include_str!("../modules/books/schema.sql"))
        .execute(pool)
        .await?;
    let has_replacement_id: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('file_operations') WHERE name='replacement_job_id')").fetch_one(pool).await?;
    if !has_replacement_id {
        sqlx::query("ALTER TABLE file_operations ADD COLUMN replacement_job_id TEXT")
            .execute(pool)
            .await?;
    }
    ensure_parse_scheduler(pool).await?;
    ensure_download_queue_seq(pool).await?;
    ensure_download_engine(pool).await?;
    ensure_videos_media_kind(pool).await?;
    ensure_empty_media_indexes(pool).await?;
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
        ("schema_version", "2"),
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
    sqlx::query("UPDATE settings SET value='2' WHERE key='schema_version' AND value='1'")
        .execute(pool)
        .await?;
    Ok(())
}

async fn ensure_empty_media_indexes(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let empty: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS(SELECT 1 FROM videos LIMIT 1)
            AND NOT EXISTS(SELECT 1 FROM library_files LIMIT 1)",
    )
    .fetch_one(pool)
    .await?;
    if !empty {
        return Ok(());
    }
    for (name, sql) in MEDIA_INDEXES {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name=?)",
        )
        .bind(name)
        .fetch_one(pool)
        .await?;
        if exists {
            continue;
        }
        sqlx::query(sql).execute(pool).await?;
    }
    Ok(())
}

/// Explicit maintenance upgrades missing order indexes on an existing library.
#[cfg(any(feature = "library", test))]
pub(crate) async fn ensure_media_indexes(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    for (_, sql) in MEDIA_INDEXES {
        sqlx::query(sql).execute(pool).await?;
    }
    Ok(())
}

async fn ensure_parse_scheduler(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let fields: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('parse_items')")
            .fetch_all(&mut *tx)
            .await?;
    for (name, definition) in [
        ("attempt", "INTEGER NOT NULL DEFAULT 0"),
        ("retry_at", "INTEGER"),
        ("deadline_at", "INTEGER"),
        ("error_kind", "TEXT"),
        ("parse_engine", "TEXT"),
    ] {
        if !fields.iter().any(|field| field == name) {
            sqlx::query(&format!(
                "ALTER TABLE parse_items ADD COLUMN {name} {definition}"
            ))
            .execute(&mut *tx)
            .await?;
        }
    }
    for sql in [
        "CREATE TABLE IF NOT EXISTS parse_attempts(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            parse_id TEXT NOT NULL REFERENCES parse_items(id) ON DELETE CASCADE,
            queue_seq INTEGER NOT NULL, attempt INTEGER NOT NULL,
            engine TEXT NOT NULL, version TEXT, status TEXT NOT NULL, error_kind TEXT, error TEXT,
            started_at INTEGER NOT NULL, finished_at INTEGER)",
        "CREATE INDEX IF NOT EXISTS idx_parse_attempts ON parse_attempts(parse_id,id DESC)",
        "CREATE TRIGGER IF NOT EXISTS prune_parse_attempts AFTER UPDATE OF finished_at ON parse_attempts
         WHEN NEW.finished_at IS NOT NULL AND
             (SELECT json_extract(value,'$.parseHistoryLimit') FROM settings WHERE key='parse_settings') > 0
         BEGIN
           DELETE FROM parse_attempts WHERE id IN (
               SELECT id FROM parse_attempts WHERE parse_id=NEW.parse_id AND finished_at IS NOT NULL
               ORDER BY id DESC LIMIT -1 OFFSET
               (SELECT json_extract(value,'$.parseHistoryLimit') FROM settings WHERE key='parse_settings')
           );
         END",
        "CREATE TABLE IF NOT EXISTS parse_site_pauses(site TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)",
        "CREATE INDEX IF NOT EXISTS idx_parse_wait ON parse_items(deadline_at) WHERE status='retry_wait'",
    ]{sqlx::query(sql).execute(&mut *tx).await?;}
    // Keep the last verifiable failure when upgrading. Earlier attempts were
    // overwritten by old versions, so do not invent an engine or attempt number.
    if !fields.iter().any(|field| field == "attempt") {
        sqlx::query("INSERT INTO parse_attempts(parse_id,queue_seq,attempt,engine,status,error,started_at,finished_at)
            SELECT id,queue_seq,0,'legacy','error',error,started_at,finished_at FROM parse_items
            WHERE status='error' AND error IS NOT NULL AND started_at IS NOT NULL AND finished_at IS NOT NULL")
            .execute(&mut *tx).await?;
    }
    tx.commit().await
}

/// Incremental migration: add the parse/download engine column to both
/// download tables. Existing rows are yt-dlp jobs.
async fn ensure_download_engine(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    for table in ["download_jobs", "download_history"] {
        let columns: Vec<String> =
            sqlx::query_scalar(&format!("SELECT name FROM pragma_table_info('{table}')"))
                .fetch_all(pool)
                .await?;
        for (key, ty) in [
            ("retry_count", "INTEGER NOT NULL DEFAULT 0"),
            ("retry_at", "INTEGER"),
            ("replace_path", "TEXT"),
            ("replace_version", "TEXT"),
            ("replacement_note", "TEXT"),
            ("transfer_root", "TEXT"),
            ("publish_path", "TEXT"),
            ("publish_error", "TEXT"),
            ("publish_size", "INTEGER"),
        ] {
            if table == "download_history"
                && !key.starts_with("retry_")
                && !key.starts_with("replace")
            {
                continue;
            }
            if !columns.iter().any(|name| name == key) {
                sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN {key} {ty}"))
                    .execute(pool)
                    .await?;
            }
        }
        if !columns.iter().any(|name| name == "engine") {
            sqlx::query(&format!(
                "ALTER TABLE {table} ADD COLUMN engine TEXT NOT NULL DEFAULT 'yt-dlp'"
            ))
            .execute(pool)
            .await?;
        }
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
    let migrated: Option<String> =
        sqlx::query_scalar("SELECT value FROM schema_meta WHERE key = 'videos_media_kind_v1'")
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
    let engine: Option<String> = row.try_get("engine").unwrap_or(None);
    Ok(DownloadTask {
        replace_path: row.try_get("replace_path")?,
        replace_version: row.try_get("replace_version")?,
        replacement_note: row.try_get("replacement_note")?,
        retry_count: row.try_get::<i64, _>("retry_count")?.max(0) as u32,
        retry_at: row.try_get("retry_at")?,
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
        engine: engine
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(crate::models::default_engine),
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

    #[tokio::test]
    async fn populated_database_skips_optional_indexes_until_maintenance() {
        let dir = tempfile::tempdir().unwrap();
        let config = CoreConfig::new(dir.path().join("share"), dir.path().join("data"));
        let pool = connect(&config).await.unwrap();
        let initial: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
             ('idx_videos_order','idx_videos_video_order','idx_library_files_time',
              'idx_library_files_category_time')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(initial, 4);
        sqlx::query(
            "INSERT INTO videos(extractor,source_id,title,webpage_url,metadata_json,first_seen_at,last_parsed_at)
             VALUES('demo','one','One','','{}',1,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for index in [
            "idx_videos_order",
            "idx_videos_video_order",
            "idx_library_files_time",
            "idx_library_files_category_time",
        ] {
            sqlx::query(&format!("DROP INDEX IF EXISTS {index}"))
                .execute(&pool)
                .await
                .unwrap();
        }

        migrate(&pool, &config).await.unwrap();
        let indexes = |pool: SqlitePool| async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
                 ('idx_videos_order','idx_videos_video_order','idx_library_files_time',
                  'idx_library_files_category_time')",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        assert_eq!(indexes(pool.clone()).await, 0);
        ensure_media_indexes(&pool).await.unwrap();
        assert_eq!(indexes(pool.clone()).await, 4);
    }
}
