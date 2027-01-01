use meridian_mail::{Mail, Preferences, Result, SyncProgress};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    async_runtime::{spawn, JoinHandle},
    AppHandle, Manager,
};

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    progress: Option<SyncProgress>,
    running: bool,
    error: Option<String>,
    watch: Option<String>,
    arrivals: u64,
}
#[derive(Default)]
struct Jobs {
    status: Arc<Mutex<Status>>,
    watch: Option<JoinHandle<()>>,
    scan: Option<JoinHandle<()>>,
}
impl Drop for Jobs {
    fn drop(&mut self) {
        if let Some(handle) = self.watch.take() {
            handle.abort();
        }
        if let Some(handle) = self.scan.take() {
            handle.abort();
        }
    }
}
#[derive(Default)]
pub(super) struct Workers(Mutex<HashMap<String, Jobs>>);

fn watch(app: AppHandle, id: String, enabled: bool) {
    let state = app.state::<Workers>();
    let mut jobs = state.0.lock().unwrap();
    let job = jobs.entry(id.clone()).or_default();
    if let Some(prev) = job.watch.take() {
        prev.abort();
    }
    let status = job.status.clone();
    status.lock().unwrap().watch = enabled.then(|| "正在连接".to_string());
    if !enabled {
        return;
    }
    let handle = app.clone();
    job.watch = Some(spawn(async move {
        let mut delay = 30;
        loop {
            let mail = handle.state::<Mail>();
            let result = mail
                .monitor(id.clone(), |n, idle| {
                    delay = 30;
                    let mut s = status.lock().unwrap();
                    s.watch = Some(if idle { "实时收信" } else { "定时收信" }.into());
                    if n > 0 {
                        s.arrivals += u64::from(n);
                        tauri::async_runtime::spawn_blocking(move || {
                            let _ = notify_rust::Notification::new()
                                .summary("Meridian 邮箱")
                                .body(&format!("有 {n} 封新的未读邮件"))
                                .show();
                        });
                    }
                })
                .await;
            if let Err(e) = result {
                if e.contains("认证")
                    || e.contains("凭据")
                    || e.contains("安全提醒")
                    || e.contains("证书")
                    || e.contains("拒绝")
                {
                    status.lock().unwrap().watch = Some(format!("已暂停 · {e}"));
                    return;
                }
                status.lock().unwrap().watch = Some(format!("{e}，{delay} 秒后重连"));
            }
            tokio::time::sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(900);
        }
    }));
}

pub(super) fn stop(app: &AppHandle, id: &str) {
    app.state::<Workers>().0.lock().unwrap().remove(id);
}
pub(super) fn shutdown(app: &AppHandle) {
    app.state::<Workers>().0.lock().unwrap().clear();
}
pub(super) async fn restore(app: &AppHandle, id: String) {
    if app
        .state::<Mail>()
        .preferences(id.clone(), None)
        .await
        .is_ok_and(|p| p.background)
    {
        watch(app.clone(), id, true);
    }
}

#[tauri::command]
pub(super) async fn mail_settings(
    app: AppHandle,
    id: String,
    settings: Option<Preferences>,
) -> Result<Preferences> {
    let update = settings.is_some();
    let saved = app
        .state::<Mail>()
        .preferences(id.clone(), settings)
        .await?;
    if update {
        watch(app, id, saved.background);
    }
    Ok(saved)
}

#[tauri::command]
pub(super) async fn mail_sync(app: AppHandle, id: String, action: String) -> Result<Status> {
    let state = app.state::<Workers>();
    let mut jobs = state.0.lock().unwrap();
    let job = jobs.entry(id.clone()).or_default();
    let status = job.status.clone();
    match action.as_str() {
        "full" | "headers" => {
            let mut s = status.lock().unwrap();
            if s.running {
                return Err("正在同步");
            }
            s.running = true;
            s.progress = Some(SyncProgress::default());
            s.error = None;
            let task_status = status.clone();
            let handle = app.clone();
            job.scan = Some(spawn(async move {
                let result = handle
                    .state::<Mail>()
                    .synchronize(id, action == "full", |p| {
                        task_status.lock().unwrap().progress = Some(p.clone());
                    })
                    .await;
                let mut status = task_status.lock().unwrap();
                status.running = false;
                match result {
                    Ok(p) => status.progress = Some(p),
                    Err(e) => status.error = Some(e.into()),
                }
            }));
        }
        "cancel" => {
            if let Some(scan) = job.scan.take() {
                scan.abort();
            }
            let mut s = status.lock().unwrap();
            s.running = false;
            s.error = Some("已停止，已下载的内容仍可用".into());
        }
        "status" => {}
        _ => return Err("未知同步操作"),
    }
    let snapshot = status.lock().unwrap().clone();
    Ok(snapshot)
}
