//! Clipboard history and cross-device shared clipboard operations.

use crate::error::CoreError;
use crate::models::*;
use crate::service::AppService;
use sha2::{Digest, Sha256};
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, Sqlite, Transaction};

const SETTING_SHARING_ENABLED: &str = "clipboard_sharing_enabled";
const SETTING_SHARE_CAPTURES: &str = "clipboard_share_captures";
const SETTING_AUTO_CAPTURE: &str = "clipboard_auto_capture";
const SETTING_MAX_ITEMS: &str = "clipboard_max_items";
const SETTING_RETENTION_DAYS: &str = "clipboard_retention_days";

pub const MAX_CLIPBOARD_BYTES: usize = 64 * 1024;
pub const DEFAULT_CLIPBOARD_MAX_ITEMS: u32 = 200;
pub const DEFAULT_CLIPBOARD_RETENTION_DAYS: u32 = 30;

fn normalize_clipboard_text(raw: &str) -> Result<String, CoreError> {
    let text = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\0', "");
    if text.trim().is_empty() {
        return Err(CoreError::bad_request("剪贴板内容不能为空"));
    }
    if text.len() > MAX_CLIPBOARD_BYTES {
        return Err(CoreError::bad_request(format!(
            "剪贴板内容过长（最多 {} KB）",
            MAX_CLIPBOARD_BYTES / 1024
        )));
    }
    Ok(text)
}

fn clipboard_kind(text: &str) -> &'static str {
    if text.contains("http://") || text.contains("https://") {
        "link"
    } else {
        "text"
    }
}

fn content_hash(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

fn row_to_clipboard_item(row: &SqliteRow) -> Result<ClipboardItem, sqlx::Error> {
    Ok(ClipboardItem {
        id: row.try_get("id")?,
        kind: row.try_get("kind")?,
        text: row.try_get("text")?,
        content_hash: row.try_get("content_hash")?,
        source_device_id: row.try_get("source_device_id")?,
        source_name: row.try_get("source_name")?,
        shared: row.try_get::<i64, _>("shared")? != 0,
        pinned: row.try_get::<i64, _>("pinned")? != 0,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn parse_bool_setting(raw: Option<String>, default: bool) -> bool {
    match raw.as_deref().map(str::trim) {
        Some("true") | Some("1") => true,
        Some("false") | Some("0") => false,
        _ => default,
    }
}

impl AppService {
    pub async fn clipboard_settings(&self) -> Result<ClipboardSettings, CoreError> {
        if let Some(cached) = self.inner.clipboard_config.read().await.as_ref() {
            return Ok(cached.clone());
        }
        let mut cache = self.inner.clipboard_config.write().await;
        if let Some(cached) = cache.as_ref() {
            return Ok(cached.clone());
        }
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT key,value FROM settings WHERE key GLOB 'clipboard_*'")
                .fetch_all(&self.inner.pool)
                .await?;
        let mut values: std::collections::HashMap<_, _> = rows.into_iter().collect();
        let settings = ClipboardSettings {
            sharing_enabled: values.remove(SETTING_SHARING_ENABLED).map_or_else(
                || ClipboardSettings::default().sharing_enabled,
                |stored| parse_bool_setting(Some(stored), false),
            ),
            share_captures: parse_bool_setting(values.remove(SETTING_SHARE_CAPTURES), false),
            auto_capture: parse_bool_setting(
                values.remove(SETTING_AUTO_CAPTURE),
                self.inner.config.capture_by_default,
            ),
            max_items: values
                .remove(SETTING_MAX_ITEMS)
                .and_then(|v| v.parse().ok())
                .unwrap_or(DEFAULT_CLIPBOARD_MAX_ITEMS)
                .clamp(20, 2000),
            retention_days: values
                .remove(SETTING_RETENTION_DAYS)
                .and_then(|v| v.parse().ok())
                .unwrap_or(DEFAULT_CLIPBOARD_RETENTION_DAYS)
                .min(3650),
        };
        *cache = Some(settings.clone());
        Ok(settings)
    }

    pub async fn clipboard_state(&self, scope: AccessScope) -> Result<ClipboardState, CoreError> {
        Ok(ClipboardState {
            settings: self.clipboard_settings().await?,
            local_access: scope == AccessScope::Local,
        })
    }

    pub async fn update_clipboard_settings(
        &self,
        scope: AccessScope,
        patch: ClipboardSettingsPatch,
    ) -> Result<ClipboardState, CoreError> {
        if scope != AccessScope::Local {
            return Err(CoreError::forbidden("仅本机可修改剪贴板设置"));
        }
        let _guard = self.inner.settings_lock.lock().await;
        self.ensure_running()?;
        let mut next = self.clipboard_settings().await?;
        if let Some(value) = patch.sharing_enabled {
            next.sharing_enabled = value;
        }
        if let Some(value) = patch.auto_capture {
            next.auto_capture = value;
        }
        if let Some(value) = patch.share_captures {
            next.share_captures = value;
        }
        // Enabling network access alone must never republish local captures.
        if !next.sharing_enabled || !next.auto_capture {
            next.share_captures = false;
        }
        if let Some(value) = patch.max_items {
            if !(20..=2000).contains(&value) {
                return Err(CoreError::bad_request(
                    "剪贴板最大保存条数需在 20–2000 之间",
                ));
            }
            next.max_items = value;
        }
        if let Some(value) = patch.retention_days {
            if value > 3650 {
                return Err(CoreError::bad_request(
                    "剪贴板保留天数需在 0–3650 之间（0 表示不自动清理）",
                ));
            }
            next.retention_days = value;
        }
        let now = now_ms();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        for (key, value) in [
            (SETTING_SHARING_ENABLED, next.sharing_enabled.to_string()),
            (SETTING_AUTO_CAPTURE, next.auto_capture.to_string()),
            (SETTING_SHARE_CAPTURES, next.share_captures.to_string()),
            (SETTING_MAX_ITEMS, next.max_items.to_string()),
            (SETTING_RETENTION_DAYS, next.retention_days.to_string()),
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
        Self::clipboard_prune_tx(&mut tx, &next, now).await?;
        let mut cache = self.inner.clipboard_config.write().await;
        tx.commit().await?;
        *cache = Some(next.clone());
        self.publish("clipboard");
        Ok(ClipboardState {
            settings: next,
            local_access: true,
        })
    }

    async fn clipboard_prune_tx(
        tx: &mut Transaction<'_, Sqlite>,
        settings: &ClipboardSettings,
        now: Millis,
    ) -> Result<(), sqlx::Error> {
        if settings.retention_days > 0 {
            let cutoff = now.saturating_sub(i64::from(settings.retention_days) * 86_400_000);
            sqlx::query("DELETE FROM clipboard_items WHERE pinned = 0 AND created_at < ?")
                .bind(cutoff)
                .execute(&mut **tx)
                .await?;
        }
        sqlx::query(
            "DELETE FROM clipboard_items WHERE pinned = 0 AND id NOT IN ( \
                 SELECT id FROM clipboard_items WHERE pinned=0 ORDER BY created_at DESC, rowid DESC LIMIT ? \
             )",
        )
        .bind(i64::from(settings.max_items.max(1)))
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    pub async fn list_clipboard(
        &self,
        scope: AccessScope,
        q: Option<&str>,
        limit: Option<u32>,
    ) -> Result<ClipboardList, CoreError> {
        self.list_clipboard_page(scope, q, limit, 0).await
    }

    pub async fn list_clipboard_page(
        &self,
        scope: AccessScope,
        q: Option<&str>,
        limit: Option<u32>,
        offset: u32,
    ) -> Result<ClipboardList, CoreError> {
        let limit = limit.unwrap_or(200).clamp(1, 500);
        let local = scope == AccessScope::Local;
        let settings = self.clipboard_settings().await?;
        if !local && !settings.sharing_enabled {
            return Ok(ClipboardList {
                limit,
                offset,
                items: Vec::new(),
                total: 0,
                settings,
                local_access: false,
            });
        }
        let cutoff = if settings.retention_days == 0 {
            0
        } else {
            now_ms().saturating_sub(i64::from(settings.retention_days) * 86_400_000)
        };
        let search = q.unwrap_or("").trim();
        // Count and page from the same snapshot even if a capture arrives between reads.
        let mut snapshot = self.inner.pool.begin().await?;
        let shared_only: i64 = if local { 0 } else { 1 };
        let rows = sqlx::query(
            "SELECT id, kind, text, content_hash, source_device_id, source_name, shared, pinned, \
                    created_at, updated_at \
             FROM clipboard_items \
             WHERE (?1 = '' OR instr(lower(text), lower(?1)) > 0) \
               AND (?2 = 0 OR shared = 1) AND (pinned=1 OR created_at>=?3) \
             ORDER BY pinned DESC, created_at DESC, rowid DESC LIMIT ?4 OFFSET ?5",
        )
        .bind(search)
        .bind(shared_only)
        .bind(cutoff)
        .bind(i64::from(limit))
        .bind(i64::from(offset))
        .fetch_all(&mut *snapshot)
        .await?;
        let total: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM clipboard_items \
             WHERE (?1 = '' OR instr(lower(text), lower(?1)) > 0) \
               AND (?2 = 0 OR shared = 1) AND (pinned=1 OR created_at>=?3)",
        )
        .bind(search)
        .bind(shared_only)
        .bind(cutoff)
        .fetch_one(&mut *snapshot)
        .await?;
        snapshot.commit().await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(row_to_clipboard_item(&row)?);
        }
        Ok(ClipboardList {
            limit,
            offset,
            items,
            total: total.max(0) as u32,
            settings,
            local_access: local,
        })
    }

    pub async fn create_clipboard_item(
        &self,
        scope: AccessScope,
        identity: &ClientIdentity,
        req: ClipboardCreateRequest,
    ) -> Result<ClipboardItem, CoreError> {
        let local = scope == AccessScope::Local;
        let settings = self.clipboard_settings().await?;
        if !local && !settings.sharing_enabled {
            return Err(CoreError::forbidden(
                "主机未开启共享剪贴板，无法读取或写入共享内容",
            ));
        }
        let shared = !local || (settings.sharing_enabled && req.shared);
        let text = normalize_clipboard_text(&req.text)?;
        let hash = content_hash(&text);
        let kind = clipboard_kind(&text).to_string();
        let now = now_ms();
        let source_device_id = if local {
            None
        } else {
            identity.device_id.clone()
        };
        let source_name = if local {
            "本机".to_string()
        } else if identity.name.trim().is_empty() {
            "其他设备".to_string()
        } else {
            identity.name.trim().chars().take(64).collect()
        };

        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        // Never attribute a private capture to a previously shared submission.
        let existing = sqlx::query(
            "SELECT * FROM clipboard_items WHERE content_hash = ?1
            AND (shared=?2 OR (?3 AND ?2=1 AND source_device_id IS NULL))
            AND source_device_id IS ?4 AND source_name=?5 ORDER BY shared=?2 DESC LIMIT 1",
        )
        .bind(&hash)
        .bind(shared)
        .bind(local)
        .bind(&source_device_id)
        .bind(&source_name)
        .fetch_optional(&mut *tx)
        .await?;
        let item = if let Some(row) = existing {
            let id: String = row.try_get("id")?;
            let merged_shared = shared;
            sqlx::query(
                "UPDATE clipboard_items SET kind = ?, text = ?, shared = ?, source_device_id = ?, \
                 source_name = ?, created_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&kind)
            .bind(&text)
            .bind(if merged_shared { 1i64 } else { 0i64 })
            .bind(&source_device_id)
            .bind(&source_name)
            .bind(now)
            .bind(now)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            let updated = sqlx::query("SELECT * FROM clipboard_items WHERE id = ?")
                .bind(&id)
                .fetch_one(&mut *tx)
                .await?;
            row_to_clipboard_item(&updated)?
        } else {
            let id = format!("clip_{}", uuid::Uuid::new_v4().simple());
            sqlx::query(
                "INSERT INTO clipboard_items(id, kind, text, content_hash, source_device_id, \
                 source_name, shared, pinned, created_at, updated_at) \
                 VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
            )
            .bind(&id)
            .bind(&kind)
            .bind(&text)
            .bind(&hash)
            .bind(&source_device_id)
            .bind(&source_name)
            .bind(if shared { 1i64 } else { 0i64 })
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            ClipboardItem {
                id,
                kind,
                text,
                content_hash: hash,
                source_device_id,
                source_name,
                shared,
                pinned: false,
                created_at: now,
                updated_at: now,
            }
        };
        Self::clipboard_prune_tx(&mut tx, &settings, now).await?;
        tx.commit().await?;
        self.publish("clipboard");
        Ok(item)
    }

    pub async fn update_clipboard_item(
        &self,
        scope: AccessScope,
        id: &str,
        patch: ClipboardUpdateRequest,
    ) -> Result<ClipboardItem, CoreError> {
        if scope != AccessScope::Local {
            return Err(CoreError::forbidden("仅本机可修改剪贴板条目"));
        }
        let now = now_ms();
        let mut tx = self.inner.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row = sqlx::query("SELECT * FROM clipboard_items WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| CoreError::not_found("剪贴板条目不存在"))?;
        let mut item = row_to_clipboard_item(&row)?;
        if let Some(pinned) = patch.pinned {
            item.pinned = pinned;
        }
        if let Some(shared) = patch.shared {
            item.shared = shared;
        }
        item.updated_at = now;
        sqlx::query(
            "UPDATE clipboard_items SET pinned = ?, shared = ?, updated_at = ? WHERE id = ?",
        )
        .bind(if item.pinned { 1i64 } else { 0i64 })
        .bind(if item.shared { 1i64 } else { 0i64 })
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.publish("clipboard");
        Ok(item)
    }

    pub async fn delete_clipboard_item(
        &self,
        scope: AccessScope,
        id: &str,
    ) -> Result<(), CoreError> {
        if scope != AccessScope::Local {
            return Err(CoreError::forbidden("仅本机可删除剪贴板条目"));
        }
        let removed = sqlx::query("DELETE FROM clipboard_items WHERE id = ?")
            .bind(id)
            .execute(&self.inner.pool)
            .await?;
        if removed.rows_affected() == 0 {
            return Err(CoreError::not_found("剪贴板条目不存在"));
        }
        self.publish("clipboard");
        Ok(())
    }

    pub async fn clear_clipboard(
        &self,
        scope: AccessScope,
    ) -> Result<ClipboardClearResponse, CoreError> {
        if scope != AccessScope::Local {
            return Err(CoreError::forbidden("仅本机可清空剪贴板历史"));
        }
        let removed = sqlx::query("DELETE FROM clipboard_items")
            .execute(&self.inner.pool)
            .await?;
        self.publish("clipboard");
        Ok(ClipboardClearResponse {
            removed: removed.rows_affected().min(u32::MAX as u64) as u32,
        })
    }

    pub async fn clipboard_auto_capture_enabled(&self) -> bool {
        self.clipboard_settings()
            .await
            .map(|settings| settings.auto_capture)
            .unwrap_or(false)
    }

    /// Capture a local system clipboard change when auto-capture is enabled.
    /// Empty/oversized clipboard payloads are ignored rather than surfacing
    /// background errors.
    pub async fn capture_clipboard_local(
        &self,
        text: &str,
    ) -> Result<Option<ClipboardItem>, CoreError> {
        let settings = self.clipboard_settings().await?;
        if !settings.auto_capture {
            return Ok(None);
        }
        // Do not persist (or automatically broadcast) credentials copied from this app.
        let value = text.trim();
        if (value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
            || ["#meridian-", "/s/mf1.", "?token=", "&token=", "mg1."]
                .iter()
                .any(|part| value.contains(part))
            || normalize_clipboard_text(text).is_err()
        {
            return Ok(None);
        }
        let identity = ClientIdentity {
            device_id: None,
            name: "本机".to_string(),
            local: true,
        };
        let item = self
            .create_clipboard_item(
                AccessScope::Local,
                &identity,
                ClipboardCreateRequest {
                    text: text.to_string(),
                    shared: settings.sharing_enabled && settings.share_captures,
                },
            )
            .await?;
        Ok(Some(item))
    }
}
