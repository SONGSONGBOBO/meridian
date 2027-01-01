#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Meridian Desktop — a thin Tauri 2 shell around the same Rust core and Axum
//! API used by the web build. The local runtime and the authenticated LAN
//! listener use separate tokens and access scopes.

mod startup;
#[cfg(all(windows, feature = "vision"))]
mod vision_capture;
#[cfg(feature = "vision-standalone")]
mod vision_standalone;
#[cfg(not(feature = "vision-standalone"))]
mod workbench;

use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    api_base: String,
    token: Option<String>,
    desktop: bool,
    mail_enabled: bool,
    version: String,
    platform: String,
}

#[cfg(debug_assertions)]
fn development_dir() -> std::path::PathBuf {
    meridian_server::development_dir(if cfg!(feature = "vision-standalone") {
        "vision"
    } else {
        "desktop"
    })
}

fn desktop_context() -> tauri::Context<tauri::Wry> {
    let context = tauri::generate_context!();
    #[cfg(debug_assertions)]
    let context = {
        let mut context = context;
        let config = context.config_mut();
        // Separate the WebView profile even when launching directly from Cargo.
        config.identifier = if cfg!(feature = "vision-standalone") {
            "com.meridian.vision.dev"
        } else {
            "com.meridian.workbench.dev"
        }
        .into();
        for window in &mut config.app.windows {
            window.title.push_str(" · 开发");
        }
        context
    };
    context
}

fn main() {
    #[cfg(feature = "vision-standalone")]
    vision_standalone::run();

    #[cfg(not(feature = "vision-standalone"))]
    workbench::run();
}
