//! Windows uses one Media observer on the trusted workbench, with no debug
//! listener or general-purpose CDP bridge. Never retain or log media URLs.
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tauri::{Manager, State, WebviewWindow};
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler,
    DevToolsProtocolEventReceivedEventHandler,
};
use windows_core::{HSTRING, PWSTR};

#[derive(Default)]
struct Player {
    id: String,
    source: String,
    name: String,
    platform: Option<bool>,
    dxva: bool,
}
#[derive(Serialize)]
pub(super) struct Status {
    name: String,
    kind: &'static str,
}
impl Player {
    fn status(&self) -> Option<Status> {
        if self.name.is_empty() {
            return None;
        }
        let kind = match (self.name.as_str(), self.platform) {
            ("D3D11VideoDecoder" | "MediaFoundationVideoDecoder", Some(true)) => "hardware",
            ("VDAVideoDecoder", Some(true)) if self.dxva => "hardware",
            (
                "FFmpegVideoDecoder" | "Dav1dVideoDecoder" | "VpxVideoDecoder" | "AomVideoDecoder",
                Some(false),
            ) => "software",
            _ => "unknown",
        };
        Some(Status {
            name: self.name.clone(),
            kind,
        })
    }
}
#[derive(Default, Clone)]
pub(super) struct Monitor(Arc<Mutex<VecDeque<Player>>>);

fn digest(url: &str) -> String {
    format!("{:x}", Sha256::digest(url.as_bytes()))
}
impl Monitor {
    fn receive(&self, raw: &str) {
        if raw.len() > 512 * 1024 {
            return;
        }
        let Ok(msg) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        let Some(id) = msg["playerId"].as_str().filter(|s| s.len() <= 100) else {
            return;
        };
        let mut players = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let i = players.iter().position(|p| p.id == id);
        let mut p = i.and_then(|i| players.remove(i)).unwrap_or_else(|| Player {
            id: id.into(),
            ..Default::default()
        });
        if let Some(events) = msg["events"].as_array() {
            for event in events {
                let Some(inner) = event["value"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                else {
                    continue;
                };
                match inner["event"].as_str() {
                    Some("kWebMediaPlayerDestroyed" | "kDestroyed") => return,
                    Some("kLoad") => {
                        if let Some(url) = inner["url"]
                            .as_str()
                            .filter(|s| !s.is_empty() && s.len() <= 32768)
                        {
                            let hash = digest(url);
                            players.retain(|entry| entry.source != hash);
                            if !p.source.is_empty() && p.source != hash {
                                p.name.clear();
                                p.dxva = false;
                                p.platform = None;
                            }
                            p.source = hash;
                        }
                    }
                    _ => {}
                }
            }
        }
        if let Some(props) = msg["properties"].as_array() {
            for pair in props {
                match pair["name"].as_str() {
                    Some("kVideoDecoderName") => {
                        let name = pair["value"].as_str().unwrap_or_default();
                        if name.len() <= 96
                            && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                        {
                            p.name = name.into();
                        } else {
                            p.name.clear()
                        }
                    }
                    Some("kIsPlatformVideoDecoder") => {
                        p.platform = pair["value"]
                            .as_bool()
                            .or_else(|| pair["value"].as_str()?.parse().ok())
                    }
                    _ => {}
                }
            }
        }
        if let Some(items) = msg["messages"].as_array() {
            if items.iter().any(|m| {
                m["message"]
                    .as_str()
                    .is_some_and(|s| s.contains("Using D3D11 device for DXVA"))
            }) {
                p.dxva = true
            }
        }
        players.push_front(p);
        players.truncate(24);
    }
    fn status(&self, source: &str) -> Option<Status> {
        if source.len() != 64 || !source.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        self.0
            .lock()
            .ok()?
            .iter()
            .find(|p| p.source == source)?
            .status()
    }
}

pub(super) fn install(app: &tauri::App) {
    let monitor = Monitor::default();
    app.manage(monitor.clone());
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(move |view| {
        // SAFETY: Tauri invokes this closure and all receiver callbacks on the
        // controller's STA. take_pwstr frees the returned CoTaskMem allocation.
        unsafe {
            let Ok(web) = view.controller().CoreWebView2() else {
                return;
            };
            for event in [
                "Media.playerPropertiesChanged",
                "Media.playerEventsAdded",
                "Media.playerMessagesLogged",
            ] {
                let Ok(rx) = web.GetDevToolsProtocolEventReceiver(&HSTRING::from(event)) else {
                    continue;
                };
                let capture = monitor.clone();
                let handler =
                    DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut value = PWSTR::null();
                            if args.ParameterObjectAsJson(&mut value).is_ok() && !value.is_null() {
                                let text = take_pwstr(value);
                                capture.receive(&text);
                            }
                        }
                        Ok(())
                    }));
                let mut token = 0;
                let _ = rx.add_DevToolsProtocolEventReceived(&handler, &mut token);
            }
            let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
            let _ = web.CallDevToolsProtocolMethod(
                &HSTRING::from("Media.enable"),
                &HSTRING::from("{}"),
                &done,
            );
        }
    });
}
#[tauri::command]
pub(super) fn video_decoder(
    window: WebviewWindow,
    monitor: State<'_, Monitor>,
    source: String,
) -> Result<Option<Status>, String> {
    super::groups::require_main(&window)?;
    Ok(monitor.status(&source))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn ties_decoder_to_load_and_forgets_old_player() {
        let m = Monitor::default();
        let source = "blob:http://tauri.localhost/1";
        let load = |id: &str| {
            json!({"playerId":id,"events":[{"value":json!({"event":"kLoad","url":source}).to_string()}]}).to_string()
        };
        let props = |id: &str, name: &str, platform: &str| {
            json!({"playerId":id,"properties":[{"name":"kVideoDecoderName","value":name},{"name":"kIsPlatformVideoDecoder","value":platform}]}).to_string()
        };
        m.receive(&load("1"));
        m.receive(&props("1", "D3D11VideoDecoder", "true"));
        assert_eq!(m.status(&digest(source)).unwrap().kind, "hardware");
        assert!(m.status(&digest("blob:http://tauri.localhost/2")).is_none());
        m.receive(&load("2"));
        assert!(m.status(&digest(source)).is_none());
        m.receive(&props("2", "FFmpegVideoDecoder", "false"));
        assert_eq!(m.status(&digest(source)).unwrap().kind, "software");
        m.receive(&props("2", "FutureVideoDecoder", "true"));
        assert_eq!(m.status(&digest(source)).unwrap().kind, "unknown");
        m.receive(&json!({"playerId":"2","events":[{"value":"{\"event\":\"kWebMediaPlayerDestroyed\"}"}]}).to_string());
        assert!(m.status(&digest(source)).is_none());
    }
}
