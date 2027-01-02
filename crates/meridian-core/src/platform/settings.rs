//! Service defaults, settings persistence and system information.

use crate::error::CoreError;
use crate::models::{
    now_ms, AccessScope, ParseSettings, ParseSettingsPatch, Settings, SettingsPatch, SystemInfo,
};
use crate::modules::files::access;
use crate::service::AppService;
use sqlx::QueryBuilder;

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

impl ParseSettings {
    fn apply(&mut self, patch: ParseSettingsPatch) -> Result<(), CoreError> {
        if let Some(v) = patch.parse_concurrency {
            if !(1..=8).contains(&v) {
                return Err(CoreError::bad_request("解析并发应为 1–8"));
            }
            self.parse_concurrency = v;
        }
        if let Some(v) = patch.parse_site_concurrency {
            if !(1..=4).contains(&v) {
                return Err(CoreError::bad_request("同站点并发应为 1–4"));
            }
            self.parse_site_concurrency = v;
        }
        if let Some(v) = patch.parse_socket_timeout_secs {
            if !(10..=90).contains(&v) {
                return Err(CoreError::bad_request("网络超时应为 10–90 秒"));
            }
            self.parse_socket_timeout_secs = v;
        }
        if let Some(v) = patch.parse_timeout_secs {
            if !(30..=300).contains(&v) {
                return Err(CoreError::bad_request("整体解析超时应为 30–300 秒"));
            }
            self.parse_timeout_secs = v;
        }
        if let Some(v) = patch.parse_retries {
            if v > 3 {
                return Err(CoreError::bad_request("自动重试应为 0–3 次"));
            }
            self.parse_retries = v;
        }
        if let Some(v) = patch.parse_retry_delays_secs {
            if v.iter().any(|n| !(1..=60).contains(n)) {
                return Err(CoreError::bad_request("每次重试间隔应为 1–60 秒"));
            }
            self.parse_retry_delays_secs = v;
        }
        if let Some(v) = patch.parse_history_limit {
            if v > 200 {
                return Err(CoreError::bad_request(
                    "每条任务可保留 1–200 条诊断记录，0 表示全部保留",
                ));
            }
            self.parse_history_limit = v;
        }
        Ok(())
    }
}

pub(crate) async fn load_parse_settings(
    pool: &sqlx::SqlitePool,
    config: &crate::CoreConfig,
) -> Result<ParseSettings, CoreError> {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key='parse_settings'")
            .fetch_optional(pool)
            .await?;
    let mut settings = ParseSettings {
        parse_concurrency: config.parse_concurrency.clamp(1, 8),
        parse_timeout_secs: config.parse_timeout_secs.clamp(1, 300),
        ..Default::default()
    };
    if let Some(raw) = raw {
        let mut stored: ParseSettingsPatch = serde_json::from_str(&raw)?;
        // Embedded test/services may set a shorter initial budget than the UI minimum.
        if settings.parse_timeout_secs < 30
            && stored.parse_timeout_secs == Some(settings.parse_timeout_secs)
        {
            stored.parse_timeout_secs = None;
        }
        settings.apply(stored)?;
    }
    if let Some(v) = config.parse_concurrency_override {
        settings.parse_concurrency = v.clamp(1, 8);
    }
    Ok(settings)
}

impl AppService {
    pub(crate) fn parser_options(&self) -> ParseSettings {
        *self
            .inner
            .parse_settings
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub async fn settings(&self) -> Result<Settings, CoreError> {
        let max: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key = 'max_concurrent_downloads'")
                .fetch_optional(&self.inner.pool)
                .await?;
        let dir: Option<String> =
            sqlx::query_scalar("SELECT value FROM settings WHERE key = 'default_download_dir'")
                .fetch_optional(&self.inner.pool)
                .await?;
        let max_concurrent_downloads = max
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(self.inner.config.initial_max_downloads as u32)
            .clamp(1, 8);
        // An empty stored value is a valid setting: it means the shared root itself.
        let default_download_dir =
            dir.unwrap_or_else(|| self.inner.config.default_download_dir.clone());
        Ok(Settings {
            parser: self.parser_options(),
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
        self.ensure_running()?;
        let _mutations = if patch.remote_roots.is_some() {
            Some(self.inner.file_mutations.lock().await)
        } else {
            None
        };
        let _scan = if patch.remote_roots.is_some() {
            Some(self.inner.library_scan_lock.lock().await)
        } else {
            None
        };
        let mut current = self.settings().await?;
        let parser_changed = patch.parser != ParseSettingsPatch::default();
        #[cfg(not(feature = "downloads"))]
        if parser_changed
            || patch.max_concurrent_downloads.is_some()
            || patch.default_download_dir.is_some()
            || patch.expected_defaults.is_some()
        {
            return Err(CoreError::bad_request("此版本未启用解析下载"));
        }
        if parser_changed {
            if scope != AccessScope::Local {
                return Err(CoreError::forbidden("仅主机可修改解析设置"));
            }
            current.parser.apply(patch.parser)?;
        }
        if let Some((max, dir)) = patch.expected_defaults {
            if max != current.max_concurrent_downloads || dir != current.default_download_dir {
                return Err(CoreError::conflict(
                    "默认值已被其他设备修改，请核对后重新保存",
                ));
            }
        }
        if let Some(max) = patch.max_concurrent_downloads {
            if !(1..=8).contains(&max) {
                return Err(CoreError::bad_request("同时下载数需在 1–8 之间"));
            }
            current.max_concurrent_downloads = max;
        }
        #[cfg(feature = "downloads")]
        if let Some(dir) = patch.default_download_dir {
            let norm = self.normalize_download_dir(&dir)?;
            current.default_download_dir = norm;
        }
        let new_remote_roots = if let Some(inputs) = patch.remote_roots {
            if scope != AccessScope::Local {
                return Err(CoreError::forbidden("仅本机可配置远程可访问路径"));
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
        #[cfg(feature = "downloads")]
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
        if parser_changed {
            sqlx::query(
                "INSERT INTO settings(key,value,updated_at) VALUES('parse_settings',?,?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
            )
            .bind(serde_json::to_string(&current.parser)?)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            if current.parser.parse_history_limit > 0 {
                sqlx::query("DELETE FROM parse_attempts WHERE id IN (
                  SELECT id FROM (SELECT id, row_number() OVER(PARTITION BY parse_id ORDER BY id DESC) n
                  FROM parse_attempts WHERE finished_at IS NOT NULL) WHERE n>?)")
                  .bind(current.parser.parse_history_limit).execute(&mut *tx).await?;
            }
        }
        if let Some(roots) = &new_remote_roots {
            sqlx::query("DELETE FROM remote_roots")
                .execute(&mut *tx)
                .await?;
            for root in roots {
                let path = display_path(&root.path);
                sqlx::query("INSERT OR IGNORE INTO root_bindings(id,path) VALUES(?,?)")
                    .bind(&root.id)
                    .bind(&path)
                    .execute(&mut *tx)
                    .await?;
                let bound: String = sqlx::query_scalar("SELECT path FROM root_bindings WHERE id=?")
                    .bind(&root.id)
                    .fetch_one(&mut *tx)
                    .await?;
                if bound != path {
                    return Err(CoreError::conflict(
                        "共享路径 ID 已绑定其他目录，请重新添加",
                    ));
                }
                sqlx::query(
                    "INSERT INTO remote_roots(id, name, path, created_at, updated_at) \
                     VALUES(?, ?, ?, ?, ?)",
                )
                .bind(&root.id)
                .bind(&root.name)
                .bind(display_path(&root.path))
                .bind(now)
                .bind(now)
                .execute(&mut *tx)
                .await?;
            }
            let remote_ids: Vec<String> =
                sqlx::query_scalar("SELECT id FROM remote_roots ORDER BY id")
                    .fetch_all(&mut *tx)
                    .await?;
            let root_ids: Vec<String> =
                sqlx::query_scalar("SELECT DISTINCT root_id FROM library_counts ORDER BY root_id")
                    .fetch_all(&mut *tx)
                    .await?;
            // The unique (root_id,path) index serves these prefix ranges; the
            // previous per-row substr check scanned every stored path.
            for root_id in root_ids {
                let mut delete = QueryBuilder::new("DELETE FROM library_files WHERE root_id=");
                delete
                    .push_bind(root_id)
                    .push(" AND path >= ")
                    .push_bind("@root/")
                    .push(" AND path < ")
                    .push_bind("@root0");
                if !remote_ids.is_empty() {
                    delete.push(" AND NOT (");
                    for (index, id) in remote_ids.iter().enumerate() {
                        if index > 0 {
                            delete.push(" OR ");
                        }
                        delete
                            .push("(path >= ")
                            .push_bind(format!("@root/{id}/"))
                            .push(" AND path < ")
                            .push_bind(format!("@root/{id}0"))
                            .push(")");
                    }
                    delete.push(")");
                }
                delete.build().execute(&mut *tx).await?;
            }
            sqlx::query("DELETE FROM settings WHERE key = 'remote_roots'")
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        if parser_changed {
            *self
                .inner
                .parse_settings
                .write()
                .unwrap_or_else(|e| e.into_inner()) = current.parser;
            #[cfg(feature = "downloads")]
            self.inner.parse_notify.notify_one();
        }
        if let Some(roots) = new_remote_roots {
            *self
                .inner
                .remote_roots
                .write()
                .unwrap_or_else(|error| error.into_inner()) = roots;
            self.mark_library_scan_stale().await?;
            self.publish("files");
            self.publish("library");
        }
        #[cfg(feature = "downloads")]
        self.inner.download_notify.notify_one();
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
            resumable_upload_bytes: crate::modules::files::uploads::MAX_SIZE,
            max_upload_bytes: crate::modules::files::manage::MAX_UPLOAD_BYTES,
            image_thumbnails: cfg!(target_os = "macos"),
            workspace_id: self.workspace_id().to_owned(),
            permissions: None,
            version: env!("CARGO_PKG_VERSION").to_string(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            share_root_name: root_name,
            share_root: display_path(&self.inner.root),
            data_dir: display_path(&data_dir),
            parser: settings.parser,
            max_concurrent_downloads: settings.max_concurrent_downloads,
            default_download_dir: settings.default_download_dir,
            remote_roots: settings.remote_roots,
            local_access: false,
            directory_only: false,
            vision_enabled: cfg!(feature = "vision"),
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

#[cfg(test)]
mod tests {
    use crate::models::{SettingsPatch, SharedRootInput};
    use crate::{AppService, CoreConfig};

    #[tokio::test]
    async fn revoking_remote_roots_removes_virtual_paths_across_root_scopes() {
        let tmp = tempfile::tempdir().unwrap();
        let keep = tmp.path().join("keep");
        let drop = tmp.path().join("drop");
        std::fs::create_dir_all(&keep).unwrap();
        std::fs::create_dir_all(&drop).unwrap();
        let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("state"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        service
            .update_settings(SettingsPatch {
                remote_roots: Some(vec![
                    SharedRootInput {
                        id: Some("keep".into()),
                        name: Some("Keep".into()),
                        path: keep.to_string_lossy().into_owned(),
                    },
                    SharedRootInput {
                        id: Some("drop".into()),
                        name: Some("Drop".into()),
                        path: drop.to_string_lossy().into_owned(),
                    },
                ]),
                ..Default::default()
            })
            .await
            .unwrap();
        for (root, path) in [
            ("(SELECT id FROM active_root)", "plain.txt"),
            ("(SELECT id FROM active_root)", "@root/keep/one.mp4"),
            ("(SELECT id FROM active_root)", "@root/drop/two.mp4"),
            ("'other-root'", "other.txt"),
            ("'other-root'", "@root/keep/three.mp4"),
            ("'other-root'", "@root/drop/four.mp4"),
        ] {
            sqlx::query(&format!(
                "INSERT INTO library_files(root_id,path,file_name,category,file_kind,size,modified_at,scanned_at,search_text)
                 VALUES({root},?1,?1,'video','video',1,1,1,?1)"
            ))
            .bind(path)
            .execute(service.pool())
            .await
            .unwrap();
        }

        service
            .update_settings(SettingsPatch {
                remote_roots: Some(vec![SharedRootInput {
                    id: Some("keep".into()),
                    name: Some("Keep".into()),
                    path: keep.to_string_lossy().into_owned(),
                }]),
                ..Default::default()
            })
            .await
            .unwrap();
        let paths: Vec<String> = sqlx::query_scalar(
            "SELECT path FROM library_files WHERE path NOT LIKE '@root/%' OR path LIKE '@root/keep/%' ORDER BY path",
        )
        .fetch_all(service.pool())
        .await
        .unwrap();
        assert_eq!(
            paths,
            vec![
                "@root/keep/one.mp4",
                "@root/keep/three.mp4",
                "other.txt",
                "plain.txt",
            ]
        );

        service
            .update_settings(SettingsPatch {
                remote_roots: Some(vec![]),
                ..Default::default()
            })
            .await
            .unwrap();
        let paths: Vec<String> = sqlx::query_scalar("SELECT path FROM library_files ORDER BY path")
            .fetch_all(service.pool())
            .await
            .unwrap();
        assert_eq!(paths, vec!["other.txt", "plain.txt"]);
        service.shutdown().await;
    }
}
