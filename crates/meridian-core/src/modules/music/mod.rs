//! Workspace-scoped music catalog. Scanning is opt-in and independent of the video index.
use crate::AppService;
use tokio_util::sync::CancellationToken;

impl AppService {
    pub fn music_shutdown(&self) -> CancellationToken {
        self.inner.shutdown.clone()
    }
}

mod catalog;
mod metadata;
mod monitor;
pub use monitor::{Monitor, Monitoring};
mod scan;

use crate::{models::AccessScope, modules::files::access, CoreError};
pub use metadata::{audio_extension, thumbnail, verify_audio};
pub use scan::Scan;
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, Row};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

type Result<T> = std::result::Result<T, CoreError>;
fn error(s: &str) -> CoreError {
    CoreError::bad_request(s)
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Song {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub duration: f64,
    pub quality: String,
    pub recording: String,
    pub disc: u32,
    pub number: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub source: String,
    #[serde(flatten)]
    pub song: Song,
    pub cover: bool,
    pub playable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    pub downloadable: bool,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<i64>,
}

impl Track {
    fn from_row(r: SqliteRow) -> Self {
        Track {
            id: r.get::<i64, _>("id").to_string(),
            source: "host".to_owned(),
            song: Song {
                title: r.get("title"),
                artist: r.get("artist"),
                album: r.get("album"),
                album_artist: r.get("album_artist"),
                duration: r.get("duration"),
                quality: r.get("quality"),
                recording: r.get("recording"),
                disc: r.get("disc"),
                number: r.get("number"),
            },
            path: Some(r.get("path")),
            cover: true,
            playable: true,
            website: None,
            downloadable: true,
            version: format!(
                "{}-{}",
                r.get::<i64, _>("modified"),
                r.get::<i64, _>("size")
            ),
            count: r.try_get("n").ok(),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Browse {
    pub q: String,
    pub offset: u32,
    pub limit: Option<u32>,
    pub group: String,
    pub folder: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub items: Vec<Track>,
    pub more: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<String>,
}
#[derive(Serialize)]
pub struct Folder {
    pub id: String,
    pub path: String,
    pub scanned: Option<i64>,
    pub count: i64,
    pub available: bool,
}
#[derive(Serialize)]
pub struct Collection {
    pub key: String,
    pub folders: Vec<Folder>,
    pub count: i64,
}

fn normalized(s: &str) -> String {
    s.nfkc()
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn pair(a: char, b: char) -> i64 {
    (a as i64) * 0x110000 + (b as i64)
}

fn binding(path: &Path) -> String {
    crate::platform::db::root_identity(path)
}
fn applies(ctx: &access::AccessContext, logical: &str, key: &str) -> bool {
    if let Some(rest) = logical.strip_prefix(access::REMOTE_ROOT_PREFIX) {
        let id = rest.split('/').next().unwrap_or("");
        return ctx
            .remote_roots
            .iter()
            .any(|root| root.id == id && binding(&root.path) == key);
    }
    key == binding(&ctx.primary_root)
}

fn missing() -> CoreError {
    CoreError::not_found("该歌曲或目录已不可用")
}

#[cfg(test)]
mod tests;
