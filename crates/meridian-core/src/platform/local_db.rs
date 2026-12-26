//! Small synchronous SQLite helpers for shell state that must be available
//! before/independently of the async service pool (desktop root selection and
//! LAN share device authorization). All durable state lives in
//! `<data-dir>/meridian.sqlite`; legacy JSON files are migrated once and removed.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DESKTOP_ROOT_KEY: &str = "desktop_root_dir";
const LEGACY_DESKTOP_CONFIG_FILE: &str = "desktop-config.json";
const LOCAL_BUSY_TIMEOUT: Duration = Duration::from_secs(1);

pub(crate) fn open(data_dir: &Path) -> Result<Connection, String> {
    fs::create_dir_all(data_dir)
        .map_err(|error| format!("无法创建数据目录 {}：{error}", data_dir.display()))?;
    let path = data_dir.join("meridian.sqlite");
    let conn = Connection::open(&path)
        .map_err(|error| format!("无法打开数据库 {}：{error}", path.display()))?;
    conn.busy_timeout(LOCAL_BUSY_TIMEOUT)
        .map_err(|error| format!("无法配置数据库超时：{error}"))?;
    let _: String = conn
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .map_err(|error| format!("无法启用 SQLite WAL：{error}"))?;
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")
        .map_err(|error| format!("无法配置 SQLite：{error}"))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        )",
    )
    .map_err(|error| format!("无法初始化设置表：{error}"))?;
    Ok(conn)
}

/// Fresh installations and databases predating this preference default to
/// authenticated sharing. A host's explicit opt-out survives restarts.
pub fn desktop_share_enabled(data_dir: &Path) -> Result<bool, String> {
    let stored: Option<String> = open(data_dir)?
        .query_row(
            "SELECT value FROM settings WHERE key='desktop_share_enabled'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("无法读取局域网共享偏好：{e}"))?;
    match stored.as_deref() {
        None | Some("1") => Ok(true),
        Some("0") => Ok(false),
        _ => Err("无法识别共享偏好，请手动开启局域网共享".into()),
    }
}

pub fn save_desktop_share_enabled(data_dir: &Path, enabled: bool) -> Result<(), String> {
    open(data_dir)?
        .execute(
            "INSERT INTO settings(key,value,updated_at) VALUES('desktop_share_enabled',?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            params![if enabled { "1" } else { "0" }, crate::models::now_ms()],
        )
        .map_err(|e| format!("无法保存局域网共享偏好：{e}"))?;
    Ok(())
}

#[derive(Deserialize)]
struct LegacyDesktopConfig {
    #[serde(rename = "rootDir")]
    root_dir: String,
}

fn write_desktop_root(conn: &Connection, root: &Path) -> Result<(), String> {
    let value = super::settings::display_path(root);
    if value.trim().is_empty() {
        return Err("桌面端配置缺少共享目录路径".to_string());
    }
    conn.execute(
        "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![DESKTOP_ROOT_KEY, value, crate::models::now_ms()],
    )
    .map_err(|error| format!("无法保存桌面端配置到数据库：{error}"))?;
    Ok(())
}

/// Load the saved desktop share root from SQLite. A legacy
/// `desktop-config.json` is migrated into `settings.desktop_root_dir` once and
/// then removed from disk.
pub fn load_desktop_root(data_dir: &Path) -> Result<Option<PathBuf>, String> {
    let conn = open(data_dir)?;
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![DESKTOP_ROOT_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| format!("无法读取桌面端配置：{error}"))?;
    if let Some(value) = stored {
        let legacy_path = data_dir.join(LEGACY_DESKTOP_CONFIG_FILE);
        if legacy_path.is_file() {
            let _ = fs::remove_file(&legacy_path);
        }
        let trimmed = value.trim();
        return Ok((!trimmed.is_empty()).then(|| PathBuf::from(trimmed)));
    }
    let legacy_path = data_dir.join(LEGACY_DESKTOP_CONFIG_FILE);
    if !legacy_path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&legacy_path)
        .map_err(|error| format!("无法读取旧桌面端配置 {}：{error}", legacy_path.display()))?;
    let legacy: LegacyDesktopConfig =
        serde_json::from_str(&text).map_err(|error| format!("无法解析桌面端配置：{error}"))?;
    let root = legacy.root_dir.trim();
    if root.is_empty() {
        return Err("桌面端配置缺少 rootDir".to_string());
    }
    write_desktop_root(&conn, Path::new(root))?;
    let _ = fs::remove_file(&legacy_path);
    Ok(Some(PathBuf::from(root)))
}

/// Persist the desktop share root in SQLite `settings.desktop_root_dir`.
pub fn save_desktop_root(data_dir: &Path, root: &Path) -> Result<(), String> {
    let conn = open(data_dir)?;
    write_desktop_root(&conn, root)?;
    let legacy_path = data_dir.join(LEGACY_DESKTOP_CONFIG_FILE);
    if legacy_path.exists() {
        let _ = fs::remove_file(&legacy_path);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_root_roundtrip_uses_sqlite_not_json() {
        let temp = tempfile::tempdir().unwrap();
        let first = temp.path().join("share-a");
        let second = temp.path().join("share-b");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        assert_eq!(load_desktop_root(temp.path()).unwrap(), None);
        save_desktop_root(temp.path(), &first).unwrap();
        assert_eq!(
            load_desktop_root(temp.path()).unwrap().unwrap(),
            PathBuf::from(super::super::settings::display_path(&first))
        );
        save_desktop_root(temp.path(), &second).unwrap();
        assert_eq!(
            load_desktop_root(temp.path()).unwrap().unwrap(),
            PathBuf::from(super::super::settings::display_path(&second))
        );
        assert!(!temp.path().join(LEGACY_DESKTOP_CONFIG_FILE).exists());
        assert!(temp.path().join("meridian.sqlite").is_file());
    }

    #[test]
    fn legacy_desktop_config_json_is_migrated_and_removed() {
        let temp = tempfile::tempdir().unwrap();
        let legacy_root = temp.path().join("legacy-share");
        fs::create_dir_all(&legacy_root).unwrap();
        let payload = serde_json::json!({ "rootDir": legacy_root.to_string_lossy() });
        fs::write(
            temp.path().join(LEGACY_DESKTOP_CONFIG_FILE),
            payload.to_string(),
        )
        .unwrap();
        let loaded = load_desktop_root(temp.path()).unwrap().unwrap();
        assert_eq!(
            loaded,
            PathBuf::from(super::super::settings::display_path(&legacy_root))
        );
        assert!(!temp.path().join(LEGACY_DESKTOP_CONFIG_FILE).exists());
        assert_eq!(load_desktop_root(temp.path()).unwrap().unwrap(), loaded);
    }

    #[test]
    fn invalid_legacy_desktop_config_returns_error() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join(LEGACY_DESKTOP_CONFIG_FILE),
            r#"{ "rootDir": "   " }"#,
        )
        .unwrap();
        assert!(load_desktop_root(temp.path()).is_err());
    }
}
