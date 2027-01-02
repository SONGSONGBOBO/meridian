use crate::{startup, RuntimeInfo};

#[cfg(feature = "books")]
#[path = "book_windows.rs"]
mod book_windows;
#[path = "groups.rs"]
mod groups;
#[cfg(feature = "mail")]
#[path = "mail.rs"]
mod mail;
#[cfg(feature = "mail")]
#[path = "mail_jobs.rs"]
mod mail_jobs;
#[cfg(any(windows, target_os = "macos"))]
#[path = "sync_vault.rs"]
mod sync_vault;
#[cfg(windows)]
#[path = "tasks.rs"]
mod tasks;
#[cfg(all(windows, feature = "videos"))]
#[path = "video_decoder.rs"]
mod video_decoder;

use meridian_core::platform::legacy;
use meridian_core::platform::local_db::{
    desktop_share_enabled, load_desktop_root, save_desktop_root, save_desktop_share_enabled,
};
use meridian_core::platform::share::{ShareDevice, ShareDeviceStore};
use meridian_core::{AppService, CoreConfig};
use meridian_server::{spawn_server, ServerHandle, ServerOptions};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Manager, State};

const SWITCH_DIALOG_TITLE: &str = "选择共享目录";
const DEFAULT_SHARE_PORT: u16 = 9001;
/// Returned as the command error when the user dismisses the folder picker
/// without choosing anything. The web UI treats this value as a no-op.
const SWITCH_CANCELLED: &str = "cancelled";

struct DesktopState {
    runtime: RwLock<RuntimeInfo>,
    server: Mutex<Option<ServerHandle>>,
    lan_server: Mutex<Option<ServerHandle>>,
    lan_error: Mutex<Option<String>>,
    service: Mutex<Option<AppService>>,
    current_root: Mutex<PathBuf>,
    data_dir: PathBuf,
    token: String,
    /// Per-device LAN authorization tokens; one independently revocable token
    /// per authorized device.
    share_devices: Arc<ShareDeviceStore>,
    discover_tools: bool,
    auto_import_legacy: bool,
    network_share_disabled: bool,
    /// Serializes runtime switches so only one dialog / service rebuild can run at a time.
    switch_lock: tokio::sync::Mutex<()>,
}

impl DesktopState {
    fn current_runtime(&self) -> RuntimeInfo {
        self.runtime
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn current_root(&self) -> PathBuf {
        self.current_root
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    /// Replace the active share root while keeping the old runtime serving until
    /// the replacement service, server and persisted config are all ready.
    async fn apply_shared_root_switch(
        &self,
        picked: Option<PathBuf>,
    ) -> Result<RuntimeInfo, String> {
        self.apply_shared_root_switch_with(picked, save_desktop_root)
            .await
    }

    async fn apply_shared_root_switch_with(
        &self,
        picked: Option<PathBuf>,
        persist_root: impl Fn(&Path, &Path) -> Result<(), String>,
    ) -> Result<RuntimeInfo, String> {
        let picked = picked.ok_or_else(|| SWITCH_CANCELLED.to_string())?;
        let new_root = match validate_switch_root(&picked, &self.current_root(), &self.data_dir)? {
            SwitchTarget::Unchanged => return Ok(self.current_runtime()),
            SwitchTarget::New(root) => root,
        };

        let config = config_for_root(
            &new_root,
            &self.data_dir,
            self.discover_tools,
            self.auto_import_legacy,
        );
        let new_service = AppService::new(config)
            .await
            .map_err(|error| format!("无法使用所选共享目录：{error}"))?;
        new_service.group_sync().attach(&self.share_devices);
        let new_server = match spawn_server(
            new_service.clone(),
            ServerOptions::embedded(self.token.clone()),
        )
        .await
        {
            Ok(server) => server,
            Err(error) => {
                new_service.shutdown().await;
                return Err(format!("无法启动内嵌服务：{error}"));
            }
        };

        // Persist before swapping so a write failure leaves the current runtime untouched.
        let previous = self
            .service
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| "原工作区服务已停止".to_string())?;
        if let Err(error) = previous
            .handoff_idle(&new_service, || persist_root(&self.data_dir, &new_root))
            .await
        {
            new_server.shutdown().await;
            new_service.shutdown().await;
            return Err(error);
        }

        let runtime = RuntimeInfo {
            api_base: new_server.base_url.clone(),
            token: Some(self.token.clone()),
            desktop: true,
            mail_enabled: cfg!(feature = "mail"),
            version: env!("CARGO_PKG_VERSION").to_string(),
            platform: std::env::consts::OS.to_string(),
        };

        let lan_port_before = self
            .lan_server
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .map(|handle| handle.meta.port);
        let old_server = self
            .server
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(new_server);
        let old_service = self
            .service
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(new_service);
        *self
            .current_root
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = new_root;
        *self
            .runtime
            .write()
            .unwrap_or_else(|error| error.into_inner()) = runtime.clone();

        // Rebind the LAN-facing server (if sharing was open) onto the new
        // service and the same port so LAN clients follow the root switch.
        if let Some(port) = lan_port_before {
            let old_lan = self
                .lan_server
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take();
            if let Some(old_lan) = old_lan {
                old_lan.abort().await;
            }
            let lan_service = self
                .service
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .cloned();
            if let Some(lan_service) = lan_service {
                match spawn_lan_server(lan_service, &self.share_devices, port).await {
                    Ok(handle) => {
                        *self
                            .lan_server
                            .lock()
                            .unwrap_or_else(|error| error.into_inner()) = Some(handle);
                    }
                    Err(error) => {
                        eprintln!("[meridian-desktop] warning: network-share-restart-failed");
                        self.set_lan_error(Some(error));
                    }
                }
            }
        }

        // The new server is already live. Stop the old service's workers first, then
        // shut the old listener down in the background: its graceful shutdown waits for
        // long-lived SSE connections, which close when the frontend reloads.
        if let Some(old_service) = old_service {
            old_service.shutdown().await;
        }
        if let Some(old_server) = old_server {
            tokio::spawn(async move {
                old_server.shutdown().await;
            });
        }

        Ok(runtime)
    }

    fn set_lan_error(&self, error: Option<String>) {
        *self.lan_error.lock().unwrap_or_else(|err| err.into_inner()) = error;
    }

    async fn restore_network_share(&self, port: u16, fallback_root: bool) {
        if self.network_share_disabled {
            return;
        }
        let result = match desktop_share_enabled(&self.data_dir) {
            Ok(false) => return,
            Ok(true) if fallback_root => {
                Err("原共享目录不可用，请确认当前目录后手动开启共享".into())
            }
            Ok(true) => self.enable_network_share_on(port).await.map(|_| ()),
            Err(error) => Err(error),
        };
        if let Err(error) = result {
            eprintln!("[meridian-desktop] network-share-start-failed");
            self.set_lan_error(Some(error));
        }
    }

    fn lan_access(&self) -> Result<meridian_server::LanAccess, String> {
        self.lan_server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .and_then(|s| s.lan.clone())
            .ok_or_else(|| "请先在设置中开启局域网共享".to_owned())
    }

    fn network_share_state(&self) -> NetworkShareState {
        let guard = self
            .lan_server
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match guard.as_ref() {
            Some(handle) => NetworkShareState {
                enabled: true,
                error: None,
                port: handle.meta.port,
                urls: meridian_server::lan_urls(handle.meta.port),
                local_url: Some(handle.base_url.clone()),
            },
            None => NetworkShareState {
                enabled: false,
                error: self
                    .lan_error
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .clone(),
                port: DEFAULT_SHARE_PORT,
                urls: Vec::new(),
                local_url: None,
            },
        }
    }

    async fn enable_network_share_on(&self, port: u16) -> Result<NetworkShareState, String> {
        if self.network_share_disabled {
            return Err("当前运行已禁用网络共享".to_string());
        }
        {
            let guard = self
                .lan_server
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if guard.is_some() {
                drop(guard);
                return Ok(self.network_share_state());
            }
        }
        let service = self
            .service
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .cloned()
            .ok_or_else(|| "内嵌服务尚未就绪，无法开启网络共享".to_string())?;
        let handle = spawn_lan_server(service, &self.share_devices, port)
            .await
            .inspect_err(|e| self.set_lan_error(Some(e.clone())))?;
        self.set_lan_error(None);
        *self
            .lan_server
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(handle);
        Ok(self.network_share_state())
    }

    async fn set_network_share(
        &self,
        enabled: bool,
        port: u16,
    ) -> Result<NetworkShareState, String> {
        if enabled {
            let state = self.enable_network_share_on(port).await?;
            if let Err(e) = save_desktop_share_enabled(&self.data_dir, true) {
                self.disable_network_share().await?;
                return Err(e);
            }
            Ok(state)
        } else {
            let state = self.disable_network_share().await?;
            save_desktop_share_enabled(&self.data_dir, false)?;
            Ok(state)
        }
    }

    async fn disable_network_share(&self) -> Result<NetworkShareState, String> {
        self.set_lan_error(None);
        let handle = self
            .lan_server
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(handle) = handle {
            handle.abort().await;
        }
        Ok(self.network_share_state())
    }
}

async fn spawn_lan_server(
    service: AppService,
    share_devices: &Arc<ShareDeviceStore>,
    port: u16,
) -> Result<ServerHandle, String> {
    let mut last_error = String::new();
    for attempt in 0..6u32 {
        let mut options = ServerOptions::embedded("");
        options.token = None;
        options.access_mode = Some(meridian_core::models::AccessScope::Remote);
        options.share_devices = Some(share_devices.clone());
        options.host = "0.0.0.0".to_string();
        options.port = port;
        match spawn_server(service.clone(), options).await {
            Ok(handle) => return Ok(handle),
            Err(error) => {
                last_error = error.to_string();
                if attempt < 5 {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }
    Err(format!("无法开启网络共享（端口 {port}）：{last_error}"))
}

fn config_for_root(
    root_dir: &Path,
    data_dir: &Path,
    discover_tools: bool,
    auto_import_legacy: bool,
) -> CoreConfig {
    let mut config = CoreConfig::new(root_dir, data_dir);
    config.discover_tools = discover_tools;
    config.capture_by_default = !cfg!(target_os = "macos");
    config.auto_import_legacy = auto_import_legacy;
    config
}

#[cfg(feature = "downloads")]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedDownloadDir {
    /// `relative`: chosen folder is inside the current shared root.
    /// `root`: chosen folder became the new shared root (downloads save at root).
    mode: String,
    relative: Option<String>,
    root: Option<String>,
    changed_root: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkShareState {
    error: Option<String>,
    enabled: bool,
    port: u16,
    urls: Vec<String>,
    local_url: Option<String>,
}

#[cfg(any(test, feature = "downloads"))]
fn relative_path_within(root: &Path, target: &Path) -> Option<String> {
    target.strip_prefix(root).ok().map(|path| {
        path.components()
            .filter_map(|component| component.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/")
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootSource {
    Env,
    Saved,
    Default,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StartupRoot {
    path: PathBuf,
    source: RootSource,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SwitchTarget {
    /// The picked folder resolves to the currently active share root.
    Unchanged,
    /// A different, validated canonical share root.
    New(PathBuf),
}

#[tauri::command]
fn get_runtime(state: State<'_, DesktopState>) -> RuntimeInfo {
    state.current_runtime()
}

#[tauri::command]
async fn choose_shared_root(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<RuntimeInfo, String> {
    let _switch_guard = state.switch_lock.lock().await;
    let picked = pick_folder(&app).await?;
    let runtime = state.apply_shared_root_switch(picked).await?;
    #[cfg(feature = "books")]
    book_windows::close_all(&app);
    Ok(runtime)
}

#[cfg(feature = "downloads")]
/// Desktop download-directory picker: browse any local folder. A folder inside
/// the current shared root becomes a relative save path; a folder outside it
/// is switched to become the new shared root and used as the save directory.
#[tauri::command]
async fn pick_download_directory(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<PickedDownloadDir, String> {
    let _switch_guard = state.switch_lock.lock().await;
    let picked = pick_folder(&app).await?;
    let picked = picked.ok_or_else(|| SWITCH_CANCELLED.to_string())?;
    let canonical = fs::canonicalize(&picked)
        .map_err(|error| format!("无法访问所选目录 {}：{error}", picked.display()))?;
    if !canonical.is_dir() {
        return Err(format!("所选路径不是文件夹：{}", canonical.display()));
    }
    let current = fs::canonicalize(state.current_root()).unwrap_or_else(|_| state.current_root());
    if let Some(relative) = relative_path_within(&current, &canonical) {
        return Ok(PickedDownloadDir {
            mode: "relative".to_string(),
            relative: Some(relative),
            root: None,
            changed_root: false,
        });
    }
    let root_text = plain_path_text(&canonical);
    state.apply_shared_root_switch(Some(canonical)).await?;
    #[cfg(feature = "books")]
    book_windows::close_all(&app);
    Ok(PickedDownloadDir {
        mode: "root".to_string(),
        relative: Some(String::new()),
        root: Some(root_text),
        changed_root: true,
    })
}

/// Pick a folder to add to the remote/LAN shared path list without switching
/// the primary shared root.
#[tauri::command]
async fn pick_remote_root_folder(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<String, String> {
    let _switch_guard = state.switch_lock.lock().await;
    let picked = pick_folder(&app).await?;
    let picked = picked.ok_or_else(|| SWITCH_CANCELLED.to_string())?;
    let canonical = fs::canonicalize(&picked)
        .map_err(|error| format!("无法访问所选目录 {}：{error}", picked.display()))?;
    if !canonical.is_dir() {
        return Err(format!("所选路径不是文件夹：{}", canonical.display()));
    }
    Ok(plain_path_text(&canonical))
}

#[cfg(feature = "downloads")]
/// Create and open the managed yt-dlp plugin directory in the OS file manager.
#[tauri::command]
async fn open_plugin_dir(state: State<'_, DesktopState>) -> Result<String, String> {
    let dir = state.data_dir.join("yt-dlp-plugins");
    fs::create_dir_all(&dir)
        .map_err(|error| format!("无法创建规则目录 {}：{error}", dir.display()))?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|error| format!("无法打开规则目录：{error}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|error| format!("无法打开规则目录：{error}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|error| format!("无法打开规则目录：{error}"))?;
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
fn get_network_share_state(state: State<'_, DesktopState>) -> NetworkShareState {
    state.network_share_state()
}

#[tauri::command]
fn pairing_code(state: State<'_, DesktopState>, id: String) -> Result<String, String> {
    state.lan_access()?.pairing_code(&id)
}

#[tauri::command]
fn list_pair_requests(state: State<'_, DesktopState>) -> Result<impl Serialize, String> {
    Ok(state.lan_access()?.pending_pair_requests())
}

#[tauri::command]
async fn approve_pair_request(
    window: tauri::WebviewWindow,
    state: State<'_, DesktopState>,
    id: String,
    permissions: Option<meridian_core::platform::share::DevicePermissions>,
    group_id: Option<String>,
    access: Option<meridian_core::platform::share::DeviceAccess>,
) -> Result<ShareDevice, String> {
    groups::require_main(&window)?;
    let _guard = state.switch_lock.lock().await;
    state.lan_access()?.approve_pair_with_policy(
        &id,
        permissions.unwrap_or_default(),
        group_id.as_deref(),
        access.unwrap_or_default(),
    )
}

#[tauri::command]
fn reject_pair_request(state: State<'_, DesktopState>, id: String) -> Result<(), String> {
    state.lan_access()?.reject_pair_request(&id)
}

#[tauri::command]
async fn share_file(
    state: State<'_, DesktopState>,
    workspace: String,
    path: String,
) -> Result<String, String> {
    let _guard = state.switch_lock.lock().await;
    state.lan_access()?.share(&workspace, &path).await
}

#[tauri::command]
fn revoke_file_link(state: State<'_, DesktopState>, code: String) -> Result<(), String> {
    state.lan_access()?.revoke(&code);
    Ok(())
}

#[tauri::command]
fn list_share_devices(state: State<'_, DesktopState>) -> Vec<ShareDevice> {
    state.share_devices.list()
}

#[tauri::command]
fn create_share_device(
    state: State<'_, DesktopState>,
    name: Option<String>,
) -> Result<ShareDevice, String> {
    state.share_devices.create(name.as_deref())
}

#[tauri::command]
fn set_share_permissions(
    state: State<'_, DesktopState>,
    id: String,
    permissions: meridian_core::platform::share::DevicePermissions,
) -> Result<ShareDevice, String> {
    let device = state.share_devices.set_permissions(&id, permissions)?;
    if let Some(service) = state
        .service
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        service.publish("settings");
    }
    Ok(device)
}

#[tauri::command]
fn rename_share_device(
    state: State<'_, DesktopState>,
    id: String,
    name: String,
) -> Result<ShareDevice, String> {
    state.share_devices.rename(&id, &name)
}

#[tauri::command]
fn rotate_share_device_token(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<ShareDevice, String> {
    let device = state.share_devices.rotate_token(&id)?;
    if let Some(service) = state
        .service
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        service.publish("settings");
    }
    Ok(device)
}

#[tauri::command]
fn revoke_share_device(state: State<'_, DesktopState>, id: String) -> Result<(), String> {
    state.share_devices.revoke(&id)?;
    if let Some(service) = state
        .service
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        service.publish("settings");
    }
    Ok(())
}

#[cfg(any(feature = "downloads", feature = "clipboard"))]
/// Native clipboard fallback for the "粘贴并解析" button when the WebView's
/// `navigator.clipboard` permission is unavailable.
#[tauri::command]
fn read_clipboard_text() -> Result<String, String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|error| format!("无法访问系统剪贴板：{error}"))?;
    let text = clipboard
        .get_text()
        .map_err(|error| format!("剪贴板中没有可读取的文本：{error}"))?;
    if text.trim().is_empty() {
        return Err("剪贴板为空".to_string());
    }
    Ok(text)
}

/// Write plain text to the system clipboard (used by clipboard history quick
/// copy actions when the WebView Clipboard API is unavailable).
#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|error| format!("无法访问系统剪贴板：{error}"))?;
    clipboard
        .set_text(text)
        .map_err(|error| format!("无法写入系统剪贴板：{error}"))
}

#[tauri::command]
async fn enable_network_share(state: State<'_, DesktopState>) -> Result<NetworkShareState, String> {
    let _switch_guard = state.switch_lock.lock().await;
    state.set_network_share(true, DEFAULT_SHARE_PORT).await
}

#[tauri::command]
async fn disable_network_share(
    state: State<'_, DesktopState>,
) -> Result<NetworkShareState, String> {
    let _switch_guard = state.switch_lock.lock().await;
    state.set_network_share(false, DEFAULT_SHARE_PORT).await
}

#[cfg(not(debug_assertions))]
fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

/// Strip the Windows verbatim prefix (`\\?\`) for readable paths / logs.
fn plain_path_text(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text.to_string()
    }
}

fn validate_existing_share_root(path: &Path) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("无法访问已保存的共享目录 {}：{error}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!(
            "已保存的共享目录不是文件夹：{}",
            canonical.display()
        ));
    }
    fs::read_dir(&canonical)
        .map_err(|error| format!("已保存的共享目录不可读 {}：{error}", canonical.display()))?;
    Ok(canonical)
}

fn validate_saved_root(path: &Path, data_dir: &Path) -> Result<PathBuf, String> {
    let root = validate_existing_share_root(path)?;
    let data_dir = fs::canonicalize(data_dir)
        .map_err(|error| format!("无法访问数据目录 {}：{error}", data_dir.display()))?;
    if data_dir.starts_with(&root) {
        return Err(format!(
            "已保存的共享目录 {} 包含数据目录，无法作为共享根目录",
            root.display()
        ));
    }
    Ok(root)
}

fn resolve_startup_root(
    env_root: Option<PathBuf>,
    saved_config: Result<Option<PathBuf>, String>,
    default_root: PathBuf,
    validate_saved: impl Fn(&Path) -> Result<PathBuf, String>,
) -> StartupRoot {
    if let Some(path) = env_root {
        return StartupRoot {
            path,
            source: RootSource::Env,
            warnings: Vec::new(),
        };
    }

    let mut warnings = Vec::new();
    match saved_config {
        Ok(Some(saved)) => match validate_saved(&saved) {
            Ok(canonical) => {
                return StartupRoot {
                    path: canonical,
                    source: RootSource::Saved,
                    warnings,
                }
            }
            Err(error) => warnings.push(format!(
                "{error}；已回退到默认共享目录 {}",
                default_root.display()
            )),
        },
        Ok(None) => {}
        Err(error) => warnings.push(format!(
            "{error}；已回退到默认共享目录 {}",
            default_root.display()
        )),
    }

    StartupRoot {
        path: default_root,
        source: RootSource::Default,
        warnings,
    }
}

fn validate_switch_root(
    selected: &Path,
    current_root: &Path,
    data_dir: &Path,
) -> Result<SwitchTarget, String> {
    let canonical = fs::canonicalize(selected)
        .map_err(|error| format!("无法访问所选目录 {}：{error}", selected.display()))?;
    if !canonical.is_dir() {
        return Err(format!("所选路径不是文件夹：{}", canonical.display()));
    }
    fs::read_dir(&canonical)
        .map_err(|error| format!("所选目录不可读 {}：{error}", canonical.display()))?;

    let current = fs::canonicalize(current_root).unwrap_or_else(|_| current_root.to_path_buf());
    if canonical == current {
        return Ok(SwitchTarget::Unchanged);
    }

    let data_dir_canonical = fs::canonicalize(data_dir)
        .map_err(|error| format!("无法访问数据目录 {}：{error}", data_dir.display()))?;
    if data_dir_canonical.starts_with(&canonical) {
        return Err(
            "数据目录不能位于共享目录内，否则 SQLite 元数据会出现在文件浏览器中；请选择数据目录之外的文件夹"
                .to_string(),
        );
    }
    Ok(SwitchTarget::New(canonical))
}

fn pick_folder_blocking() -> Option<PathBuf> {
    rfd::FileDialog::new()
        .set_title(SWITCH_DIALOG_TITLE)
        .pick_folder()
}

/// macOS file panels must be opened on the main thread. `run_on_main_thread`
/// dispatches the blocking dialog there while the command awaits the result.
#[cfg(target_os = "macos")]
async fn pick_folder(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(pick_folder_blocking());
    })
    .map_err(|error| format!("无法打开目录选择器：{error}"))?;
    receiver
        .await
        .map_err(|_| "目录选择器已关闭，请重试".to_string())
}

/// Windows/Linux native dialogs can run on a worker thread so the webview and
/// async runtime stay responsive while the modal dialog is open.
#[cfg(not(target_os = "macos"))]
async fn pick_folder(_app: &AppHandle) -> Result<Option<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(pick_folder_blocking)
        .await
        .map_err(|error| format!("目录选择器任务失败：{error}"))
}

fn workbench_commands(
    dispatch: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        #[cfg(feature = "books")]
        if invoke
            .message
            .webview()
            .label()
            .starts_with(book_windows::PREFIX)
        {
            invoke.resolver.reject("此网页不能调用本机命令");
            return true;
        }
        dispatch(invoke)
    }
}

pub(super) fn run() {
    #[cfg(windows)]
    startup::guard_windows_startup();

    let builder = tauri::Builder::default();
    #[cfg(feature = "books")]
    let builder = builder
        .manage(book_windows::epub::Exports::default())
        .on_page_load(|view, page| {
            if view.label() == "main" && page.event() == tauri::webview::PageLoadEvent::Started {
                use tauri::Manager;
                book_windows::panel::close_panels(view.app_handle());
                view.state::<book_windows::epub::Exports>().clear();
            }
        });
    let builder = builder
        .setup(|app| {
            let document_default = app
                .path()
                .document_dir()
                .map(|dir| dir.join("Meridian Space"))
                .unwrap_or_else(|_| PathBuf::from("Meridian Space"));
            #[cfg(debug_assertions)]
            let data_dir = super::development_dir().join("data");
            #[cfg(not(debug_assertions))]
            let data_dir = env_path("MERIDIAN_DATA_DIR").unwrap_or_else(|| {
                app.path()
                    .app_data_dir()
                    .unwrap_or_else(|_| PathBuf::from("meridian-data"))
            });
            fs::create_dir_all(&data_dir).map_err(|error| startup::stage_error("data", error))?;
            #[cfg(debug_assertions)]
            let env_root = Some(super::development_dir().join("share"));
            #[cfg(not(debug_assertions))]
            let env_root = env_path("MERIDIAN_ROOT");
            let saved_root = load_desktop_root(&data_dir);
            let mut default_root = document_default.clone();
            let mut legacy_root_detected = false;
            let disable_legacy_import = startup::env_flag("MERIDIAN_DISABLE_LEGACY_IMPORT");
            let auto_import_legacy = !cfg!(debug_assertions) && !disable_legacy_import;
            if cfg!(any(feature = "library", feature = "downloads"))
                && env_root.is_none()
                && matches!(&saved_root, Ok(None))
                && auto_import_legacy
            {
                let probe_config =
                    config_for_root(&document_default, &data_dir, true, auto_import_legacy);
                if let Some(legacy_path) = legacy::find_legacy_db(&probe_config) {
                    if let Some(detected) = tauri::async_runtime::block_on(
                        legacy::detect_legacy_share_root(&legacy_path),
                    ) {
                        if detected.is_dir() {
                            default_root = detected;
                            legacy_root_detected = true;
                        }
                    }
                }
            }
            let startup = resolve_startup_root(env_root, saved_root, default_root, |saved| {
                validate_saved_root(saved, &data_dir)
            });
            for _ in &startup.warnings {
                eprintln!("[meridian-desktop] warning: startup-root-fallback");
            }
            let root_dir = startup.path;
            if matches!(startup.source, RootSource::Env | RootSource::Default) {
                fs::create_dir_all(&root_dir)
                    .map_err(|error| startup::stage_error("share", error))?;
            }

            // Friendly first-run note: only for the untouched default share directory.
            if startup.source == RootSource::Default
                && !legacy_root_detected
                && fs::read_dir(&root_dir)
                    .map(|mut entries| entries.next().is_none())
                    .unwrap_or(false)
            {
                #[cfg(feature = "downloads")]
                let _ = fs::create_dir_all(root_dir.join("Downloads"));
                let welcome =
                    "欢迎使用 Meridian！\n\n把文件放进这个文件夹，它们会出现在「文件」页。\n";
                #[cfg(feature = "downloads")]
                let welcome =
                    format!("{welcome}在「下载中心」粘贴视频链接，可以排队解析与下载媒体。\n");
                let _ = fs::write(root_dir.join("欢迎使用 Meridian.txt"), welcome);
            }

            let config = config_for_root(&root_dir, &data_dir, true, auto_import_legacy);
            let service = tauri::async_runtime::block_on(async {
                let service = AppService::new(config)
                    .await
                    .map_err(|error| startup::stage_error("service", error))?;
                service
                    .start_background()
                    .await
                    .map_err(|error| startup::stage_error("service", error))?;
                Ok::<AppService, String>(service)
            })?;
            let effective_root = service.root().to_path_buf();

            let token = std::env::var("MERIDIAN_TOKEN")
                .ok()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| {
                    format!(
                        "{}{}",
                        uuid::Uuid::new_v4().simple(),
                        uuid::Uuid::new_v4().simple()
                    )
                });
            #[cfg(any(windows, target_os = "macos"))]
            let share_devices =
                ShareDeviceStore::open_with_secrets(&data_dir, Arc::new(sync_vault::Native));
            #[cfg(not(any(windows, target_os = "macos")))]
            let share_devices = ShareDeviceStore::open(&data_dir);
            service.group_sync().attach(&share_devices);
            let server = tauri::async_runtime::block_on(spawn_server(
                service.clone(),
                ServerOptions::embedded(token.clone()),
            ))
            .map_err(|error| startup::stage_error("service", error))?;
            let runtime = RuntimeInfo {
                api_base: server.base_url.clone(),
                token: Some(token.clone()),
                desktop: true,
                mail_enabled: cfg!(feature = "mail"),
                version: env!("CARGO_PKG_VERSION").to_string(),
                platform: std::env::consts::OS.to_string(),
            };
            if legacy_root_detected
                && startup.source == RootSource::Default
                && save_desktop_root(&data_dir, service.root()).is_err()
            {
                eprintln!("[meridian-desktop] warning: save-desktop-root-failed");
            }
            #[cfg(feature = "mail")]
            app.manage(meridian_mail::Mail::new(data_dir.clone()));
            #[cfg(feature = "mail")]
            app.manage(mail::Privacy::default());
            #[cfg(feature = "mail")]
            {
                app.manage(mail_jobs::Workers::default());
                if data_dir.join("mail-v1/mail.sqlite").is_file() {
                    let handle = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        if let Ok(accounts) = handle.state::<meridian_mail::Mail>().accounts().await
                        {
                            for a in accounts {
                                mail_jobs::restore(&handle, a.id).await;
                            }
                        }
                    });
                }
            }
            let state = DesktopState {
                runtime: RwLock::new(runtime),
                server: Mutex::new(Some(server)),
                lan_server: Mutex::new(None),
                lan_error: Mutex::new(None),
                service: Mutex::new(Some(service)),
                current_root: Mutex::new(effective_root),
                data_dir,
                token,
                share_devices,
                discover_tools: true,
                auto_import_legacy,
                network_share_disabled: cfg!(debug_assertions)
                    || startup::env_flag("MERIDIAN_DISABLE_NETWORK_SHARE"),
                switch_lock: tokio::sync::Mutex::new(()),
            };
            // A portable preview may start offline while still allowing an
            // explicit pairing session in Settings. The stronger disable flag
            // above continues to prohibit manual startup in test harnesses.
            if !startup::env_flag("MERIDIAN_SKIP_SHARE_RESTORE") {
                tauri::async_runtime::block_on(
                    state.restore_network_share(DEFAULT_SHARE_PORT, !startup.warnings.is_empty()),
                );
            }
            app.manage(state);
            #[cfg(all(windows, feature = "videos"))]
            video_decoder::install(app);
            #[cfg(windows)]
            app.manage(tasks::MonitorState::default());

            // Local clipboard history watcher. Captured entries are local-only
            // by default; sharing with remote devices is an explicit action.
            #[cfg(feature = "clipboard")]
            if !cfg!(debug_assertions) && !startup::env_flag("MERIDIAN_DISABLE_CLIPBOARD") {
                let watcher_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use std::hash::{Hash, Hasher};
                    let mut last_hash: Option<u64> = None;
                    #[cfg(target_os = "macos")]
                    let mut last_change = None;
                    loop {
                        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                        let service = {
                            let state = watcher_app.state::<DesktopState>();
                            let guard = state
                                .service
                                .lock()
                                .unwrap_or_else(|error| error.into_inner());
                            guard.clone()
                        };
                        let Some(service) = service else {
                            continue;
                        };
                        if !service.clipboard_auto_capture_enabled().await {
                            continue;
                        }
                        #[cfg(target_os = "macos")]
                        {
                            let current =
                                objc2_app_kit::NSPasteboard::generalPasteboard().changeCount();
                            if last_change == Some(current) {
                                continue;
                            }
                            last_change = Some(current);
                        }
                        let text =
                            tauri::async_runtime::spawn_blocking(|| read_clipboard_text().ok())
                                .await
                                .ok()
                                .flatten();
                        let Some(text) = text else {
                            continue;
                        };
                        let mut hasher = std::collections::hash_map::DefaultHasher::new();
                        text.hash(&mut hasher);
                        let hash = hasher.finish();
                        if last_hash == Some(hash) {
                            continue;
                        }
                        last_hash = Some(hash);
                        #[cfg(feature = "mail")]
                        if watcher_app.state::<mail::Privacy>().suppress(&text) {
                            continue;
                        }
                        let _ = service.capture_clipboard_local(&text).await;
                    }
                });
            }

            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Regular);
            }
            Ok(())
        })
        .invoke_handler(workbench_commands(tauri::generate_handler![
            get_runtime,
            #[cfg(all(windows, feature = "videos"))]
            video_decoder::video_decoder,
            #[cfg(feature = "books")]
            book_windows::book_website,
            #[cfg(feature = "books")]
            book_windows::panel::book_reader_panel,
            #[cfg(feature = "books")]
            book_windows::epub::begin_book_epub,
            #[cfg(feature = "books")]
            book_windows::epub::write_book_epub,
            #[cfg(feature = "books")]
            book_windows::epub::finish_book_epub,
            #[cfg(feature = "books")]
            book_windows::site_location,
            #[cfg(feature = "books")]
            book_windows::site_search_results,
            #[cfg(feature = "books")]
            book_windows::save_book_chapter,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_windows,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_choose_program,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_capture_start,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_capture_poll,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_capture_frame,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::vision_capture_stop,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_devices,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_probe,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_test,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_trial_start,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_trial_status,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_frame,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_begin,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_poll,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_send,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_renew,
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::pico::vision_pico_stop,
            #[cfg(feature = "mail")]
            mail::mail_home,
            #[cfg(feature = "mail")]
            mail::mail_help,
            #[cfg(feature = "mail")]
            mail::mail_privacy,
            #[cfg(feature = "mail")]
            mail::mail_check,
            #[cfg(feature = "mail")]
            mail::mail_recheck,
            #[cfg(feature = "mail")]
            mail::mail_discard,
            #[cfg(feature = "mail")]
            mail::mail_accept,
            #[cfg(feature = "mail")]
            mail::mail_remove,
            #[cfg(feature = "mail")]
            mail::mail_list,
            #[cfg(feature = "mail")]
            mail::mail_read,
            #[cfg(feature = "mail")]
            mail::mail_mark,
            #[cfg(feature = "mail")]
            mail::mail_download,
            #[cfg(feature = "mail")]
            mail::mail_send,
            #[cfg(feature = "mail")]
            mail_jobs::mail_settings,
            #[cfg(feature = "mail")]
            mail_jobs::mail_sync,
            #[cfg(feature = "mail")]
            mail::mail_search,
            #[cfg(feature = "mail")]
            mail::mail_local_read,
            #[cfg(feature = "mail")]
            mail::mail_notes,
            #[cfg(feature = "mail")]
            mail::mail_save_note,
            #[cfg(feature = "mail")]
            mail::mail_cache_clear,
            #[cfg(feature = "mail")]
            mail::mail_relocate,
            #[cfg(feature = "mail")]
            mail::mail_forward_files,
            #[cfg(windows)]
            tasks::task_snapshot,
            #[cfg(windows)]
            tasks::task_image_path,
            #[cfg(windows)]
            tasks::end_task,
            choose_shared_root,
            #[cfg(feature = "downloads")]
            pick_download_directory,
            pick_remote_root_folder,
            #[cfg(feature = "downloads")]
            open_plugin_dir,
            get_network_share_state,
            groups::share_groups,
            pairing_code,
            list_pair_requests,
            approve_pair_request,
            reject_pair_request,
            share_file,
            revoke_file_link,
            list_share_devices,
            create_share_device,
            rename_share_device,
            set_share_permissions,
            rotate_share_device_token,
            revoke_share_device,
            enable_network_share,
            disable_network_share,
            #[cfg(any(feature = "downloads", feature = "clipboard"))]
            read_clipboard_text,
            write_clipboard_text
        ]));
    let app = match builder.build(super::desktop_context()) {
        Ok(app) => app,
        Err(error) => {
            startup::report_build_error(&error);
            std::process::exit(1);
        }
    };
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Ready) {
            startup::mark_startup_complete();
        }
        if matches!(event, tauri::RunEvent::Exit) {
            #[cfg(all(windows, feature = "vision"))]
            crate::vision_capture::shutdown();
            if let Some(state) = app.try_state::<DesktopState>() {
                #[cfg(feature = "mail")]
                mail_jobs::shutdown(app);
                // Withdraw the LAN advertisement before shutting down the workspace.
                let _ = tauri::async_runtime::block_on(state.disable_network_share());
                let service = state
                    .service
                    .lock()
                    .unwrap_or_else(|err| err.into_inner())
                    .clone();
                if let Some(service) = service {
                    tauri::async_runtime::block_on(service.shutdown());
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "meridian-desktop-test-{label}-{}-{}-{}",
                std::process::id(),
                unique,
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn legacy_desktop_config_json_is_migrated_to_sqlite_and_removed() {
        let temp = TempDir::new("legacy-config");
        let share = temp.path.join("legacy-share");
        fs::create_dir_all(&share).unwrap();
        fs::write(
            temp.path.join("desktop-config.json"),
            serde_json::json!({ "rootDir": share.to_string_lossy() }).to_string(),
        )
        .unwrap();
        let loaded = load_desktop_root(&temp.path).unwrap().unwrap();
        assert_eq!(loaded, PathBuf::from(plain_path_text(&share)));
        assert!(!temp.path.join("desktop-config.json").exists());
        assert!(temp.path.join("meridian.sqlite").is_file());
    }

    #[test]
    fn startup_prefers_env_then_saved_then_default() {
        let default = PathBuf::from("default-root");
        let saved = PathBuf::from("saved-root");

        let from_env = resolve_startup_root(
            Some(PathBuf::from("env-root")),
            Ok(Some(saved.clone())),
            default.clone(),
            |_| Ok(PathBuf::from("should-not-run")),
        );
        assert_eq!(from_env.path, PathBuf::from("env-root"));
        assert_eq!(from_env.source, RootSource::Env);
        assert!(from_env.warnings.is_empty());

        let from_saved = resolve_startup_root(None, Ok(Some(saved)), default.clone(), |path| {
            Ok(path.join("canonical"))
        });
        assert_eq!(
            from_saved.path,
            PathBuf::from("saved-root").join("canonical")
        );
        assert_eq!(from_saved.source, RootSource::Saved);
        assert!(from_saved.warnings.is_empty());

        let from_default = resolve_startup_root(None, Ok(None), default.clone(), |_| {
            panic!("validator must not run without a saved config")
        });
        assert_eq!(from_default.path, default);
        assert_eq!(from_default.source, RootSource::Default);
        assert!(from_default.warnings.is_empty());
    }

    #[test]
    fn invalid_saved_config_falls_back_to_default_with_warning() {
        let default = PathBuf::from("default-root");

        let missing_dir = resolve_startup_root(
            None,
            Ok(Some(PathBuf::from("gone"))),
            default.clone(),
            |_| Err("已保存的共享目录不可访问".to_string()),
        );
        assert_eq!(missing_dir.path, default);
        assert_eq!(missing_dir.source, RootSource::Default);
        assert_eq!(missing_dir.warnings.len(), 1);
        assert!(missing_dir.warnings[0].contains("已保存的共享目录不可访问"));

        let corrupt = resolve_startup_root(
            None,
            Err("无法解析桌面端配置".to_string()),
            default.clone(),
            |_| Ok(PathBuf::new()),
        );
        assert_eq!(corrupt.path, default);
        assert_eq!(corrupt.source, RootSource::Default);
        assert_eq!(corrupt.warnings.len(), 1);
        assert!(corrupt.warnings[0].contains("无法解析桌面端配置"));
    }

    #[test]
    fn saved_root_roundtrip_uses_sqlite_without_json_files() {
        let temp = TempDir::new("config");
        assert_eq!(load_desktop_root(&temp.path).unwrap(), None);

        let first = temp.path.join("share-a");
        let second = temp.path.join("share-b");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();

        save_desktop_root(&temp.path, &first).unwrap();
        assert_eq!(
            load_desktop_root(&temp.path).unwrap(),
            Some(PathBuf::from(plain_path_text(&first)))
        );

        // Overwriting the saved root must upsert the SQLite setting.
        save_desktop_root(&temp.path, &second).unwrap();
        assert_eq!(
            load_desktop_root(&temp.path).unwrap(),
            Some(PathBuf::from(plain_path_text(&second)))
        );

        assert!(!temp.path.join("desktop-config.json").exists());
        assert!(temp.path.join("meridian.sqlite").is_file());
    }

    #[test]
    fn validate_existing_share_root_checks_directory_and_existence() {
        let temp = TempDir::new("saved");
        let share = temp.path.join("share");
        fs::create_dir_all(&share).unwrap();
        let canonical = validate_existing_share_root(&share).unwrap();
        assert!(canonical.is_dir());
        assert!(validate_existing_share_root(&temp.path.join("missing")).is_err());

        let file = temp.path.join("file.txt");
        fs::write(&file, "x").unwrap();
        assert!(validate_existing_share_root(&file).is_err());

        let nested_data = share.join("data");
        fs::create_dir_all(&nested_data).unwrap();
        let error = validate_saved_root(&share, &nested_data).unwrap_err();
        assert!(error.contains("包含数据目录"), "{error}");
        let outside_data = temp.path.join("outside-data");
        fs::create_dir_all(&outside_data).unwrap();
        assert_eq!(
            validate_saved_root(&share, &outside_data).unwrap(),
            canonical
        );
    }

    #[test]
    fn validate_switch_root_detects_same_new_and_data_inside_target() {
        let temp = TempDir::new("switch");
        let current = temp.path.join("current");
        let next = temp.path.join("next");
        let current_nested = temp.path.join("current").join("nested");
        let data = temp.path.join("data");
        let data_inside = next.join("data");
        fs::create_dir_all(&current).unwrap();
        fs::create_dir_all(&current_nested).unwrap();
        fs::create_dir_all(&next).unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&data_inside).unwrap();

        assert_eq!(
            validate_switch_root(&current, &current, &data).unwrap(),
            SwitchTarget::Unchanged
        );
        assert_eq!(
            validate_switch_root(&current_nested, &current, &data).unwrap(),
            SwitchTarget::New(fs::canonicalize(&current_nested).unwrap())
        );
        assert_eq!(
            validate_switch_root(&next, &current, &data).unwrap(),
            SwitchTarget::New(fs::canonicalize(&next).unwrap())
        );

        let error = validate_switch_root(&next, &current, &data_inside).unwrap_err();
        assert!(error.contains("数据目录不能位于共享目录内"));

        let file = temp.path.join("note.txt");
        fs::write(&file, "x").unwrap();
        assert!(validate_switch_root(&file, &current, &data).is_err());
        assert!(validate_switch_root(&temp.path.join("absent"), &current, &data).is_err());
    }

    #[test]
    fn plain_path_text_strips_verbatim_prefixes() {
        assert_eq!(plain_path_text(Path::new(r"\\?\D:\Share")), r"D:\Share");
        assert_eq!(
            plain_path_text(Path::new(r"\\?\UNC\server\share")),
            r"\\server\share"
        );
        assert_eq!(plain_path_text(Path::new("/tmp/share")), "/tmp/share");
    }

    async fn build_test_state(root: &Path, data_dir: &Path) -> DesktopState {
        let token = "desktop-test-token".to_string();
        let config = config_for_root(root, data_dir, false, false);
        let service = AppService::new(config).await.expect("create service");
        service.start_background().await.expect("start background");
        let share_devices = ShareDeviceStore::open(&fs::canonicalize(data_dir).unwrap());
        let server = spawn_server(service.clone(), ServerOptions::embedded(token.clone()))
            .await
            .expect("spawn embedded server");
        let effective_root = service.root().to_path_buf();
        DesktopState {
            runtime: RwLock::new(RuntimeInfo {
                api_base: server.base_url.clone(),
                token: Some(token.clone()),
                desktop: true,
                mail_enabled: cfg!(feature = "mail"),
                version: "test".to_string(),
                platform: "test".to_string(),
            }),
            server: Mutex::new(Some(server)),
            lan_server: Mutex::new(None),
            lan_error: Mutex::new(None),
            service: Mutex::new(Some(service)),
            current_root: Mutex::new(effective_root),
            data_dir: fs::canonicalize(data_dir).unwrap(),
            token,
            share_devices,
            discover_tools: false,
            auto_import_legacy: false,
            network_share_disabled: false,
            switch_lock: tokio::sync::Mutex::new(()),
        }
    }

    async fn shutdown_test_state(state: &DesktopState) {
        state.disable_network_share().await.unwrap();
        let service = state
            .service
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(service) = service {
            service.shutdown().await;
        }
        let server = state
            .server
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(server) = server {
            server.shutdown().await;
        }
    }

    async fn get_health(base_url: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let addr = base_url.strip_prefix("http://").expect("loopback base url");
        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect to embedded server");
        stream
            .write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        String::from_utf8_lossy(&response).to_string()
    }

    async fn get_status(base_url: &str, path: &str, token: Option<&str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let addr = base_url.strip_prefix("http://").expect("base url");
        let mut stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect to server");
        let auth = token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{auth}\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        String::from_utf8_lossy(&response)
            .lines()
            .next()
            .unwrap_or("")
            .to_string()
    }

    async fn wait_until_closed(base_url: &str) -> bool {
        let addr = base_url
            .strip_prefix("http://")
            .expect("loopback base url")
            .to_string();
        for _ in 0..50 {
            if tokio::net::TcpStream::connect(&addr).await.is_err() {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        false
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn switch_success_swaps_runtime_persists_config_and_serves_new_root() {
        let temp = TempDir::new("switch-ok");
        let old_root = temp.path.join("old-root");
        let new_root = temp.path.join("new-root");
        let data = temp.path.join("data");
        fs::create_dir_all(&old_root).unwrap();
        fs::create_dir_all(&new_root).unwrap();
        fs::create_dir_all(&data).unwrap();
        let state = build_test_state(&old_root, &data).await;
        let old_base = state.current_runtime().api_base;
        assert!(get_health(&old_base).await.contains("200 OK"));

        let switched = state
            .apply_shared_root_switch(Some(new_root.clone()))
            .await
            .unwrap();
        let canonical_new = fs::canonicalize(&new_root).unwrap();
        assert_ne!(switched.api_base, old_base);
        assert_eq!(switched.token.as_deref(), Some("desktop-test-token"));
        assert!(switched.desktop);
        assert_eq!(state.current_runtime().api_base, switched.api_base);
        assert_eq!(state.current_root(), canonical_new);
        assert_eq!(
            state.service.lock().unwrap().as_ref().unwrap().root(),
            canonical_new.as_path()
        );

        let saved = load_desktop_root(&state.data_dir).unwrap().unwrap();
        assert_eq!(validate_existing_share_root(&saved).unwrap(), canonical_new);
        let restarted = resolve_startup_root(
            None,
            load_desktop_root(&state.data_dir),
            PathBuf::from("default-root"),
            |saved| validate_saved_root(saved, &data),
        );
        assert_eq!(restarted.source, RootSource::Saved);
        assert_eq!(restarted.path, canonical_new);
        assert!(restarted.warnings.is_empty());

        assert!(get_health(&switched.api_base).await.contains("200 OK"));
        assert!(
            wait_until_closed(&old_base).await,
            "old embedded server should stop after a successful switch"
        );
        shutdown_test_state(&state).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn switch_cancel_same_and_data_inside_target_keep_old_runtime() {
        let temp = TempDir::new("switch-reject");
        let old_root = temp.path.join("old-root");
        let container = temp.path.join("container");
        let data = container.join("data");
        fs::create_dir_all(&old_root).unwrap();
        fs::create_dir_all(&data).unwrap();
        let state = build_test_state(&old_root, &data).await;
        let old_base = state.current_runtime().api_base;
        let canonical_old = fs::canonicalize(&old_root).unwrap();

        assert_eq!(
            state.apply_shared_root_switch(None).await.unwrap_err(),
            SWITCH_CANCELLED
        );
        let same = state
            .apply_shared_root_switch(Some(old_root.clone()))
            .await
            .unwrap();
        assert_eq!(same.api_base, old_base);
        assert_eq!(state.current_root(), canonical_old);
        assert!(load_desktop_root(&state.data_dir).unwrap().is_none());

        let error = state
            .apply_shared_root_switch(Some(container.clone()))
            .await
            .unwrap_err();
        assert!(error.contains("数据目录不能位于共享目录内"), "{error}");

        let missing_error = state
            .apply_shared_root_switch(Some(temp.path.join("missing")))
            .await
            .unwrap_err();
        assert!(
            missing_error.contains("无法访问所选目录"),
            "{missing_error}"
        );

        assert_eq!(state.current_runtime().api_base, old_base);
        assert_eq!(state.current_root(), canonical_old);
        assert_eq!(
            state.service.lock().unwrap().as_ref().unwrap().root(),
            canonical_old.as_path()
        );
        assert!(get_health(&old_base).await.contains("200 OK"));
        shutdown_test_state(&state).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn switch_config_write_failure_rolls_back_and_keeps_old_service() {
        let temp = TempDir::new("switch-fail");
        let old_root = temp.path.join("old-root");
        let new_root = temp.path.join("new-root");
        let data = temp.path.join("data");
        fs::create_dir_all(&old_root).unwrap();
        fs::create_dir_all(&new_root).unwrap();
        fs::create_dir_all(&data).unwrap();
        let state = build_test_state(&old_root, &data).await;
        let old_base = state.current_runtime().api_base;
        let canonical_old = fs::canonicalize(&old_root).unwrap();
        // Any new service/server created during the attempt is cleaned up before
        // returning; the old service must keep serving and state must stay intact.
        let error = state
            .apply_shared_root_switch_with(Some(new_root), |_, _| {
                Err("模拟数据库写入失败".to_string())
            })
            .await
            .unwrap_err();
        assert!(error.contains("模拟数据库写入失败"), "{error}");
        assert_eq!(state.current_runtime().api_base, old_base);
        assert_eq!(state.current_root(), canonical_old);
        assert_eq!(
            state.service.lock().unwrap().as_ref().unwrap().root(),
            canonical_old.as_path()
        );
        assert!(get_health(&old_base).await.contains("200 OK"));
        assert!(load_desktop_root(&data).unwrap().is_none());
        shutdown_test_state(&state).await;
    }

    #[test]
    fn relative_path_within_root_returns_forward_slash_relative_path() {
        let temp = TempDir::new("relative");
        let root = temp.path.join("root");
        let nested = root.join("sub").join("child");
        let outside = temp.path.join("outside");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let canonical_root = fs::canonicalize(&root).unwrap();
        let canonical_nested = fs::canonicalize(&nested).unwrap();
        let canonical_outside = fs::canonicalize(&outside).unwrap();
        assert_eq!(
            relative_path_within(&canonical_root, &canonical_nested).as_deref(),
            Some("sub/child")
        );
        assert_eq!(
            relative_path_within(&canonical_root, &canonical_root).as_deref(),
            Some("")
        );
        assert!(relative_path_within(&canonical_root, &canonical_outside).is_none());
    }

    #[tokio::test]
    async fn startup_share_defaults_on_and_remembers_manual_changes() {
        let tmp = TempDir::new("lan-pref");
        let data = tmp.path.join("data");
        let root = tmp.path.join("share");
        let state = build_test_state(&root, &data).await;
        state.restore_network_share(0, false).await;
        let initial = state.network_share_state();
        assert!(initial.enabled);
        assert!(
            get_status(initial.local_url.as_deref().unwrap(), "/api/files", None)
                .await
                .contains("401")
        );
        state.set_network_share(false, 0).await.unwrap();
        shutdown_test_state(&state).await;
        let next = build_test_state(&root, &data).await;
        next.restore_network_share(0, false).await;
        assert!(!next.network_share_state().enabled);
        assert!(next.set_network_share(true, 0).await.unwrap().enabled);
        assert!(desktop_share_enabled(&data).unwrap());
        shutdown_test_state(&next).await;
    }

    #[tokio::test]
    async fn share_failure_keeps_local_server_available() {
        let tmp = TempDir::new("lan-busy");
        let state = build_test_state(&tmp.path.join("root"), &tmp.path.join("data")).await;
        let occupied = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        state.restore_network_share(port, false).await;
        assert!(state.network_share_state().error.is_some());
        assert!(!state.network_share_state().enabled);
        assert!(get_health(&state.current_runtime().api_base)
            .await
            .contains("200"));
        drop(occupied);
        state.restore_network_share(0, true).await;
        assert!(!state.network_share_state().enabled);
        assert!(state
            .set_network_share(true, 0)
            .await
            .unwrap()
            .error
            .is_none());
        shutdown_test_state(&state).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn network_share_toggles_lan_server_and_follows_root_switch() {
        let temp = TempDir::new("share");
        let old_root = temp.path.join("old-root");
        let new_root = temp.path.join("new-root");
        let data = temp.path.join("data");
        fs::create_dir_all(&old_root).unwrap();
        fs::create_dir_all(&new_root).unwrap();
        fs::create_dir_all(&data).unwrap();
        let state = build_test_state(&old_root, &data).await;

        let disabled = state.network_share_state();
        assert!(!disabled.enabled);
        assert_eq!(disabled.port, DEFAULT_SHARE_PORT);

        let device = state.share_devices.create(Some("测试设备")).unwrap();
        let enabled = state.enable_network_share_on(0).await.unwrap();
        assert!(enabled.enabled);
        assert!(enabled.port > 0);
        let local_url = enabled.local_url.clone().expect("local url");
        assert!(get_health(&local_url).await.contains("200 OK"));
        assert!(get_status(&local_url, "/api/system", None)
            .await
            .contains("401"));
        assert!(get_status(&local_url, "/api/system", Some(&device.token))
            .await
            .contains("200"));

        // Rotating one device token invalidates the previous token immediately.
        let rotated = state.share_devices.rotate_token(&device.id).unwrap();
        assert!(get_status(&local_url, "/api/system", Some(&device.token))
            .await
            .contains("401"));
        assert!(get_status(&local_url, "/api/system", Some(&rotated.token))
            .await
            .contains("200"));

        // Switching the shared root rebinds the LAN server to the same port
        // and the new service without leaving the old server holding it.
        let switched = state
            .apply_shared_root_switch(Some(new_root.clone()))
            .await
            .unwrap();
        assert_ne!(switched.api_base, local_url);
        let after_switch = state.network_share_state();
        assert!(after_switch.enabled);
        assert_eq!(after_switch.port, enabled.port);
        assert!(get_health(after_switch.local_url.as_deref().unwrap())
            .await
            .contains("200 OK"));
        assert!(get_status(
            after_switch.local_url.as_deref().unwrap(),
            "/api/system",
            Some(&rotated.token)
        )
        .await
        .contains("200"));

        state.share_devices.revoke(&rotated.id).unwrap();
        assert!(get_status(
            after_switch.local_url.as_deref().unwrap(),
            "/api/system",
            Some(&rotated.token)
        )
        .await
        .contains("401"));

        let disabled = state.disable_network_share().await.unwrap();
        assert!(!disabled.enabled);
        assert!(wait_until_closed(&local_url).await, "LAN port should close");
        shutdown_test_state(&state).await;
    }
}
