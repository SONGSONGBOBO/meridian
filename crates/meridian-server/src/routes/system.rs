//! Health, system, settings, overview, SSE and directory browsing endpoints.

use crate::error::{ApiError, ApiJson, ApiQuery, ApiResult, ApiScope};
use crate::http::{AppState, DirectoryView, FileState};
use axum::extract::{Extension, State};
use axum::http::header::CACHE_CONTROL;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::Json;
use futures_util::StreamExt;
use meridian_core::models::*;
use meridian_core::platform::share::DevicePermissions;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::time::Duration;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::wrappers::BroadcastStream;

#[derive(Deserialize)]
pub(crate) struct DirsQuery {
    #[serde(default)]
    path: Option<String>,
}

pub(crate) async fn health() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "name": "Meridian",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

pub(crate) async fn capabilities(
    State(state): State<AppState>,
    view: Option<Extension<DirectoryView>>,
) -> Result<impl IntoResponse, ApiError> {
    let identity = crate::identity::load(&state.service).await?;
    let body = Json(json!({
        "serverId": identity.server_id.simple().to_string(),
        "rootId": identity.root_id,
        "library": view.is_none() && cfg!(feature = "library"),
        "liveTv": view.is_none() && cfg!(feature = "videos"),
        "vod": view.is_none() && cfg!(feature = "videos"),
        "music": view.is_none() && cfg!(feature = "music"),
        "groups": view.is_none() && state.auth.share_devices.is_some(),
        "protocol": 1,
    }));
    // A root switch can reuse both the listener address and its credentials.
    Ok(([(CACHE_CONTROL, "no-store")], body))
}

pub(crate) async fn system(
    State(state): State<AppState>,
    view: Option<Extension<DirectoryView>>,
    ApiScope(scope): ApiScope,
    permissions: Option<Extension<DevicePermissions>>,
) -> ApiResult<SystemInfo> {
    let mut info = state.service.system_info().await?;
    info.server = Some(state.meta.clone());
    info.local_access = scope == AccessScope::Local;
    info.permissions = permissions.map(|p| p.0);
    if let Some(Extension(view)) = view {
        info.directory_only = true;
        info.share_root_name = "已授权目录".into();
        info.default_download_dir.clear();
        info.remote_roots = meridian_core::modules::files::access::shared_root_infos(&view.0);
    }
    if !info.local_access {
        info.share_root.clear();
        info.data_dir.clear();
        for root in &mut info.remote_roots {
            root.path.clear();
        }
        let t = &mut info.tools;
        for tool in [
            &mut t.yt_dlp,
            &mut t.ffmpeg,
            &mut t.ffprobe,
            &mut t.lux,
            &mut t.you_get,
            &mut t.phantom_js,
        ] {
            tool.path = None;
        }
        t.plugins = PluginInfo::default();
    }
    Ok(Json(info))
}

/// Directories only, for the directory picker. Reuses the same root boundary rules.
pub(crate) async fn list_dirs(
    FileState(state): FileState,
    ApiScope(scope): ApiScope,
    ApiQuery(query): ApiQuery<DirsQuery>,
) -> ApiResult<DirListing> {
    Ok(Json(
        state
            .service
            .list_directories_scoped(scope, &query.path.unwrap_or_default())
            .await?,
    ))
}

#[cfg(feature = "downloads")]
pub(crate) async fn overview(State(state): State<AppState>) -> ApiResult<Overview> {
    Ok(Json(state.service.overview().await?))
}

pub(crate) async fn get_settings(
    State(state): State<AppState>,
    view: Option<Extension<DirectoryView>>,
    ApiScope(scope): ApiScope,
) -> ApiResult<Settings> {
    let mut settings = state.service.settings().await?;
    if let Some(Extension(view)) = view {
        settings.default_download_dir.clear();
        settings.remote_roots = meridian_core::modules::files::access::shared_root_infos(&view.0);
    }
    if scope == AccessScope::Remote {
        for root in &mut settings.remote_roots {
            root.path.clear();
        }
    }
    Ok(Json(settings))
}

pub(crate) async fn patch_settings(
    State(state): State<AppState>,
    ApiScope(scope): ApiScope,
    ApiJson(patch): ApiJson<SettingsPatch>,
) -> ApiResult<Settings> {
    Ok(Json(
        state
            .service
            .update_settings_for_scope(patch, scope)
            .await?,
    ))
}

#[cfg(feature = "downloads")]
#[derive(Deserialize)]
pub(crate) struct InstallToolBody {
    tool: String,
}

#[cfg(feature = "downloads")]
pub(crate) async fn detect_tools(State(state): State<AppState>) -> ApiResult<ToolsInfo> {
    Ok(Json(state.service.detect_tools().await?))
}

#[cfg(feature = "downloads")]
pub(crate) async fn install_tool(
    State(state): State<AppState>,
    ApiJson(body): ApiJson<InstallToolBody>,
) -> ApiResult<ToolsInfo> {
    Ok(Json(state.service.install_tool(&body.tool).await?))
}

pub(crate) async fn events(
    State(state): State<AppState>,
    lease: Option<Extension<crate::groups::Watch>>,
    initial: Option<Extension<DevicePermissions>>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
    let receiver = state.service.subscribe();
    let lan = state.auth.share_devices.is_some();
    let stream = BroadcastStream::new(receiver).filter_map(move |message| async move {
        let event = match message {
            Ok(event) if lan && event.kind == "pair-request" => return None,
            Ok(event) => Event::default()
                .event("change")
                .json_data(&event)
                .unwrap_or_else(|_| {
                    Event::default()
                        .event("change")
                        .data("{\"kind\":\"refresh\"}")
                }),
            Err(BroadcastStreamRecvError::Lagged(_)) => Event::default()
                .event("change")
                .data("{\"kind\":\"refresh\"}"),
        };
        Some(Ok(event))
    });
    let stop = async move {
        let (Some(Extension(watch)), Some(store)) = (lease, state.auth.share_devices) else {
            return std::future::pending::<()>().await;
        };
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let verified = crate::groups::resolve(&store, &watch.0).await;
            if verified.map(|v| v.user.permissions) != initial.as_ref().map(|p| p.0) {
                return;
            }
        }
    };
    // Send a first frame immediately so WebKit and buffering HTTP intermediaries
    // see the stream before the first change or the 15-second keepalive.
    let ready = futures_util::stream::once(async { Ok(Event::default().comment("connected")) });
    Sse::new(ready.chain(stream).take_until(stop)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}
