//! Local Windows desktop commands only. Do not expose through the shared Axum router.
use meridian_tasks::{Monitor, Snapshot};
use std::sync::{Arc, Mutex};
use tauri::{State, WebviewWindow};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO,
};

#[derive(Default)]
pub(super) struct MonitorState {
    monitor: Arc<Mutex<Monitor>>,
    confirmation: Arc<Mutex<()>>,
}

fn local(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证窗口")?;
    let origin = (url.scheme(), url.host_str(), url.port());
    let bundled = matches!(
        origin,
        ("https" | "http", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    );
    let dev = cfg!(debug_assertions)
        && matches!(
            origin,
            ("http", Some("localhost" | "127.0.0.1"), Some(1420))
        );
    if window.label() != "main" || !(bundled || dev) {
        return Err("仅支持本机桌面主窗口".into());
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "任务管理器操作失败".to_owned())?
}

#[tauri::command]
pub(super) async fn task_snapshot(
    window: WebviewWindow,
    state: State<'_, MonitorState>,
    reset: bool,
) -> Result<Option<Snapshot>, String> {
    local(&window)?;
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) {
        return Ok(None);
    }
    let monitor = state.monitor.clone();
    blocking(move || {
        monitor
            .lock()
            .map_err(|_| "采样器不可用")?
            .sample(reset)
            .map(Some)
    })
    .await
}

#[tauri::command]
pub(super) async fn task_image_path(
    window: WebviewWindow,
    state: State<'_, MonitorState>,
    pid: u32,
    birth: String,
) -> Result<String, String> {
    local(&window)?;
    let monitor = state.monitor.clone();
    blocking(move || {
        monitor
            .lock()
            .map_err(|_| "采样器不可用")?
            .image_path(pid, &birth)
    })
    .await
}

#[tauri::command]
pub(super) async fn end_task(
    window: WebviewWindow,
    state: State<'_, MonitorState>,
    pid: u32,
    birth: String,
) -> Result<bool, String> {
    local(&window)?;
    let monitor = state.monitor.clone();
    let confirmation = state.confirmation.clone();
    let owner = window.hwnd().map_err(|_| "无法获取主窗口")?.0 as isize;
    blocking(move || {
        let _prompt = confirmation.try_lock().map_err(|_| "请先完成上一次确认")?;
        let target = monitor
            .lock()
            .map_err(|_| "采样器不可用")?
            .prepare_end(pid, &birth)?;
        let message = format!(
            "确定要强制结束 {}（PID {}）吗？\n\n未保存的更改将丢失。仅结束此进程，不结束子进程。",
            target.name, pid
        );
        let body: Vec<_> = message.encode_utf16().chain([0]).collect();
        // SAFETY: owner is this command's HWND, both strings are NUL-terminated
        // and live for the whole modal call. Failure and Escape never confirm.
        let result = unsafe {
            MessageBoxW(
                owner as _,
                body.as_ptr(),
                windows_sys::w!("Meridian · 结束任务"),
                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
            )
        };
        if result != IDYES {
            return Ok(false);
        }
        target.execute()?;
        Ok(true)
    })
    .await
}
