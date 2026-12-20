//! Per-device LAN sharing authorization.
//!
//! Every authorized device owns an independent, revocable token. The desktop
//! shell persists this list in `<data-dir>/share-devices.json` and the LAN
//! server accepts any currently active device token through this store.

use crate::models::{now_ms, Millis};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

const DEVICE_FILE_NAME: &str = "share-devices.json";
const LEGACY_TOKEN_FILE: &str = "desktop-share-token";
const LAST_USED_PERSIST_INTERVAL_MS: Millis = 30_000;
const MAX_NAME_CHARS: usize = 48;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShareDevice {
    pub id: String,
    pub name: String,
    pub token: String,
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
    trimmed.chars().take(MAX_NAME_CHARS).collect::<String>().trim().to_string()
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

#[derive(Debug)]
pub struct ShareDeviceStore {
    path: PathBuf,
    devices: RwLock<Vec<ShareDevice>>,
}

impl ShareDeviceStore {
    /// Load persisted devices. On first run, a pre-existing global share token
    /// from the previous release is migrated into a single named device so
    /// already-unlocked phones keep working and can be managed individually.
    pub fn open(data_dir: &Path) -> Arc<Self> {
        let path = data_dir.join(DEVICE_FILE_NAME);
        let existed = path.exists();
        let mut devices: Vec<ShareDevice> = Vec::new();
        if existed {
            match fs::read_to_string(&path) {
                Ok(text) => match serde_json::from_str::<Vec<ShareDevice>>(&text) {
                    Ok(list) => devices = list,
                    Err(error) => {
                        eprintln!(
                            "[meridian] warning: 无法解析授权设备文件 {}：{error}",
                            path.display()
                        );
                    }
                },
                Err(error) => {
                    eprintln!(
                        "[meridian] warning: 无法读取授权设备文件 {}：{error}",
                        path.display()
                    );
                }
            }
        }
        let store = Arc::new(Self {
            path,
            devices: RwLock::new(devices),
        });
        if !existed {
            if let Some(token) = legacy_token(data_dir) {
                let device = ShareDevice {
                    id: uuid::Uuid::new_v4().simple().to_string(),
                    name: "旧版共享设备（已迁移）".to_string(),
                    token,
                    created_at: now_ms(),
                    last_used_at: None,
                };
                {
                    let mut guard = store
                        .devices
                        .write()
                        .unwrap_or_else(|error| error.into_inner());
                    guard.push(device);
                }
                let snapshot = store.list();
                if store.write_snapshot(&snapshot).is_ok() {
                    let _ = fs::remove_file(data_dir.join(LEGACY_TOKEN_FILE));
                }
            }
        }
        store
    }

    pub fn list(&self) -> Vec<ShareDevice> {
        self.devices
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn create(&self, name: Option<&str>) -> Result<ShareDevice, String> {
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let previous = guard.clone();
        let display_name = clean_name(name.unwrap_or(""));
        let display_name = if display_name.is_empty() {
            default_name(&guard)
        } else {
            display_name
        };
        let device = ShareDevice {
            id: uuid::Uuid::new_v4().simple().to_string(),
            name: display_name,
            token: new_token(),
            created_at: now_ms(),
            last_used_at: None,
        };
        guard.push(device.clone());
        let next = guard.clone();
        drop(guard);
        if let Err(error) = self.write_snapshot(&next) {
            *self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner()) = previous;
            return Err(error);
        }
        Ok(device)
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
        let previous = guard.clone();
        let Some(device) = guard.iter_mut().find(|device| device.id == id) else {
            return Err("未找到该授权设备".to_string());
        };
        device.name = display_name;
        let updated = device.clone();
        let next = guard.clone();
        drop(guard);
        if let Err(error) = self.write_snapshot(&next) {
            *self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner()) = previous;
            return Err(error);
        }
        Ok(updated)
    }

    /// Replace a device token. The previous token stops working immediately.
    pub fn rotate_token(&self, id: &str) -> Result<ShareDevice, String> {
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let previous = guard.clone();
        let Some(device) = guard.iter_mut().find(|device| device.id == id) else {
            return Err("未找到该授权设备".to_string());
        };
        device.token = new_token();
        device.last_used_at = None;
        let updated = device.clone();
        let next = guard.clone();
        drop(guard);
        if let Err(error) = self.write_snapshot(&next) {
            *self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner()) = previous;
            return Err(error);
        }
        Ok(updated)
    }

    pub fn revoke(&self, id: &str) -> Result<(), String> {
        let mut guard = self
            .devices
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let previous = guard.clone();
        let before = guard.len();
        guard.retain(|device| device.id != id);
        if guard.len() == before {
            return Err("未找到该授权设备".to_string());
        }
        let next = guard.clone();
        drop(guard);
        if let Err(error) = self.write_snapshot(&next) {
            *self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner()) = previous;
            return Err(error);
        }
        Ok(())
    }

    /// Validate a candidate token against all active devices in constant time
    /// per entry, and asynchronously persist a throttled `lastUsedAt` update.
    pub fn validate_token(&self, candidate: &str) -> bool {
        self.validate_and_touch(candidate).is_some()
    }

    pub fn validate_and_touch(&self, candidate: &str) -> Option<String> {
        let candidate = candidate.trim();
        if candidate.is_empty() {
            return None;
        }
        let matched = {
            let guard = self
                .devices
                .read()
                .unwrap_or_else(|error| error.into_inner());
            let mut matched: Option<(String, Option<Millis>)> = None;
            for device in guard.iter() {
                if constant_time_eq(&device.token, candidate) {
                    matched = Some((device.id.clone(), device.last_used_at));
                }
            }
            matched
        };
        let (id, last_used) = matched?;
        let now = now_ms();
        if last_used
            .map(|previous| now.saturating_sub(previous) < LAST_USED_PERSIST_INTERVAL_MS)
            .unwrap_or(false)
        {
            return Some(id);
        }
        let snapshot = {
            let mut guard = self
                .devices
                .write()
                .unwrap_or_else(|error| error.into_inner());
            if let Some(device) = guard.iter_mut().find(|device| device.id == id) {
                device.last_used_at = Some(now);
            }
            guard.clone()
        };
        let _ = self.write_snapshot(&snapshot);
        Some(id)
    }

    fn write_snapshot(&self, devices: &[ShareDevice]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("无法创建授权设备目录：{error}"))?;
        }
        let body = serde_json::to_string_pretty(devices)
            .map_err(|error| format!("无法序列化授权设备：{error}"))?;
        let temp = self.path.with_file_name(format!(
            ".{DEVICE_FILE_NAME}.{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        fs::write(&temp, format!("{body}\n"))
            .map_err(|error| format!("无法写入授权设备临时文件：{error}"))?;
        #[cfg(windows)]
        let _ = fs::remove_file(&self.path);
        match fs::rename(&temp, &self.path) {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = fs::remove_file(&temp);
                Err(format!("无法保存授权设备：{error}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_one_token_per_device_and_persists_management_actions() {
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

        let reopened = ShareDeviceStore::open(temp.path());
        assert_eq!(reopened.list().len(), 1);
        assert_eq!(reopened.list()[0].token, rotated.token);
        assert!(reopened.list()[0].last_used_at.is_some());
        assert!(reopened.validate_token(&rotated.token));
        assert!(!reopened.validate_token(&laptop.token));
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
        assert!(temp.path().join(DEVICE_FILE_NAME).exists());
    }
}
