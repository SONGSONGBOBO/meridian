use std::sync::Mutex;
use tauri::{Manager, State};

struct VisionState {
    runtime: super::RuntimeInfo,
    server: Mutex<Option<meridian_server::standalone::VisionServer>>,
}

fn desktop_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn cors_origins() -> Vec<String> {
    [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:1420",
        "http://127.0.0.1:1420",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

#[tauri::command]
fn get_runtime(state: State<'_, VisionState>) -> super::RuntimeInfo {
    state.runtime.clone()
}

pub(super) fn run() {
    #[cfg(windows)]
    super::startup::guard_windows_startup();

    let builder = tauri::Builder::default()
        .setup(|app| {
            let token = desktop_token();
            #[cfg(debug_assertions)]
            let data_dir = super::development_dir().join("data");
            #[cfg(not(debug_assertions))]
            let data_dir = meridian_server::standalone::default_data_dir();
            let server = tauri::async_runtime::block_on(meridian_server::standalone::spawn(
                data_dir,
                0,
                Some(token.clone()),
                cors_origins(),
            ))
            .map_err(|error| super::startup::stage_error("service", error))?;
            let runtime = super::RuntimeInfo {
                api_base: server.base_url.clone(),
                token: Some(token),
                desktop: true,
                mail_enabled: false,
                version: env!("CARGO_PKG_VERSION").to_string(),
                platform: std::env::consts::OS.to_string(),
            };
            app.manage(VisionState {
                runtime,
                server: Mutex::new(Some(server)),
            });
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime,
            #[cfg(windows)]
            crate::vision_capture::vision_windows,
            #[cfg(windows)]
            crate::vision_capture::vision_choose_program,
            #[cfg(windows)]
            crate::vision_capture::vision_capture_start,
            #[cfg(windows)]
            crate::vision_capture::vision_capture_poll,
            #[cfg(windows)]
            crate::vision_capture::vision_capture_frame,
            #[cfg(windows)]
            crate::vision_capture::vision_capture_stop,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_devices,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_probe,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_test,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_trial_start,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_trial_status,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_frame,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_begin,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_poll,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_send,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_renew,
            #[cfg(windows)]
            crate::vision_capture::pico::vision_pico_stop,
        ]);
    let app = match builder.build(super::desktop_context()) {
        Ok(app) => app,
        Err(error) => {
            super::startup::report_build_error(&error);
            std::process::exit(1);
        }
    };
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Ready) {
            super::startup::mark_startup_complete();
        }
        if matches!(event, tauri::RunEvent::Exit) {
            #[cfg(windows)]
            crate::vision_capture::shutdown();
            if let Some(state) = app.try_state::<VisionState>() {
                let server = state
                    .server
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .take();
                if let Some(server) = server {
                    tauri::async_runtime::block_on(server.shutdown());
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_token_and_cors_origins_are_strict() {
        let token = desktop_token();
        assert_eq!(token.len(), 64);
        assert!(token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));

        let origins = cors_origins();
        assert!(origins.iter().any(|origin| origin == "tauri://localhost"));
        assert!(origins.iter().all(|origin| !origin.contains('*')));
    }
}
