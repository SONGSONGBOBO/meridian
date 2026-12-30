use super::control::MediaControl;
use super::validate::normalize_config_shape;
use crate::platform::db;
use crate::{models::*, AppService, CoreError};
use sqlx::SqlitePool;
use std::path::Path;

const SOURCE_KEY_PREFIX: &str = "media_source_config";
const SCAN_RESULT_KEY_PREFIX: &str = "media_scan_result";

fn root_setting_key(prefix: &str, root_id: &str) -> String {
    format!("{prefix}:{root_id}")
}

pub(super) fn source_setting_key(root: &Path) -> String {
    root_setting_key(SOURCE_KEY_PREFIX, &db::root_identity(root))
}

pub(super) fn scan_result_setting_key(root: &Path) -> String {
    root_setting_key(SCAN_RESULT_KEY_PREFIX, &db::root_identity(root))
}

pub(super) fn scan_progress_from_result(result: Option<LibraryScanResult>) -> LibraryScanProgress {
    let files = result.as_ref().map_or(0, |item| item.files);
    let media_files = result.as_ref().map_or(0, |item| item.media_files);
    let has_result = result.is_some();
    LibraryScanProgress {
        run_id: 0,
        revision: u64::from(has_result),
        content_revision: u64::from(has_result),
        running: false,
        visited: files,
        discovered: files,
        indexed: files,
        media_files,
        total_files: has_result.then_some(files),
        last_result: result,
        error: None,
        ..Default::default()
    }
}

pub(crate) struct MediaBootstrap {
    pub(crate) control: MediaControl,
    pub(crate) scan: LibraryScanProgress,
    pub(crate) dirty: bool,
}

pub(crate) async fn bootstrap(pool: &SqlitePool, root: &Path) -> Result<MediaBootstrap, CoreError> {
    let config_raw: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(source_setting_key(root))
        .fetch_optional(pool)
        .await?;
    let result_raw: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(scan_result_setting_key(root))
        .fetch_optional(pool)
        .await?;

    let config = config_raw.and_then(
        |raw| match serde_json::from_str::<MediaSourceConfig>(&raw) {
            Ok(config) => match normalize_config_shape(config) {
                Ok(config) => Some(config),
                Err(error) => {
                    tracing::warn!(%error, "ignoring invalid persisted media source config");
                    None
                }
            },
            Err(error) => {
                tracing::warn!(%error, "ignoring malformed persisted media source config");
                None
            }
        },
    );
    let last_result = result_raw.and_then(|raw| match serde_json::from_str(&raw) {
        Ok(result) => Some(result),
        Err(error) => {
            tracing::warn!(%error, "ignoring malformed persisted media scan result");
            None
        }
    });
    let dirty = config
        .as_ref()
        .is_some_and(|config| !config.paths.is_empty() && last_result.is_none());
    let scan = scan_progress_from_result(last_result);
    let control = MediaControl::default();
    control.replace_config(config);
    Ok(MediaBootstrap {
        control,
        scan,
        dirty,
    })
}

impl AppService {
    pub(crate) async fn persist_media_scan(
        &self,
        result: &LibraryScanResult,
    ) -> Result<(), CoreError> {
        sqlx::query(
            "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(scan_result_setting_key(&self.inner.root))
        .bind(serde_json::to_string(result)?)
        .bind(now_ms())
        .execute(&self.inner.pool)
        .await?;
        self.inner.media.forget_sizes();
        Ok(())
    }
}
