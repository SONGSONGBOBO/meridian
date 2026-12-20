//! Service defaults, settings persistence and system information.

use crate::error::CoreError;
use crate::models::{now_ms, AccessScope, Settings, SettingsPatch, SystemInfo};
use crate::modules::files::access;
use crate::service::AppService;

pub(crate) fn display_path(path: &std::path::Path) -> String {
    let text = path.to_string_lossy().to_string();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text
    }
}

impl AppService {
    pub async fn settings(&self) -> Result<Settings, CoreError> {
        let max: Option<String> = sqlx::query_scalar(
            "SELECT value FROM settings WHERE key = 'max_concurrent_downloads'",
        )
        .fetch_optional(&self.inner.pool)
        .await?;
        let dir: Option<String> = sqlx::query_scalar(
            "SELECT value FROM settings WHERE key = 'default_download_dir'",
        )
        .fetch_optional(&self.inner.pool)
        .await?;
        let max_concurrent_downloads = max
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(self.inner.config.initial_max_downloads as u32)
            .clamp(1, 8);
        // An empty stored value is a valid setting: it means the shared root itself.
        let default_download_dir = dir
            .unwrap_or_else(|| self.inner.config.default_download_dir.clone());
        Ok(Settings {
            max_concurrent_downloads,
            default_download_dir,
            remote_roots: self.remote_root_infos(),
        })
    }

    pub async fn update_settings(&self, patch: SettingsPatch) -> Result<Settings, CoreError> {
        self.update_settings_scoped(patch, AccessScope::Local).await
    }

    async fn update_settings_scoped(
        &self,
        patch: SettingsPatch,
        scope: AccessScope,
    ) -> Result<Settings, CoreError> {
        // Settings are stored as separate key/value rows. Serialize the
        // read-merge-write so two concurrent partial PATCH requests cannot
        // overwrite each other with a stale snapshot.
        let _guard = self.inner.settings_lock.lock().await;
        let mut current = self.settings().await?;
        if let Some(max) = patch.max_concurrent_downloads {
            if !(1..=8).contains(&max) {
                return Err(CoreError::bad_request("同时下载数需在 1–8 之间"));
            }
            current.max_concurrent_downloads = max;
        }
        if let Some(dir) = patch.default_download_dir {
            let norm = self.normalize_download_dir(&dir)?;
            current.default_download_dir = norm;
        }
        let new_remote_roots = if let Some(inputs) = patch.remote_roots {
            if scope != AccessScope::Local {
                return Err(CoreError::forbidden(
                    "仅本机可配置远程可访问路径",
                ));
            }
            let roots = access::validate_remote_roots(
                &inputs,
                &self.inner.config.data_dir,
                &self.inner.root,
            )?;
            current.remote_roots = access::shared_root_infos(&roots);
            Some(roots)
        } else {
            None
        };
        let now = now_ms();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        for (key, value) in [
            (
                "max_concurrent_downloads",
                current.max_concurrent_downloads.to_string(),
            ),
            ("default_download_dir", current.default_download_dir.clone()),
        ] {
            sqlx::query(
                "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .bind(key)
            .bind(value)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        if let Some(roots) = &new_remote_roots {
            let serialized = serde_json::to_string(&access::shared_root_infos(roots))?;
            sqlx::query(
                "INSERT INTO settings(key, value, updated_at) VALUES('remote_roots', ?, ?) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .bind(serialized)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        if let Some(roots) = new_remote_roots {
            *self
                .inner
                .remote_roots
                .write()
                .unwrap_or_else(|error| error.into_inner()) = roots;
        }
        self.inner.download_notify.notify_waiters();
        self.publish("settings");
        Ok(current)
    }

    pub(crate) fn remote_root_infos(&self) -> Vec<crate::models::SharedRootInfo> {
        let roots = self
            .inner
            .remote_roots
            .read()
            .unwrap_or_else(|error| error.into_inner());
        access::shared_root_infos(&roots)
    }

    pub async fn update_settings_for_scope(
        &self,
        patch: SettingsPatch,
        scope: AccessScope,
    ) -> Result<Settings, CoreError> {
        self.update_settings_scoped(patch, scope).await
    }

    pub async fn system_info(&self) -> Result<SystemInfo, CoreError> {
        let settings = self.settings().await?;
        let root_display = display_path(&self.inner.root);
        let root_name = std::path::Path::new(&root_display)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or(root_display);
        let data_dir = std::fs::canonicalize(&self.inner.config.data_dir)
            .unwrap_or_else(|_| self.inner.config.data_dir.clone());
        Ok(SystemInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            share_root_name: root_name,
            share_root: display_path(&self.inner.root),
            data_dir: display_path(&data_dir),
            parse_concurrency: self.inner.config.parse_concurrency.clamp(1, 3),
            max_concurrent_downloads: settings.max_concurrent_downloads,
            default_download_dir: settings.default_download_dir,
            remote_roots: settings.remote_roots,
            local_access: false,
            tools: self
                .inner
                .tool_info
                .read()
                .map(|guard| guard.clone())
                .unwrap_or_else(|error| error.into_inner().clone()),
            server: None,
        })
    }
}
