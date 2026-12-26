//! One-time import of the legacy `lan-files` SQLite archive.
//!
//! The old Node service stored videos, parse history, download history,
//! file links and tags in a different schema. This module reads that database
//! read-only and copies the rows into Meridian's schema while preserving
//! legacy IDs where possible (with lookup-based remapping when a source
//! already exists in the new database).

use crate::config::CoreConfig;
use crate::error::CoreError;
use crate::models::{now_ms, FormatOption, ParsedInfo};
use crate::modules::files::listing::bracket_tokens;
use crate::modules::files::tags::{normalize_tag_input, tag_color, tag_key_from_input};
use crate::modules::media::parse::build_output_stem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const LEGACY_IMPORT_MARKER: &str = "legacy_lanf_import_v1";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyImportSummary {
    pub source: String,
    pub videos: u32,
    pub parse_items: u32,
    pub download_history: u32,
    pub file_links: u32,
    pub tags: u32,
    pub file_tags: u32,
    pub skipped: u32,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn env_legacy_paths() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for key in ["MERIDIAN_LEGACY_DB", "LANF_DB"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim().trim_matches('"');
            if trimmed.is_empty() || trimmed == ":memory:" {
                continue;
            }
            let mut path = PathBuf::from(trimmed);
            if path.is_dir() {
                path = path.join("lan-files.sqlite");
            }
            out.push(path);
        }
    }
    out
}

/// Explicit legacy database paths (environment or `CoreConfig`), in priority order.
pub fn explicit_legacy_paths(config: &CoreConfig) -> Vec<PathBuf> {
    let mut out = env_legacy_paths();
    if let Some(path) = &config.legacy_db_path {
        out.push(path.clone());
    }
    out
}

/// Well-known legacy `lan-files` database locations on the current user's machine.
pub fn auto_legacy_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = home_dir() {
        for relative in [
            "Documents/deepseek-harness/default-workspace/lan-files/data/lan-files.sqlite",
            "Documents/deepseek-harness/lan-files/data/lan-files.sqlite",
            "Documents/lan-files/data/lan-files.sqlite",
            "Desktop/lan-files/data/lan-files.sqlite",
            "lan-files/data/lan-files.sqlite",
        ] {
            out.push(home.join(relative));
        }
    }
    let mut seen = std::collections::HashSet::new();
    out.into_iter().filter(|p| seen.insert(p.clone())).collect()
}

pub fn find_legacy_db(config: &CoreConfig) -> Option<PathBuf> {
    explicit_legacy_paths(config)
        .into_iter()
        .find(|p| p.is_file())
        .or_else(|| auto_legacy_candidates().into_iter().find(|p| p.is_file()))
}

async fn open_legacy_read_only(path: &Path) -> Result<SqlitePool, CoreError> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .busy_timeout(Duration::from_secs(3));
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(CoreError::from)
}

/// Find a drive/folder root that contains the files referenced by linked
/// legacy downloads. Used only when no explicit/saved shared root exists.
pub fn pick_root_with_legacy_files(roots: &[PathBuf], rels: &[String]) -> Option<PathBuf> {
    let mut best: Option<(usize, PathBuf)> = None;
    for root in roots {
        if !root.exists() {
            continue;
        }
        let mut hits = 0usize;
        for rel in rels {
            let rel = rel.replace('\\', "/");
            let rel = rel.trim_start_matches('/');
            if rel.is_empty() {
                continue;
            }
            if root.join(rel).is_file() {
                hits += 1;
            }
        }
        if hits > 0
            && best
                .as_ref()
                .map(|(count, _)| hits > *count)
                .unwrap_or(true)
        {
            let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.clone());
            best = Some((hits, canonical));
        }
    }
    best.map(|(_, root)| root)
}

pub async fn detect_legacy_share_root(path: &Path) -> Option<PathBuf> {
    let old = open_legacy_read_only(path).await.ok()?;
    let mut rels: Vec<String> = sqlx::query_scalar(
        "SELECT file_rel FROM file_links WHERE file_rel IS NOT NULL AND file_rel <> '' LIMIT 12",
    )
    .fetch_all(&old)
    .await
    .unwrap_or_default();
    if rels.is_empty() {
        rels = sqlx::query_scalar(
            "SELECT file_rel FROM download_history WHERE file_rel IS NOT NULL AND file_rel <> '' LIMIT 12",
        )
        .fetch_all(&old)
        .await
        .unwrap_or_default();
    }
    old.close().await;
    if rels.is_empty() {
        return None;
    }
    #[cfg(windows)]
    {
        let roots: Vec<PathBuf> = (b'A'..=b'Z')
            .map(|letter| PathBuf::from(format!("{}:\\", letter as char)))
            .filter(|root| root.exists())
            .collect();
        pick_root_with_legacy_files(&roots, &rels)
    }
    #[cfg(not(windows))]
    {
        pick_root_with_legacy_files(&[PathBuf::from("/")], &rels)
    }
}

async fn table_exists(pool: &SqlitePool, name: &str) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .bind(name)
    .fetch_one(pool)
    .await
    .map(|count| count > 0)
    .unwrap_or(false)
}

#[derive(Clone, Default)]
struct OldVideo {
    id: i64,
    extractor: String,
    source_id: String,
    title: String,
    uploader: Option<String>,
    duration: Option<f64>,
    description: Option<String>,
    upload_date: Option<String>,
    view_count: Option<i64>,
    webpage_url: String,
    thumbnail: Option<String>,
    is_live: bool,
    metadata_json: String,
    first_seen_at: i64,
    last_parsed_at: i64,
    parsed_count: i64,
}

#[derive(Clone, Default)]
struct OldParse {
    id: String,
    url: String,
    status: String,
    error: Option<String>,
    video_id: Option<i64>,
    info_json: Option<String>,
    queue_seq: i64,
    created_at: i64,
    queued_at: Option<i64>,
    started_at: Option<i64>,
    finished_at: Option<i64>,
    archived_at: Option<i64>,
    download_job_id: Option<String>,
}

#[derive(Clone, Default)]
struct OldHistory {
    id: String,
    url: String,
    title: String,
    thumbnail: Option<String>,
    uploader: Option<String>,
    extractor: Option<String>,
    format_id: Option<String>,
    dir: Option<String>,
    file_rel: Option<String>,
    file_name: Option<String>,
    status: String,
    error: Option<String>,
    downloaded: Option<i64>,
    total: Option<i64>,
    video_id: Option<i64>,
    parse_id: Option<String>,
    created_at: Option<i64>,
    started_at: Option<i64>,
    finished_at: Option<i64>,
    archived_at: Option<i64>,
}

#[derive(Clone, Default)]
struct OldLink {
    file_key: String,
    video_id: i64,
    file_rel: String,
    linked_at: i64,
}

#[derive(Clone, Default)]
struct OldTag {
    id: i64,
    name: String,
    color: Option<String>,
    created_at: Option<i64>,
}

#[derive(Clone, Default)]
struct OldFileTag {
    file_key: String,
    tag_id: i64,
    file_rel: String,
    created_at: i64,
}

#[derive(Clone, Default)]
struct OldVideoTag {
    video_id: i64,
    tag_id: i64,
    created_at: i64,
}

fn clean_optional(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn clean_text(value: Option<String>) -> String {
    clean_optional(value).unwrap_or_default()
}

async fn load_old_videos(old: &SqlitePool) -> Result<Vec<OldVideo>, CoreError> {
    let rows = sqlx::query(
        "SELECT id, extractor, source_id, title, uploader, duration, description, upload_date, \
         view_count, webpage_url, thumbnail, is_live, metadata_json, first_seen_at, \
         last_parsed_at, parsed_count FROM videos",
    )
    .fetch_all(old)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(OldVideo {
            id: row.try_get::<Option<i64>, _>("id")?.unwrap_or(0),
            extractor: clean_text(row.try_get("extractor")?),
            source_id: clean_text(row.try_get("source_id")?),
            title: clean_text(row.try_get("title")?),
            uploader: clean_optional(row.try_get("uploader")?),
            duration: row
                .try_get::<Option<f64>, _>("duration")?
                .filter(|v| v.is_finite() && *v > 0.0),
            description: clean_optional(row.try_get("description")?),
            upload_date: clean_optional(row.try_get("upload_date")?),
            view_count: row
                .try_get::<Option<i64>, _>("view_count")?
                .filter(|v| *v >= 0),
            webpage_url: clean_text(row.try_get("webpage_url")?),
            thumbnail: clean_optional(row.try_get("thumbnail")?),
            is_live: row.try_get::<Option<i64>, _>("is_live")?.unwrap_or(0) != 0,
            metadata_json: row
                .try_get::<Option<String>, _>("metadata_json")?
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "{}".to_string()),
            first_seen_at: row.try_get::<Option<i64>, _>("first_seen_at")?.unwrap_or(0),
            last_parsed_at: row
                .try_get::<Option<i64>, _>("last_parsed_at")?
                .unwrap_or(0),
            parsed_count: row
                .try_get::<Option<i64>, _>("parsed_count")?
                .unwrap_or(1)
                .max(1),
        });
    }
    Ok(out)
}

async fn load_old_parses(old: &SqlitePool) -> Result<Vec<OldParse>, CoreError> {
    if !table_exists(old, "parse_items").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT id, url, status, error, video_id, info_json, queue_seq, created_at, queued_at, \
         started_at, finished_at, archived_at, download_job_id FROM parse_items",
    )
    .fetch_all(old)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(OldParse {
            id: clean_text(row.try_get("id")?),
            url: clean_text(row.try_get("url")?),
            status: clean_text(row.try_get("status")?),
            error: clean_optional(row.try_get("error")?),
            video_id: row.try_get("video_id")?,
            info_json: row.try_get::<Option<String>, _>("info_json")?,
            queue_seq: row.try_get::<Option<i64>, _>("queue_seq")?.unwrap_or(0),
            created_at: row.try_get::<Option<i64>, _>("created_at")?.unwrap_or(0),
            queued_at: row.try_get("queued_at")?,
            started_at: row.try_get("started_at")?,
            finished_at: row.try_get("finished_at")?,
            archived_at: row.try_get("archived_at")?,
            download_job_id: clean_optional(row.try_get("download_job_id")?),
        });
    }
    Ok(out)
}

async fn load_old_history(old: &SqlitePool) -> Result<Vec<OldHistory>, CoreError> {
    if !table_exists(old, "download_history").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT id, url, title, thumbnail, uploader, extractor, format_id, dir, file_rel, \
         file_name, status, error, downloaded, total, video_id, parse_id, created_at, \
         started_at, finished_at, archived_at FROM download_history",
    )
    .fetch_all(old)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(OldHistory {
            id: clean_text(row.try_get("id")?),
            url: clean_text(row.try_get("url")?),
            title: clean_text(row.try_get("title")?),
            thumbnail: clean_optional(row.try_get("thumbnail")?),
            uploader: clean_optional(row.try_get("uploader")?),
            extractor: clean_optional(row.try_get("extractor")?),
            format_id: clean_optional(row.try_get("format_id")?),
            dir: clean_optional(row.try_get("dir")?),
            file_rel: clean_optional(row.try_get("file_rel")?),
            file_name: clean_optional(row.try_get("file_name")?),
            status: clean_text(row.try_get("status")?),
            error: clean_optional(row.try_get("error")?),
            downloaded: row.try_get::<Option<i64>, _>("downloaded")?,
            total: row.try_get::<Option<i64>, _>("total")?,
            video_id: row.try_get("video_id")?,
            parse_id: clean_optional(row.try_get("parse_id")?),
            created_at: row.try_get("created_at")?,
            started_at: row.try_get("started_at")?,
            finished_at: row.try_get("finished_at")?,
            archived_at: row.try_get("archived_at")?,
        });
    }
    Ok(out)
}

async fn load_old_links(old: &SqlitePool) -> Result<Vec<OldLink>, CoreError> {
    if !table_exists(old, "file_links").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query("SELECT file_key, video_id, file_rel, linked_at FROM file_links")
        .fetch_all(old)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let file_key = clean_text(row.try_get("file_key")?);
        let video_id = row.try_get::<Option<i64>, _>("video_id")?.unwrap_or(0);
        if file_key.is_empty() || video_id <= 0 {
            continue;
        }
        out.push(OldLink {
            file_key,
            video_id,
            file_rel: clean_text(row.try_get("file_rel")?),
            linked_at: row.try_get::<Option<i64>, _>("linked_at")?.unwrap_or(0),
        });
    }
    Ok(out)
}

async fn load_old_tags(old: &SqlitePool) -> Result<Vec<OldTag>, CoreError> {
    if !table_exists(old, "tags").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query("SELECT id, name, color, created_at FROM tags")
        .fetch_all(old)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(OldTag {
            id: row.try_get::<Option<i64>, _>("id")?.unwrap_or(0),
            name: clean_text(row.try_get("name")?),
            color: clean_optional(row.try_get("color")?),
            created_at: row.try_get("created_at")?,
        });
    }
    Ok(out)
}

async fn load_old_file_tags(old: &SqlitePool) -> Result<Vec<OldFileTag>, CoreError> {
    if !table_exists(old, "file_tags").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query("SELECT file_key, tag_id, file_rel, created_at FROM file_tags")
        .fetch_all(old)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let file_key = clean_text(row.try_get("file_key")?);
        let tag_id = row.try_get::<Option<i64>, _>("tag_id")?.unwrap_or(0);
        if file_key.is_empty() || tag_id <= 0 {
            continue;
        }
        out.push(OldFileTag {
            file_key,
            tag_id,
            file_rel: clean_text(row.try_get("file_rel")?),
            created_at: row.try_get::<Option<i64>, _>("created_at")?.unwrap_or(0),
        });
    }
    Ok(out)
}

async fn load_old_video_tags(old: &SqlitePool) -> Result<Vec<OldVideoTag>, CoreError> {
    if !table_exists(old, "video_tags").await {
        return Ok(Vec::new());
    }
    let rows = sqlx::query("SELECT video_id, tag_id, created_at FROM video_tags")
        .fetch_all(old)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let video_id = row.try_get::<Option<i64>, _>("video_id")?.unwrap_or(0);
        let tag_id = row.try_get::<Option<i64>, _>("tag_id")?.unwrap_or(0);
        if video_id <= 0 || tag_id <= 0 {
            continue;
        }
        out.push(OldVideoTag {
            video_id,
            tag_id,
            created_at: row.try_get::<Option<i64>, _>("created_at")?.unwrap_or(0),
        });
    }
    Ok(out)
}

fn json_str(value: Option<&Value>, key: &str) -> Option<String> {
    value?
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn json_u64(value: Option<&Value>, key: &str) -> Option<u64> {
    value?.get(key)?.as_u64()
}

fn json_f64(value: Option<&Value>, key: &str) -> Option<f64> {
    value?.get(key)?.as_f64().filter(|v| v.is_finite())
}

fn json_bool(value: Option<&Value>, key: &str) -> Option<bool> {
    value?.get(key)?.as_bool()
}

fn legacy_format_options(raw: Option<&Value>) -> Vec<FormatOption> {
    let mut formats = Vec::new();
    if let Some(list) = raw.and_then(|v| v.get("formats")).and_then(Value::as_array) {
        for (index, item) in list.iter().enumerate() {
            let format_id = item
                .get("format_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let ext = item
                .get("ext")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let resolution = item
                .get("resolution")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let height = item
                .get("height")
                .and_then(Value::as_u64)
                .filter(|h| *h > 0)
                .map(|h| h as u32);
            let fps = item
                .get("fps")
                .and_then(Value::as_f64)
                .filter(|f| f.is_finite() && *f > 0.0);
            let filesize = item
                .get("filesize")
                .and_then(Value::as_u64)
                .or_else(|| item.get("filesize_approx").and_then(Value::as_u64))
                .filter(|size| *size > 0);
            let kind_old = item.get("kind").and_then(Value::as_str).unwrap_or("");
            let kind = if kind_old == "audio" {
                "audio"
            } else {
                "video"
            }
            .to_string();
            let key = format_id
                .clone()
                .unwrap_or_else(|| format!("legacy-format-{}", index + 1));
            let label = resolution
                .or_else(|| format_id.clone())
                .unwrap_or_else(|| format!("格式 {}", index + 1));
            let mut detail_parts = Vec::new();
            if let Some(ext) = &ext {
                detail_parts.push(ext.to_uppercase());
            }
            for key in ["vcodec", "acodec"] {
                if let Some(codec) = item
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "none")
                {
                    detail_parts.push(codec.to_string());
                }
            }
            formats.push(FormatOption {
                key,
                label,
                detail: detail_parts.join(" · "),
                selector: format_id.unwrap_or_else(|| "best".to_string()),
                merge_ext: None,
                ext,
                kind,
                height,
                fps,
                filesize,
                needs_merge: false,
            });
        }
    }
    if formats.is_empty() {
        formats.push(FormatOption {
            key: "best".to_string(),
            label: "最佳画质".to_string(),
            detail: "旧版下载记录".to_string(),
            selector: "best".to_string(),
            merge_ext: None,
            ext: None,
            kind: "video".to_string(),
            height: None,
            fps: None,
            filesize: None,
            needs_merge: true,
        });
    }
    formats
}

fn convert_legacy_info(raw: Option<&str>, video: Option<&OldVideo>, url: &str) -> Option<String> {
    let parsed = raw.and_then(|text| serde_json::from_str::<Value>(text).ok());
    if parsed.is_none() && video.is_none() {
        return None;
    }
    let value = parsed.as_ref();
    let title = json_str(value, "title")
        .or_else(|| video.map(|v| v.title.clone()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "未命名视频".to_string());
    let uploader = json_str(value, "uploader").or_else(|| video.and_then(|v| v.uploader.clone()));
    let extractor = json_str(value, "extractor")
        .or_else(|| video.map(|v| v.extractor.clone()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "unknown".to_string());
    let source_id = json_str(value, "id")
        .or_else(|| video.map(|v| v.source_id.clone()).filter(|s| !s.is_empty()))
        .unwrap_or_default();
    let thumbnail_url =
        json_str(value, "thumbnail").or_else(|| video.and_then(|v| v.thumbnail.clone()));
    let duration_secs = json_f64(value, "duration")
        .filter(|v| *v > 0.0)
        .or_else(|| video.and_then(|v| v.duration));
    let upload_date =
        json_str(value, "upload_date").or_else(|| video.and_then(|v| v.upload_date.clone()));
    let view_count = json_u64(value, "view_count").or_else(|| {
        video
            .and_then(|v| v.view_count)
            .filter(|v| *v > 0)
            .map(|v| v as u64)
    });
    let description = {
        let from_json = json_str(value, "description");
        let from_video = video.and_then(|v| v.description.clone());
        let chosen = from_json.or(from_video);
        chosen.map(|d| d.chars().take(1400).collect::<String>())
    };
    let is_live =
        json_bool(value, "is_live").unwrap_or_else(|| video.map(|v| v.is_live).unwrap_or(false));
    let webpage_url = json_str(value, "webpage_url")
        .or_else(|| {
            video
                .map(|v| v.webpage_url.clone())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| url.to_string());
    let formats = legacy_format_options(value);
    let suggested_stem = build_output_stem(uploader.as_deref(), &title, &source_id);
    let info = ParsedInfo {
        title,
        uploader,
        extractor,
        source_id,
        thumbnail_url,
        duration_secs,
        upload_date,
        view_count,
        description,
        is_live,
        webpage_url,
        formats,
        suggested_stem,
        engine: "yt-dlp".to_string(),
    };
    serde_json::to_string(&info).ok()
}

fn file_stem_of(name: &str) -> Option<String> {
    Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn source_from_filenames(names: &[Option<&str>]) -> Option<String> {
    for name in names.iter().flatten() {
        if let Some(stem) = file_stem_of(name) {
            if let Some(token) = bracket_tokens(&stem).pop() {
                return Some(token);
            }
        }
    }
    None
}

async fn import_into_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    data: &LegacyRows,
    source_label: &str,
) -> Result<LegacyImportSummary, CoreError> {
    let videos = &data.videos;
    let parses = &data.parses;
    let history = &data.history;
    let links = &data.links;
    let tags = &data.tags;
    let file_tags = &data.file_tags;
    let video_tags = &data.video_tags;
    let mut summary = LegacyImportSummary {
        source: source_label.to_string(),
        ..LegacyImportSummary::default()
    };
    let mut video_map: HashMap<i64, i64> = HashMap::new();
    let videos_by_id: HashMap<i64, &OldVideo> = videos.iter().map(|v| (v.id, v)).collect();

    for video in videos {
        let extractor = if video.extractor.is_empty() {
            "unknown".to_string()
        } else {
            video.extractor.clone()
        };
        let source_id = if video.source_id.is_empty() {
            "unknown".to_string()
        } else {
            video.source_id.clone()
        };
        let existing: Option<i64> =
            sqlx::query_scalar("SELECT id FROM videos WHERE extractor = ? AND source_id = ?")
                .bind(&extractor)
                .bind(&source_id)
                .fetch_optional(&mut **tx)
                .await?;
        let new_id = if let Some(id) = existing {
            id
        } else {
            let formats_count = serde_json::from_str::<Value>(&video.metadata_json)
                .ok()
                .and_then(|v| {
                    v.get("formats")
                        .and_then(Value::as_array)
                        .map(|a| a.len() as i64)
                })
                .unwrap_or(0);
            let webpage_url = if video.webpage_url.is_empty() {
                String::new()
            } else {
                video.webpage_url.clone()
            };
            let inserted = sqlx::query(
                "INSERT INTO videos(extractor, source_id, title, uploader, duration_secs, \
                 upload_date, view_count, description, webpage_url, thumbnail_url, is_live, \
                 formats_count, metadata_json, first_seen_at, last_parsed_at, parsed_count) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&extractor)
            .bind(&source_id)
            .bind(if video.title.is_empty() {
                "未命名视频"
            } else {
                &video.title
            })
            .bind(video.uploader.as_deref())
            .bind(video.duration)
            .bind(video.upload_date.as_deref())
            .bind(video.view_count)
            .bind(video.description.as_deref())
            .bind(&webpage_url)
            .bind(video.thumbnail.as_deref())
            .bind(if video.is_live { 1i64 } else { 0i64 })
            .bind(formats_count)
            .bind(&video.metadata_json)
            .bind(video.first_seen_at)
            .bind(video.last_parsed_at.max(video.first_seen_at))
            .bind(video.parsed_count.max(1))
            .execute(&mut **tx)
            .await?;
            summary.videos += 1;
            inserted.last_insert_rowid()
        };
        if video.id > 0 {
            video_map.insert(video.id, new_id);
        }
    }

    let mut tag_map: HashMap<i64, i64> = HashMap::new();
    for tag in tags {
        let display = normalize_tag_input(&tag.name);
        if display.is_empty() {
            continue;
        }
        let key = tag_key_from_input(&tag.name).unwrap_or_else(|_| display.to_lowercase());
        let existing: Option<i64> = sqlx::query_scalar("SELECT id FROM tags WHERE key = ?")
            .bind(&key)
            .fetch_optional(&mut **tx)
            .await?;
        let new_id = if let Some(id) = existing {
            id
        } else {
            let color = tag
                .color
                .clone()
                .filter(|c| !c.trim().is_empty())
                .unwrap_or_else(|| tag_color(&key).to_string());
            let inserted =
                sqlx::query("INSERT INTO tags(name, key, color, created_at) VALUES (?, ?, ?, ?)")
                    .bind(&display)
                    .bind(&key)
                    .bind(&color)
                    .bind(tag.created_at.unwrap_or_else(now_ms))
                    .execute(&mut **tx)
                    .await?;
            summary.tags += 1;
            inserted.last_insert_rowid()
        };
        if tag.id > 0 {
            tag_map.insert(tag.id, new_id);
        }
    }

    let mut source_by_parse: HashMap<String, String> = HashMap::new();
    let mut max_queue_seq: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM parse_items")
            .fetch_one(&mut **tx)
            .await
            .unwrap_or(0);

    for parse in parses {
        if parse.id.is_empty() {
            continue;
        }
        let video = parse.video_id.and_then(|id| videos_by_id.get(&id).copied());
        let new_video_id = parse.video_id.and_then(|id| video_map.get(&id).copied());
        let info_converted = convert_legacy_info(parse.info_json.as_deref(), video, &parse.url);
        let source_id = video
            .map(|v| v.source_id.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                parse
                    .info_json
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .and_then(|v| json_str(Some(&v), "id"))
            })
            .unwrap_or_default();
        if !source_id.is_empty() {
            source_by_parse.insert(parse.id.clone(), source_id);
        }
        let status = match parse.status.as_str() {
            "done" | "ready" => "ready",
            "queued" => "queued",
            "parsing" => "parsing",
            "canceled" => "canceled",
            "error" => "error",
            _ => "error",
        };
        let queue_seq = if parse.queue_seq > 0 {
            parse.queue_seq
        } else {
            max_queue_seq += 1;
            max_queue_seq
        };
        max_queue_seq = max_queue_seq.max(queue_seq);
        let updated_at = parse
            .archived_at
            .or(parse.finished_at)
            .or(parse.queued_at)
            .or(parse.started_at)
            .unwrap_or(parse.created_at);
        let result = sqlx::query(
            "INSERT OR IGNORE INTO parse_items(id, url, status, error, video_id, info_json, \
             queue_seq, created_at, started_at, finished_at, updated_at, archived_at, \
             download_job_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&parse.id)
        .bind(&parse.url)
        .bind(status)
        .bind(parse.error.as_deref())
        .bind(new_video_id)
        .bind(info_converted.as_deref())
        .bind(queue_seq)
        .bind(parse.created_at)
        .bind(parse.started_at)
        .bind(parse.finished_at)
        .bind(updated_at)
        .bind(parse.archived_at)
        .bind(parse.download_job_id.as_deref())
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() > 0 {
            summary.parse_items += 1;
        } else {
            summary.skipped += 1;
        }
    }

    for item in history {
        if item.id.is_empty() {
            continue;
        }
        let video = item.video_id.and_then(|id| videos_by_id.get(&id).copied());
        let new_video_id = item.video_id.and_then(|id| video_map.get(&id).copied());
        let source_id = video
            .map(|v| v.source_id.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                item.parse_id
                    .as_deref()
                    .and_then(|id| source_by_parse.get(id).cloned())
            })
            .or_else(|| {
                source_from_filenames(&[
                    item.file_name.as_deref(),
                    item.file_rel.as_deref(),
                    Some(item.title.as_str()),
                ])
            })
            .unwrap_or_default();
        let extractor = item
            .extractor
            .clone()
            .or_else(|| video.map(|v| v.extractor.clone()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "unknown".to_string());
        let title = if item.title.is_empty() {
            video
                .map(|v| v.title.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "未命名视频".to_string())
        } else {
            item.title.clone()
        };
        let format_key = item
            .format_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "best".to_string());
        let format_label = format_key.clone();
        let format_selector = format_key.clone();
        let created_at = item.created_at.unwrap_or(0);
        let downloaded = item.downloaded.unwrap_or(0).max(0);
        let total = item.total.filter(|v| *v > 0);
        let file_name = item.file_name.clone();
        let file_rel = item.file_rel.clone();
        let uploader_for_stem = item.uploader.clone();
        let stem = file_name
            .as_deref()
            .and_then(file_stem_of)
            .or_else(|| file_rel.as_deref().and_then(file_stem_of))
            .unwrap_or_else(|| build_output_stem(uploader_for_stem.as_deref(), &title, &source_id));
        let status = match item.status.as_str() {
            "done" | "error" | "canceled" => item.status.as_str(),
            _ => "error",
        };
        let updated_at = item
            .finished_at
            .or(item.archived_at)
            .unwrap_or(if created_at > 0 { created_at } else { now_ms() });
        let archived_at = item.archived_at.or(item.finished_at).unwrap_or(updated_at);
        let download_dir = item.dir.clone().unwrap_or_default();
        let page_url = video
            .map(|v| v.webpage_url.clone())
            .filter(|s| !s.is_empty());
        let thumbnail = item
            .thumbnail
            .clone()
            .or_else(|| video.and_then(|v| v.thumbnail.clone()));
        let duration = video.and_then(|v| v.duration);
        let result = sqlx::query(
            "INSERT OR IGNORE INTO download_history(id, parse_id, video_id, url, title, \
             uploader, extractor, source_id, thumbnail_url, duration_secs, format_key, \
             format_label, format_selector, merge_ext, download_dir, status, error, \
             downloaded_bytes, total_bytes, speed_bps, eta_secs, fragment_threads, \
             output_stem, page_url, file_name, file_rel, file_size, created_at, \
             started_at, updated_at, finished_at, archived_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, \
             4, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)",
        )
        .bind(&item.id)
        .bind(item.parse_id.as_deref())
        .bind(new_video_id)
        .bind(&item.url)
        .bind(&title)
        .bind(item.uploader.as_deref())
        .bind(&extractor)
        .bind(&source_id)
        .bind(thumbnail.as_deref())
        .bind(duration)
        .bind(&format_key)
        .bind(&format_label)
        .bind(&format_selector)
        .bind(Option::<String>::None)
        .bind(&download_dir)
        .bind(status)
        .bind(item.error.as_deref())
        .bind(downloaded)
        .bind(total)
        .bind(&stem)
        .bind(page_url.as_deref())
        .bind(file_name.as_deref())
        .bind(file_rel.as_deref())
        .bind(created_at)
        .bind(item.started_at)
        .bind(updated_at)
        .bind(item.finished_at)
        .bind(archived_at)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() > 0 {
            summary.download_history += 1;
        } else {
            summary.skipped += 1;
        }
    }

    for link in links {
        let Some(video_id) = video_map.get(&link.video_id).copied() else {
            summary.skipped += 1;
            continue;
        };
        let file_key = link.file_key.replace('\\', "/").to_lowercase();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO file_links(root_id,file_key, video_id, file_rel, created_at) \
             VALUES ((SELECT id FROM active_root),?, ?, ?, ?)",
        )
        .bind(&file_key)
        .bind(video_id)
        .bind(link.file_rel.replace('\\', "/"))
        .bind(link.linked_at)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() > 0 {
            summary.file_links += 1;
        }
    }

    for link in file_tags {
        let Some(tag_id) = tag_map.get(&link.tag_id).copied() else {
            summary.skipped += 1;
            continue;
        };
        let file_key = link.file_key.replace('\\', "/").to_lowercase();
        let result = sqlx::query(
            "INSERT OR IGNORE INTO file_tags(root_id,file_key, tag_id, file_rel, created_at) \
             VALUES ((SELECT id FROM active_root),?, ?, ?, ?)",
        )
        .bind(&file_key)
        .bind(tag_id)
        .bind(link.file_rel.replace('\\', "/"))
        .bind(link.created_at)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() > 0 {
            summary.file_tags += 1;
        }
    }

    for link in video_tags {
        let (Some(video_id), Some(tag_id)) = (
            video_map.get(&link.video_id).copied(),
            tag_map.get(&link.tag_id).copied(),
        ) else {
            summary.skipped += 1;
            continue;
        };
        let _ = sqlx::query(
            "INSERT OR IGNORE INTO video_tags(video_id, tag_id, created_at) VALUES (?, ?, ?)",
        )
        .bind(video_id)
        .bind(tag_id)
        .bind(link.created_at)
        .execute(&mut **tx)
        .await?;
    }

    let marker_value = serde_json::to_string(&summary)?;
    sqlx::query(
        "INSERT INTO schema_meta(key, value) VALUES (?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(LEGACY_IMPORT_MARKER)
    .bind(marker_value)
    .execute(&mut **tx)
    .await?;
    Ok(summary)
}

struct LegacyRows {
    videos: Vec<OldVideo>,
    parses: Vec<OldParse>,
    history: Vec<OldHistory>,
    links: Vec<OldLink>,
    tags: Vec<OldTag>,
    file_tags: Vec<OldFileTag>,
    video_tags: Vec<OldVideoTag>,
}

/// Import a legacy `lan-files.sqlite` into the Meridian database. Safe to run
/// against a non-empty database: existing rows are kept and source IDs are
/// looked up/remapped instead of overwriting.
pub async fn import_legacy_lanf(
    pool: &SqlitePool,
    legacy_path: &Path,
) -> Result<LegacyImportSummary, CoreError> {
    if !legacy_path.is_file() {
        return Err(CoreError::bad_request(format!(
            "找不到旧版 lan-files 数据库：{}",
            legacy_path.display()
        )));
    }
    let old = open_legacy_read_only(legacy_path).await?;
    if !table_exists(&old, "videos").await {
        old.close().await;
        return Err(CoreError::bad_request(
            "旧数据库缺少 videos 表，不是有效的 lan-files 数据库",
        ));
    }
    let rows = LegacyRows {
        videos: load_old_videos(&old).await?,
        parses: load_old_parses(&old).await?,
        history: load_old_history(&old).await?,
        links: load_old_links(&old).await?,
        tags: load_old_tags(&old).await?,
        file_tags: load_old_file_tags(&old).await?,
        video_tags: load_old_video_tags(&old).await?,
    };
    old.close().await;

    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let summary =
        import_into_transaction(&mut tx, &rows, &legacy_path.display().to_string()).await?;
    tx.commit().await?;
    Ok(summary)
}

/// Auto-import once from an explicit or well-known legacy database.
pub async fn maybe_auto_import_legacy(
    pool: &SqlitePool,
    config: &CoreConfig,
) -> Result<Option<LegacyImportSummary>, CoreError> {
    let done: Option<String> = sqlx::query_scalar("SELECT value FROM schema_meta WHERE key = ?")
        .bind(LEGACY_IMPORT_MARKER)
        .fetch_optional(pool)
        .await?;
    if done.is_some() {
        return Ok(None);
    }
    let explicit = explicit_legacy_paths(config);
    let mut candidate: Option<PathBuf> = None;
    for path in &explicit {
        if path.is_file() {
            candidate = Some(path.clone());
            break;
        }
        tracing::warn!(path = %path.display(), "legacy lan-files database not found");
    }
    if candidate.is_none() && config.auto_import_legacy {
        candidate = auto_legacy_candidates().into_iter().find(|p| p.is_file());
    }
    if candidate.is_none() && !explicit.is_empty() && !config.auto_import_legacy {
        return Err(CoreError::bad_request(format!(
            "找不到旧版 lan-files 数据库：{}",
            explicit[0].display()
        )));
    }
    let Some(path) = candidate else {
        return Ok(None);
    };
    let summary = import_legacy_lanf(pool, &path).await?;
    tracing::info!(
        source = %path.display(),
        videos = summary.videos,
        parse_items = summary.parse_items,
        download_history = summary.download_history,
        file_links = summary.file_links,
        tags = summary.tags,
        "legacy lan-files data imported"
    );
    Ok(Some(summary))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::CoreConfig;
    use crate::platform::db;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "meridian-legacy-test-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    async fn create_legacy_db(path: &Path) {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        for statement in [
            "CREATE TABLE videos (id INTEGER PRIMARY KEY AUTOINCREMENT, canonical_key TEXT NOT NULL DEFAULT '', extractor TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', uploader TEXT NOT NULL DEFAULT '', duration REAL NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '', upload_date TEXT NOT NULL DEFAULT '', view_count INTEGER NOT NULL DEFAULT 0, webpage_url TEXT NOT NULL DEFAULT '', thumbnail TEXT NOT NULL DEFAULT '', is_live INTEGER NOT NULL DEFAULT 0, metadata_json TEXT NOT NULL DEFAULT '{}', first_seen_at INTEGER NOT NULL DEFAULT 0, last_parsed_at INTEGER NOT NULL DEFAULT 0, parsed_count INTEGER NOT NULL DEFAULT 1)",
            "CREATE TABLE parse_items (id TEXT PRIMARY KEY, url TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', video_id INTEGER, info_ref TEXT NOT NULL DEFAULT '', info_json TEXT, queue_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, queued_at INTEGER NOT NULL DEFAULT 0, started_at INTEGER, finished_at INTEGER, archived_at INTEGER, download_job_id TEXT)",
            "CREATE TABLE download_history (id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', thumbnail TEXT NOT NULL DEFAULT '', uploader TEXT NOT NULL DEFAULT '', extractor TEXT NOT NULL DEFAULT '', format_id TEXT NOT NULL DEFAULT '', dir TEXT NOT NULL DEFAULT '', file_rel TEXT, file_name TEXT, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', downloaded INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, video_id INTEGER, parse_id TEXT, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, archived_at INTEGER NOT NULL DEFAULT 0)",
            "CREATE TABLE file_links (file_key TEXT PRIMARY KEY, video_id INTEGER NOT NULL, file_rel TEXT NOT NULL DEFAULT '', linked_at INTEGER NOT NULL)",
            "CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)",
            "CREATE TABLE file_tags (file_key TEXT NOT NULL, tag_id INTEGER NOT NULL, file_rel TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY(file_key, tag_id))",
            "CREATE TABLE video_tags (video_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(video_id, tag_id))",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO videos(extractor, source_id, title, uploader, duration, upload_date, view_count, webpage_url, thumbnail, metadata_json, first_seen_at, last_parsed_at, parsed_count) \
             VALUES('PornHub', 'abc123', 'Legacy title', 'Legacy author', 65.0, '20261208', 10, 'https://example.com/v/abc123', 'https://example.com/t.jpg', '{\"formats\":[{\"format_id\":\"best\",\"ext\":\"mp4\"}]}', 1000, 2000, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let info = r#"{"id":"abc123","title":"Legacy title","uploader":"Legacy author","duration":65,"extractor":"PornHub","webpage_url":"https://example.com/v/abc123","thumbnail":"https://example.com/t.jpg","view_count":10,"upload_date":"20261208","description":"hello","is_live":false,"formats":[{"format_id":"best","ext":"mp4","resolution":"720p","height":720,"fps":30,"kind":"both"}]}"#;
        sqlx::query(
            "INSERT INTO parse_items(id, url, status, error, video_id, info_json, queue_seq, created_at, queued_at, started_at, finished_at, archived_at, download_job_id) \
             VALUES('p-old', 'https://example.com/v/abc123', 'done', '', 1, ?, 3, 1000, 1000, 1100, 2000, 2100, 'd-old')",
        )
        .bind(info)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO download_history(id, url, title, thumbnail, uploader, extractor, format_id, dir, file_rel, file_name, status, error, downloaded, total, video_id, parse_id, created_at, started_at, finished_at, archived_at) \
             VALUES('d-old', 'https://example.com/v/abc123', 'Legacy title', 'https://example.com/t.jpg', 'Legacy author', 'PornHub', 'best', 'software/videos', 'software/videos/Legacy title [abc123].mp4', 'Legacy title [abc123].mp4', 'done', '', 1024, 1024, 1, 'p-old', 1000, 1100, 2000, 2100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO tags(id, name, color, created_at) VALUES(1, 'LegacyTag', '#112233', 1000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO file_links(file_key, video_id, file_rel, linked_at) VALUES('software/videos/legacy title [abc123].mp4', 1, 'software/videos/Legacy title [abc123].mp4', 1000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO file_tags(file_key, tag_id, file_rel, created_at) VALUES('software/videos/legacy title [abc123].mp4', 1, 'software/videos/Legacy title [abc123].mp4', 1000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
    }

    #[tokio::test]
    async fn imports_legacy_rows_once_and_converts_parse_info() {
        let temp = temp_dir("import");
        let legacy = temp.join("lan-files.sqlite");
        let share = temp.join("share");
        let data = temp.join("data");
        std::fs::create_dir_all(&share).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        create_legacy_db(&legacy).await;

        let mut config = CoreConfig::new(&share, &data);
        config.discover_tools = false;
        config.auto_import_legacy = true;
        config.legacy_db_path = Some(legacy.clone());
        let pool = db::connect(&config).await.unwrap();
        let first = maybe_auto_import_legacy(&pool, &config)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.videos, 1);
        assert_eq!(first.parse_items, 1);
        assert_eq!(first.download_history, 1);
        assert_eq!(first.file_links, 1);
        assert_eq!(first.tags, 1);
        assert_eq!(first.file_tags, 1);

        let second = maybe_auto_import_legacy(&pool, &config).await.unwrap();
        assert!(
            second.is_none(),
            "marker prevents re-importing cleared rows"
        );

        let info_json: String =
            sqlx::query_scalar("SELECT info_json FROM parse_items WHERE id = 'p-old'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let info: ParsedInfo = serde_json::from_str(&info_json).unwrap();
        assert_eq!(info.title, "Legacy title");
        assert_eq!(info.source_id, "abc123");
        assert_eq!(info.suggested_stem, "Legacy author - Legacy title [abc123]");
        assert_eq!(info.formats[0].key, "best");
        assert_eq!(info.formats[0].height, Some(720));

        let linked_name: String = sqlx::query_scalar(
            "SELECT v.title FROM file_links fl JOIN videos v ON v.id = fl.video_id WHERE fl.file_key LIKE 'software/videos/%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(linked_name, "Legacy title");

        let status: String =
            sqlx::query_scalar("SELECT status FROM parse_items WHERE id = 'p-old'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "ready");

        pool.close().await;
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn detects_legacy_root_from_linked_files() {
        let temp = temp_dir("root");
        let root_a = temp.join("root-a");
        let root_b = temp.join("root-b");
        std::fs::create_dir_all(root_a.join("software/videos")).unwrap();
        std::fs::create_dir_all(root_b.join("other")).unwrap();
        std::fs::write(root_a.join("software/videos/file.mp4"), b"x").unwrap();
        let found = pick_root_with_legacy_files(
            &[root_b.clone(), root_a.clone()],
            &["software/videos/file.mp4".to_string()],
        )
        .unwrap();
        assert_eq!(found, std::fs::canonicalize(&root_a).unwrap());
        assert!(
            pick_root_with_legacy_files(&[root_b], &["software/videos/file.mp4".to_string()])
                .is_none()
        );
        let _ = std::fs::remove_dir_all(&temp);
    }
}
