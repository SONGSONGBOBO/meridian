//! Per-device LAN sharing authorization persisted in SQLite `share_devices`.
//!
//! Every authorized device owns an independent, revocable token. Requests are
//! validated against an in-memory cache for speed, while every management
//! action and throttled `last_used_at` update is written to SQLite. Legacy
//! `<data-dir>/share-devices.json` and `desktop-share-token` files are migrated
//! once and removed.

pub mod groups;

use crate::models::{now_ms, Millis};
use crate::platform::local_db;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};

const LEGACY_DEVICE_FILE_NAME: &str = "share-devices.json";
const LEGACY_TOKEN_FILE: &str = "desktop-share-token";
const LAST_USED_PERSIST_INTERVAL_MS: Millis = 30_000;
const MAX_NAME_CHARS: usize = 48;

const SHARE_DEVICES_DDL: &str = "CREATE TABLE IF NOT EXISTS share_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    updated_at INTEGER NOT NULL
)";

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct DevicePermissions {
    pub write: bool,
    pub delete: bool,
    pub downloads: bool,
    pub clipboard: bool,
}

impl DevicePermissions {
    pub fn all() -> Self {
        Self {
            write: true,
            delete: true,
            downloads: true,
            clipboard: true,
        }
    }

    pub fn legacy() -> Self {
        Self {
            write: true,
            delete: false,
            downloads: true,
            clipboard: true,
        }
    }
}

/// Only the owning desktop chooses this scope. It is never part of a delegated credential.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub enum DeviceAccess {
    #[default]
    Shared,
    Host,
    Directories {
        groups: Vec<String>,
    },
}

impl DeviceAccess {
    pub fn restricted(&self) -> bool {
        matches!(self, Self::Directories { .. })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShareDevice {
    pub id: String,
    pub name: String,
    pub token: String,
    #[serde(default)]
    pub access: DeviceAccess,
    #[serde(default = "DevicePermissions::legacy")]
    pub permissions: DevicePermissions,
    pub created_at: Millis,
    pub last_used_at: Option<Millis>,
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn clean_name(name: &str) -> String {
    let trimmed = name.trim();
    trimmed
        .chars()
        .take(MAX_NAME_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

fn default_name(existing: &[ShareDevice]) -> String {
    let start = existing.len() + 1;
    for index in start..=start + 9999 {
        let candidate = format!("设备 {index}");
        if !existing.iter().any(|device| device.name == candidate) {
            return candidate;
        }
    }
    format!("设备 {}", existing.len() + 1)
}

fn legacy_token(data_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(data_dir.join(LEGACY_TOKEN_FILE)).ok()?;
    let token = text.trim();
    if token.len() >= 32
        && token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        Some(token.to_string())
    } else {
        None
    }
}

fn ensure_share_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SHARE_DEVICES_DDL)?;
    let has: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('share_devices') WHERE name='permissions')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        conn.execute_batch("ALTER TABLE share_devices ADD COLUMN permissions TEXT")?;
    }
    let has_access: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('share_devices') WHERE name='access_policy')",
        [], |r| r.get(0),
    )?;
    if !has_access {
        conn.execute_batch(r#"ALTER TABLE share_devices ADD COLUMN access_policy TEXT NOT NULL DEFAULT '{"mode":"shared"}'"#)?;
    }
    Ok(())
}

fn load_devices(conn: &Connection) -> Result<Vec<ShareDevice>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, token, created_at, last_used_at, permissions, access_policy \
             FROM share_devices ORDER BY created_at ASC, rowid ASC",
        )
        .map_err(|error| format!("无法读取授权设备：{error}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ShareDevice {
                id: row.get(0)?,
                name: row.get(1)?,
                token: row.get(2)?,
                access: serde_json::from_str(&row.get::<_, String>(6)?)
                    .unwrap_or_else(|_| DeviceAccess::Directories { groups: vec![] }),
                created_at: row.get(3)?,
                last_used_at: row.get(4)?,
                permissions: row
                    .get::<_, Option<String>>(5)?
                    .map(|raw| serde_json::from_str(&raw).unwrap_or_default())
                    .unwrap_or_else(DevicePermissions::legacy),
            })
        })
        .map_err(|error| format!("无法读取授权设备：{error}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("无法读取授权设备：{error}"))
}

fn persist_device(conn: &Connection, device: &ShareDevice) -> Result<(), String> {
    conn.execute(
        "INSERT INTO share_devices(id, name, token, created_at, last_used_at, updated_at, permissions, access_policy) \
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(id) DO UPDATE SET \
             name = excluded.name, token = excluded.token, permissions=excluded.permissions, access_policy=excluded.access_policy, \
             last_used_at = excluded.last_used_at, updated_at = excluded.updated_at",
        params![
            device.id,
            device.name,
            device.token,
            device.created_at,
            device.last_used_at,
            now_ms(), serde_json::to_string(&device.permissions).map_err(|e|e.to_string())?,
            serde_json::to_string(&device.access).map_err(|e|e.to_string())?
        ],
    )
    .map_err(|error| format!("无法保存授权设备到数据库：{error}"))?;
    Ok(())
}

pub struct ShareDeviceStore {
    data_dir: std::path::PathBuf,
    sync_secrets: Arc<dyn super::group_sync::SyncSecrets>,
    conn: Mutex<Option<Connection>>,
    devices: RwLock<Vec<ShareDevice>>,
    groups: Mutex<groups::Vault>,
}

impl std::fmt::Debug for ShareDeviceStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShareDeviceStore").finish_non_exhaustive()
    }
}

impl ShareDeviceStore {
    /// Open the SQLite-backed device store. On first run, a pre-existing
    /// legacy JSON device list or global share token is migrated into the
    /// `share_devices` table so already-unlocked phones keep working.
    pub fn open(data_dir: &Path) -> Arc<Self> {
        Self::open_with_secrets(
            data_dir,
            Arc::new(super::group_sync::SessionSecrets::default()),
        )
    }

    pub fn sync_secrets(&self) -> Arc<dyn super::group_sync::SyncSecrets> {
        self.sync_secrets.clone()
    }

    pub fn open_with_secrets(
        data_dir: &Path,
        sync_secrets: Arc<dyn super::group_sync::SyncSecrets>,
    ) -> Arc<Self> {
        let mut devices: Vec<ShareDevice> = Vec::new();
        let mut connection: Option<Connection> = None;
        match local_db::open(data_dir) {
            Ok(conn) => {
                if let Err(error) = ensure_share_schema(&conn) {
                    eprintln!("[meridian] warning: 无法初始化授权设备表：{error}");
                } else {
                    match load_devices(&conn) {
                        Ok(list) => devices = list,
                        Err(error) => eprintln!("[meridian] warning: {error}"),
                    }
                    if !devices.is_empty() {
                        let legacy_path = data_dir.join(LEGACY_DEVICE_FILE_NAME);
                        if legacy_path.is_file() {
                            let _ = fs::remove_file(&legacy_path);
                        }
                        let legacy_token_path = data_dir.join(LEGACY_TOKEN_FILE);
                        if legacy_token_path.is_file() {
                            let _ = fs::remove_file(&legacy_token_path);
                        }
                    }
                    if devices.is_empty() {
                        let legacy_path = data_dir.join(LEGACY_DEVICE_FILE_NAME);
                        if legacy_path.is_file() {
                            match fs::read_to_string(&legacy_path)
                                .map_err(|error| format!("无法读取旧授权设备文件：{error}"))
                                .and_then(|text| {
                                    serde_json::from_str::<Vec<ShareDevice>>(&text)
                                        .map_err(|error| format!("无法解析旧授权设备文件：{error}"))
                                }) {
                                Ok(list) => {
                                    let migrated = (|| -> Result<(), String> {
                                        let tx = conn.unchecked_transaction().map_err(|error| {
                                            format!("无法迁移授权设备：{error}")
                                        })?;
                                        for device in &list {
                                            persist_device(&tx, device)?;
                                        }
                                        tx.commit().map_err(|error| {
                                            format!("无法提交授权设备迁移：{error}")
                                        })?;
                                        Ok(())
                                    })();
                                    match migrated {
                                        Ok(()) => {
                                            devices = list;
                                            let _ = fs::remove_file(&legacy_path);
                                        }
                                        Err(error) => eprintln!("[meridian] warning: {error}"),
                                    }
                                }
                                Err(error) => eprintln!(
                                    "[meridian] warning: 旧授权设备文件 {} 迁移失败：{error}",
                                    legacy_path.display()
                                ),
                            }
                        }
                    }
                    if devices.is_empty() {
                        if let Some(token) = legacy_token(data_dir) {
                            let device = ShareDevice {
                                id: uuid::Uuid::new_v4().simple().to_string(),
                                name: "旧版共享设备（已迁移）".to_string(),
                                token,
                                access: DeviceAccess::Shared,
                                permissions: DevicePermissions::legacy(),
                                created_at: now_ms(),
                                last_used_at: None,
                            };
                            match persist_device(&conn, &device) {
                                Ok(()) => {
                                    devices.push(device);
                                    let _ = fs::remove_file(data_dir.join(LEGACY_TOKEN_FILE));
                                }
                                Err(error) => eprintln!("[meridian] warning: {error}"),
                            }
                        }
                    }
                    connection = Some(conn);
                }
            }
            Err(error) => eprintln!("[meridian] warning: {error}"),
        }
        Arc::new(Self {
            data_dir: data_dir.to_path_buf(),
            sync_secrets,
            groups: Mutex::new(groups::Vault::open(connection.as_ref())),
            conn: Mutex::new(connection),
            devices: RwLock::new(devices),
        })
    }

    fn with_connection<T>(
        &self,
        action: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let guard = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let conn = guard
            .as_ref()
            .ok_or_else(|| "授权设备数据库不可用".to_string())?;
        action(conn)
    }

    pub fn list(&self) -> Vec<ShareDevice> {
        self.devices
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn create(&self, name: Option<&str>) -> Result<ShareDevice, String> {
        self.create_with_access(name, DevicePermissions::default(), None)
    }

    fn new_device(
        devices: &[ShareDevice],
        name: Option<&str>,
        permissions: DevicePermissions,
    ) -> ShareDevice {
        let display_name = clean_name(name.unwrap_or(""));
        let display_name = if display_name.is_empty() {
            default_name(devices)
        } else {
            display_name
        };
        ShareDevice {
            id: uuid::Uuid::new_v4().simple().to_string(),
            name: display_name,
            token: new_token(),
            access: DeviceAccess::Shared,
            permissions,
            created_at: now_ms(),
            last_used_at: None,
        }
    }

    pub fn set_permissions(
        &self,
        id: &str,
        permissions: DevicePermissions,
    ) -> Result<ShareDevice, String> {
        let mut guard = self.devices.write().unwrap_or_else(|e| e.into_inner());
        let device = guard
            .iter_mut()
            .find(|d| d.id == id)
            .ok_or("未找到授权设备")?;
        let mut updated = device.clone();
        updated.permissions = permissions;
        self.with_connection(|conn| persist_device(conn, &updated))?;
        *device = updated.clone();
        Ok(updated)
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<ShareDevice, String> {
        let display_name = clean_name(name);
        if display_name.is_empty() {
            return Err("设备名称不能为空".to_string());
        }
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let Some(index) = guard.iter().position(|device| device.id == id) else {
            return Err("未找到该授权设备".to_string());
        };
        let mut updated = guard[index].clone();
        updated.name = display_name;
        self.with_connection(|conn| {
            let changed = conn
                .execute(
                    "UPDATE share_devices SET name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![updated.name, now_ms(), id],
                )
                .map_err(|error| format!("无法保存授权设备到数据库：{error}"))?;
            if changed == 0 {
                return Err("未找到该授权设备".to_string());
            }
            Ok(())
        })?;
        guard[index] = updated.clone();
        Ok(updated)
    }

    /// Replace a device token. The previous token stops working immediately.
    pub fn rotate_token(&self, id: &str) -> Result<ShareDevice, String> {
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let Some(index) = guard.iter().position(|device| device.id == id) else {
            return Err("未找到该授权设备".to_string());
        };
        let mut updated = guard[index].clone();
        updated.token = new_token();
        updated.last_used_at = None;
        self.with_connection(|conn| {
            let changed = conn
                .execute(
                    "UPDATE share_devices SET token = ?1, last_used_at = NULL, updated_at = ?2 WHERE id = ?3",
                    params![updated.token, now_ms(), id],
                )
                .map_err(|error| format!("无法保存授权设备到数据库：{error}"))?;
            if changed == 0 {
                return Err("未找到该授权设备".to_string());
            }
            Ok(())
        })?;
        guard[index] = updated.clone();
        Ok(updated)
    }

    pub fn revoke(&self, id: &str) -> Result<(), String> {
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let Some(index) = guard.iter().position(|device| device.id == id) else {
            return Err("未找到该授权设备".to_string());
        };
        self.with_connection(|conn| {
            let changed = conn
                .execute("DELETE FROM share_devices WHERE id = ?1", params![id])
                .map_err(|error| format!("无法从数据库移除授权设备：{error}"))?;
            if changed == 0 {
                return Err("未找到该授权设备".to_string());
            }
            Ok(())
        })?;
        guard.remove(index);
        Ok(())
    }

    /// Validate a candidate token against all active devices in constant time
    /// per entry, and asynchronously persist a throttled `lastUsedAt` update.
    pub fn validate_token(&self, candidate: &str) -> bool {
        self.validate_and_touch(candidate).is_some()
    }

    pub fn validate_and_touch(&self, candidate: &str) -> Option<String> {
        self.validate_and_touch_device(candidate)
            .map(|device| device.id)
    }

    /// Like `validate_and_touch`, but returns the matched device (including
    /// its display name) so middleware/routes can attribute actions.
    pub fn validate_and_touch_device(&self, candidate: &str) -> Option<ShareDevice> {
        let candidate = candidate.trim();
        if candidate.is_empty() {
            return None;
        }
        let matched = {
            let guard = self
                .devices
                .read()
                .unwrap_or_else(|error| error.into_inner());
            let mut matched: Option<ShareDevice> = None;
            for device in guard.iter() {
                if constant_time_eq(&device.token, candidate) {
                    matched = Some(device.clone());
                }
            }
            matched
        };
        let matched = matched?;
        let id = matched.id.clone();
        let now = now_ms();
        if matched
            .last_used_at
            .map(|previous| now.saturating_sub(previous) < LAST_USED_PERSIST_INTERVAL_MS)
            .unwrap_or(false)
        {
            return Some(matched);
        }
        let updated = {
            let mut guard = self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner());
            let device = guard
                .iter_mut()
                .find(|device| device.id == id && constant_time_eq(&device.token, candidate))?;
            device.last_used_at = Some(now);
            device.clone()
        };
        let _ = self.with_connection(|conn| {
            conn.execute(
                "UPDATE share_devices SET last_used_at = ?1, updated_at = ?2 WHERE id = ?3",
                params![now, now, id],
            )
            .map_err(|error| format!("无法更新授权设备使用时间：{error}"))?;
            Ok(())
        });
        Some(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_devices_keep_basic_permissions_and_invalid_policies_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        let conn = local_db::open(temp.path()).unwrap();
        conn.execute_batch(SHARE_DEVICES_DDL).unwrap();
        conn.execute_batch(
            "INSERT INTO share_devices (id,name,token,created_at,updated_at)
             VALUES ('old','old','legacy-test-token',0,0)",
        )
        .unwrap();
        drop(conn);
        let store = ShareDeviceStore::open(temp.path());
        let old = &store.list()[0];
        assert_eq!(old.access, DeviceAccess::Shared);
        assert_eq!(old.permissions, DevicePermissions::legacy());
        store
            .set_device_access(&old.id, DeviceAccess::Host)
            .unwrap();
        let rotated = store.rotate_token(&old.id).unwrap();
        let reopened = ShareDeviceStore::open(temp.path());
        assert!(reopened.validate_and_touch_device(&old.token).is_none());
        assert_eq!(
            reopened
                .validate_and_touch_device(&rotated.token)
                .unwrap()
                .access,
            DeviceAccess::Host
        );
        reopened
            .with_connection(|conn| {
                conn.execute_batch("UPDATE share_devices SET access_policy='invalid'")
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(
            ShareDeviceStore::open(temp.path()).list()[0].access,
            DeviceAccess::Directories { groups: vec![] }
        );
    }

    #[test]
    fn failed_group_write_leaves_no_authorized_device() {
        let temp = tempfile::tempdir().unwrap();
        let store = ShareDeviceStore::open(temp.path());
        let group = store.save_group(None, "客厅", "主机", vec![]).unwrap();
        store
            .with_connection(|conn| {
                conn.execute_batch(
                    "CREATE TEMP TRIGGER deny_group BEFORE UPDATE ON share_group_state
             BEGIN SELECT RAISE(ABORT, 'cannot update group'); END;",
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(store
            .create_with_access(Some("TV"), DevicePermissions::default(), Some(&group))
            .is_err());
        assert!(store.list().is_empty());
        assert!(store.group_panel(None).unwrap().groups[0]
            .members
            .is_empty());
        assert!(ShareDeviceStore::open(temp.path()).list().is_empty());
    }

    #[test]
    fn creates_one_token_per_device_and_persists_management_actions_in_sqlite() {
        let temp = tempfile::tempdir().unwrap();
        let store = ShareDeviceStore::open(temp.path());
        assert!(store.list().is_empty());

        let phone = store.create(Some("我的手机")).unwrap();
        let laptop = store.create(None).unwrap();
        assert_eq!(phone.name, "我的手机");
        assert_eq!(laptop.name, "设备 2");
        assert_eq!(phone.token.len(), 64);
        assert_eq!(laptop.token.len(), 64);
        assert_ne!(phone.token, laptop.token);
        assert!(store.validate_token(&phone.token));
        assert!(!store.validate_token("not-a-token"));

        let renamed = store.rename(&phone.id, " 客厅手机 ").unwrap();
        assert_eq!(renamed.name, "客厅手机");

        let rotated = store.rotate_token(&phone.id).unwrap();
        assert_ne!(rotated.token, phone.token);
        assert!(!store.validate_token(&phone.token));
        assert!(store.validate_token(&rotated.token));

        store.revoke(&laptop.id).unwrap();
        assert!(!store.validate_token(&laptop.token));
        assert_eq!(store.list().len(), 1);
        assert!(!temp.path().join(LEGACY_DEVICE_FILE_NAME).exists());
        assert!(temp.path().join("meridian.sqlite").is_file());

        let reopened = ShareDeviceStore::open(temp.path());
        assert_eq!(reopened.list().len(), 1);
        assert_eq!(reopened.list()[0].token, rotated.token);
        assert!(reopened.list()[0].last_used_at.is_some());
        assert!(reopened.validate_token(&rotated.token));
        assert!(!reopened.validate_token(&laptop.token));
    }

    #[test]
    fn migrates_legacy_json_device_list_and_removes_json_file() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = vec![
            ShareDevice {
                id: "legacy-a".to_string(),
                access: DeviceAccess::Shared,
                name: "旧手机".to_string(),
                token: "a".repeat(64),
                permissions: DevicePermissions::legacy(),
                created_at: 100,
                last_used_at: Some(200),
            },
            ShareDevice {
                id: "legacy-b".to_string(),
                access: DeviceAccess::Shared,
                name: "旧平板".to_string(),
                token: "b".repeat(64),
                permissions: DevicePermissions::legacy(),
                created_at: 300,
                last_used_at: None,
            },
        ];
        fs::write(
            temp.path().join(LEGACY_DEVICE_FILE_NAME),
            serde_json::to_string(&legacy).unwrap(),
        )
        .unwrap();

        let store = ShareDeviceStore::open(temp.path());
        assert_eq!(store.list().len(), 2);
        assert_eq!(store.list()[0].name, "旧手机");
        assert!(store.validate_token(&legacy[0].token));
        assert!(!temp.path().join(LEGACY_DEVICE_FILE_NAME).exists());
        let reopened = ShareDeviceStore::open(temp.path());
        assert_eq!(reopened.list().len(), 2);
        assert!(reopened.validate_token(&legacy[1].token));
        assert!(!temp.path().join(LEGACY_DEVICE_FILE_NAME).exists());
    }

    #[test]
    fn migrates_legacy_global_share_token_into_a_manageable_device() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = "legacy-share-token-0123456789abcdef0123456789abcdef";
        fs::write(temp.path().join(LEGACY_TOKEN_FILE), legacy).unwrap();

        let store = ShareDeviceStore::open(temp.path());
        let devices = store.list();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].token, legacy);
        assert!(store.validate_token(legacy));
        assert!(!temp.path().join(LEGACY_TOKEN_FILE).exists());
        assert!(!temp.path().join(LEGACY_DEVICE_FILE_NAME).exists());
        let reopened = ShareDeviceStore::open(temp.path());
        assert_eq!(reopened.list().len(), 1);
        assert_eq!(reopened.list()[0].token, legacy);
    }
}
