//! Local administration is only available in the bundled desktop webview.
use super::DesktopState;
use meridian_core::platform::share::{groups::lan_origin, DeviceAccess, DevicePermissions};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{State, WebviewWindow};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(super) enum Command {
    List,
    DirectoryList,
    SaveDirectory {
        id: Option<String>,
        name: String,
        paths: Vec<String>,
    },
    DeleteDirectory {
        id: String,
    },
    DeviceAccess {
        id: String,
        access: DeviceAccess,
    },
    Save {
        id: Option<String>,
        name: String,
        host: String,
        members: Vec<String>,
    },
    Remove {
        id: String,
    },
    Invite {
        id: String,
        origin: String,
    },
    Join {
        invite: String,
        name: String,
        origin: String,
    },
    Detach {
        id: String,
    },
    Leave {
        id: String,
    },
    Limits {
        id: String,
        limits: DevicePermissions,
    },
}

pub(super) fn require_main(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证主窗口")?;
    require_main_origin(window.label(), &url)
}

pub(super) fn require_main_origin(label: &str, url: &tauri::Url) -> Result<(), String> {
    let origin = (url.scheme(), url.host_str(), url.port());
    if label != "main"
        || !(matches!(
            origin,
            ("https" | "http", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
        ) || (cfg!(debug_assertions)
            && matches!(
                origin,
                ("http", Some("localhost" | "127.0.0.1"), Some(1420))
            )))
    {
        return Err("仅限本机桌面端操作".into());
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn share_groups(
    window: WebviewWindow,
    state: State<'_, DesktopState>,
    command: Command,
) -> Result<Value, String> {
    require_main(&window)?;
    let store = state.share_devices.clone();
    let check = |origin: &str| -> Result<(), String> {
        let share = state.network_share_state();
        if !share.enabled
            || !share
                .urls
                .iter()
                .any(|url| url.trim_end_matches('/') == origin.trim_end_matches('/'))
        {
            return Err("请开启局域网共享并选择本机有效地址".into());
        }
        lan_origin(origin)?;
        Ok(())
    };
    match command {
        Command::DirectoryList => return Ok(json!(store.directory_groups()?)),
        Command::SaveDirectory { id, name, paths } => {
            tokio::task::spawn_blocking(move || store.save_directory_group(id, &name, paths))
                .await
                .map_err(|_| "目录检查失败")??;
        }
        Command::DeleteDirectory { id } => store.delete_directory_group(&id)?,
        Command::DeviceAccess { id, access } => {
            store.set_device_access(&id, access)?;
        }
        Command::List => return Ok(json!(store.group_panel(None)?)),
        Command::Save {
            id,
            name,
            host,
            members,
        } => return Ok(json!(store.save_group(id, &name, &host, members)?)),
        Command::Remove { id } => store.remove_group(&id)?,
        Command::Invite { id, origin } => {
            check(&origin)?;
            return Ok(json!(store.invite_server(&id, &origin)?));
        }
        Command::Join {
            invite,
            name,
            origin,
        } => {
            check(&origin)?;
            if state.network_share_state().urls.iter().any(|addr| {
                invite
                    .trim()
                    .starts_with(&format!("{}/#", addr.trim_end_matches('/')))
            }) {
                return Err("请在另一台服务器上使用本机生成的邀请码".into());
            }
            meridian_server::groups::join(&store, &invite, &name, &origin).await?;
        }
        Command::Detach { id } => store.detach_server(&id, None)?,
        Command::Leave { id } => {
            return Ok(json!(meridian_server::groups::leave(&store, &id).await?))
        }
        Command::Limits { id, limits } => store.configure_link(&id, Some(limits))?,
    }
    if let Some(service) = state
        .service
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        service.publish("device-access");
    }
    Ok(Value::Null)
}
