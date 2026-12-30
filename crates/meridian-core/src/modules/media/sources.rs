//! Media source configuration, validation, persistence and playback-aware control.

mod control;
mod store;
mod validate;

use crate::{models::*, AppService, CoreError};
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use control::playback_session;
pub(crate) use control::MediaControl;
pub(crate) use store::bootstrap;
use store::{scan_result_setting_key, source_setting_key};
use validate::{resolve_media_sources, ResolvedSource};

const BUSY_MESSAGE: &str = "媒体索引正在保存、清理或压缩，请稍后重试";

impl AppService {
    async fn validate_sources_blocking(
        &self,
        config: MediaSourceConfig,
    ) -> Result<(MediaSourceConfig, Vec<ResolvedSource>), CoreError> {
        let service = self.clone();
        tokio::task::spawn_blocking(move || resolve_media_sources(&service, &config))
            .await
            .map_err(|error| CoreError::conflict(format!("媒体来源校验任务已中断：{error}")))?
    }

    pub(crate) fn resolve_sources(
        &self,
        config: &MediaSourceConfig,
    ) -> Result<Vec<(PathBuf, String)>, CoreError> {
        let (_, resolved) = resolve_media_sources(self, config)?;
        Ok(resolved
            .into_iter()
            .map(|source| (source.canonical, source.logical_prefix))
            .collect())
    }

    fn status_from_sizes(&self, sizes: (u64, u64)) -> MediaSourceStatus {
        let snapshot = self.inner.media.snapshot();
        MediaSourceStatus {
            configured: snapshot.config.is_some(),
            config: snapshot.config.unwrap_or_default(),
            dirty: self.inner.library_dirty.load(Ordering::Acquire),
            watching: snapshot.watching,
            watch_error: snapshot.watch_error,
            paused: snapshot.paused,
            playback_paused: snapshot.playback_paused,
            scan: self.library_scan_progress(),
            indexed_files: sizes.0,
            reclaimable_bytes: sizes.1,
        }
    }

    pub async fn media_source_status(&self) -> Result<MediaSourceStatus, CoreError> {
        let sizes = self.media_index_sizes().await?;
        if self.inner.media.playback_paused() {
            self.inner.media.remember_sizes(sizes);
        } else {
            self.inner.media.forget_sizes();
        }
        Ok(self.status_from_sizes(sizes))
    }

    pub async fn save_media_sources(
        &self,
        config: MediaSourceConfig,
    ) -> Result<MediaSourceStatus, CoreError> {
        let busy = self
            .inner
            .media
            .try_busy()
            .ok_or_else(|| CoreError::conflict(BUSY_MESSAGE))?;
        self.ensure_running()?;
        let settings = self.inner.settings_lock.lock().await;
        if self.library_scan_progress().running {
            return Err(CoreError::conflict(
                "媒体索引扫描进行中，请先取消后再保存配置",
            ));
        }
        let (normalized, _) = self.validate_sources_blocking(config).await?;
        self.ensure_running()?;
        let changed = self.inner.media.config().as_ref() != Some(&normalized);
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(source_setting_key(&self.inner.root))
        .bind(serde_json::to_string(&normalized)?)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
        if changed {
            sqlx::query("DELETE FROM settings WHERE key = ?")
                .bind(scan_result_setting_key(&self.inner.root))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;

        if changed {
            let previous = self.library_scan_progress();
            let next = LibraryScanProgress {
                run_id: previous.run_id,
                revision: previous.revision.saturating_add(1),
                content_revision: previous.content_revision,
                running: false,
                last_result: None,
                error: None,
                ..Default::default()
            };
            self.inner.library_scan.send_modify(|scan| *scan = next);
        }
        if changed || self.library_scan_progress().last_result.is_none() {
            self.inner
                .library_dirty
                .store(!normalized.paths.is_empty(), Ordering::Release);
        }
        self.inner.media.replace_config(Some(normalized));
        self.inner.media.clear_cleared_pause();
        self.inner.media.watch_status(false, None);
        self.inner.media.bump_watch_revision();
        self.publish("library-scan");
        self.publish("library");
        self.publish("settings");
        drop(settings);
        drop(busy);
        self.media_source_status().await
    }

    async fn clear_media_sources_index(&self) -> Result<(), CoreError> {
        let _busy = self
            .inner
            .media
            .try_maintenance_busy()
            .ok_or_else(|| CoreError::conflict(BUSY_MESSAGE))?;
        self.ensure_running()?;
        if self.library_scan_progress().running {
            return Err(CoreError::conflict("媒体索引扫描进行中，请先取消后再清除"));
        }
        if self.inner.media.playback_paused() {
            return Err(CoreError::conflict("共享视频播放中，不能清除媒体索引"));
        }
        // Invalidate the persisted completion first. If this fails, neither
        // the index nor the in-memory status changes. If the index transaction
        // fails afterwards, it rolls back and the old in-memory completion still
        // describes the intact rows, while a restart conservatively requires
        // validation because the persisted snapshot is already gone.
        sqlx::query("DELETE FROM settings WHERE key = ?")
            .bind(scan_result_setting_key(&self.inner.root))
            .execute(&self.inner.pool)
            .await?;
        self.clear_media_index().await?;
        self.inner.media.forget_sizes();
        self.inner.media.set_cleared_pause(true);
        self.inner.media.watch_status(false, None);
        self.inner.media.bump_watch_revision();
        let previous = self.library_scan_progress();
        let next = LibraryScanProgress {
            run_id: previous.run_id,
            revision: previous.revision.saturating_add(1),
            content_revision: previous.content_revision.saturating_add(1),
            running: false,
            total_files: Some(0),
            ..Default::default()
        };
        self.inner.library_scan.send_modify(|scan| *scan = next);
        self.inner.library_dirty.store(false, Ordering::Release);
        self.publish("library-scan");
        self.publish("library");
        Ok(())
    }

    async fn compact_media_sources_database(&self) -> Result<(), CoreError> {
        let _busy = self
            .inner
            .media
            .try_maintenance_busy()
            .ok_or_else(|| CoreError::conflict(BUSY_MESSAGE))?;
        self.ensure_running()?;
        if self.library_scan_progress().running {
            return Err(CoreError::conflict("媒体索引扫描进行中，请先取消后再压缩"));
        }
        if self.inner.media.playback_paused() {
            return Err(CoreError::conflict("共享视频播放中，不能压缩媒体数据库"));
        }
        self.compact_media_database().await?;
        self.inner.media.forget_sizes();
        self.publish("library-scan");
        Ok(())
    }

    pub async fn media_index_action(
        &self,
        request: MediaIndexRequest,
    ) -> Result<MediaSourceStatus, CoreError> {
        self.ensure_running()?;
        let mut reuse_playback_sizes = false;
        match request.action.trim().to_ascii_lowercase().as_str() {
            "scan" => {
                let settings = self.inner.settings_lock.lock().await;
                let config = self
                    .inner
                    .media
                    .config()
                    .filter(|config| !config.paths.is_empty())
                    .ok_or_else(|| CoreError::conflict("请先配置并启用媒体来源"))?;
                if self.inner.media.paused_excluding_playback() {
                    return Err(CoreError::conflict("媒体索引已暂停，请先恢复后再扫描"));
                }
                self.validate_sources_blocking(config).await?;
                self.ensure_running()?;
                self.request_library_scan(true)?;
                drop(settings);
            }
            "pause" => {
                let was_paused = self.inner.media.paused();
                self.inner.media.set_manual_paused(true);
                self.inner.media.watch_status(false, None);
                if !was_paused {
                    self.publish("library-scan");
                }
            }
            "resume" => {
                let was_paused = self.inner.media.paused();
                self.inner.media.set_manual_paused(false);
                self.inner.media.clear_cleared_pause();
                if was_paused {
                    self.inner.media.watch_status(false, None);
                    self.publish("library-scan");
                }
            }
            "cancel" => {
                self.inner.media.bump_cancel_epoch();
                self.publish("library-scan");
            }
            "clear" => {
                self.clear_media_sources_index().await?;
            }
            "compact" => {
                self.compact_media_sources_database().await?;
            }
            "playing" => {
                let session = playback_session(&request)?;
                let transitioned = self.inner.media.start_playback(session)?;
                reuse_playback_sizes = !transitioned;
                if transitioned {
                    self.publish("library-scan");
                }
            }
            "stopped" => {
                let session = playback_session(&request)?;
                let transitioned = self.inner.media.stop_playback(session);
                reuse_playback_sizes = !transitioned;
                if transitioned {
                    self.publish("library-scan");
                }
            }
            _ => {
                return Err(CoreError::bad_request(
                    "无效的媒体索引动作（仅允许 scan、pause、resume、cancel、clear、compact、playing、stopped）",
                ));
            }
        }
        if reuse_playback_sizes {
            if let Some(sizes) = self.inner.media.cached_sizes() {
                return Ok(self.status_from_sizes(sizes));
            }
        }
        self.media_source_status().await
    }
}
