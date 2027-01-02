//! The local desktop owns sync settings. The LAN endpoint accepts only
//! authenticated peer messages. A paired player sees a filtered directory.
pub(crate) mod access;
pub(crate) mod adapters;
#[cfg(feature = "books")]
pub(crate) mod books;
mod client;
mod directory;
mod hub;
mod lists;
mod model;
mod patch;
pub(crate) mod personal;
#[cfg(any(feature = "books", feature = "videos"))]
pub(crate) mod templates;
mod transport;

use crate::http::AppState;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use meridian_core::{
    models::{now_ms, ClientIdentity},
    platform::share::ShareDeviceStore,
    AppService,
};
use model::{Command, Group};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Failure>;
#[derive(Debug)]
struct Failure(StatusCode, String);

impl Failure {
    fn denied() -> Self {
        Self(
            StatusCode::FORBIDDEN,
            "当前设备或服务器未获此同步权限".into(),
        )
    }
    fn stale() -> Self {
        Self(StatusCode::CONFLICT, "内容已变化，请刷新并核对版本".into())
    }
    fn storage() -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "本机同步记录暂时不可用，请检查磁盘后重试".into(),
        )
    }
}
impl From<sqlx::Error> for Failure {
    fn from(_: sqlx::Error) -> Self {
        Self::storage()
    }
}
impl From<serde_json::Error> for Failure {
    fn from(_: serde_json::Error) -> Self {
        "同步数据格式不兼容，请检查节点版本".into()
    }
}
impl From<String> for Failure {
    fn from(s: String) -> Self {
        Self(StatusCode::BAD_REQUEST, s)
    }
}
impl From<&str> for Failure {
    fn from(s: &str) -> Self {
        s.to_owned().into()
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (
            self.0,
            no_store(),
            Json(json!({"code":"sync_error","message":self.1})),
        )
            .into_response()
    }
}

fn no_store() -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h
}
fn device_store(svc: &AppService) -> Option<Arc<ShareDeviceStore>> {
    svc.group_sync().devices()
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sync/state", get(state))
        .route(
            "/api/sync/command",
            post(command).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/api/sync/directory", get(directory::read))
        .route("/api/sync/directory/{group}/{id}", get(directory::list))
        .merge(personal::routes())
}
pub(super) fn exchange_routes() -> Router<AppState> {
    transport::routes()
}

async fn root(svc: &AppService) -> Result<&str> {
    let key = svc
        .group_sync()
        .root
        .get_or_try_init(|| async {
            let mut tx = svc.pool().begin_with("BEGIN IMMEDIATE").await?;
            for statement in include_str!("schema.sql")
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sqlx::query(statement).execute(&mut *tx).await?;
            }
            let root: String = sqlx::query_scalar("SELECT id FROM active_root")
                .fetch_one(&mut *tx)
                .await?;
            #[cfg(any(feature = "books", feature = "videos"))]
            templates::seed(&mut tx, &root).await?;
            tx.commit().await?;
            Ok::<_, sqlx::Error>(root)
        })
        .await?;
    Ok(key)
}

fn admin(state: &AppState, identity: &ClientIdentity) -> Result<Arc<ShareDeviceStore>> {
    if !identity.local
        || identity.device_id.is_some()
        || state.auth.share_devices.is_some()
        || state.auth.token.is_none()
    {
        return Err(Failure::denied());
    }
    device_store(&state.service).ok_or_else(Failure::denied)
}

async fn state(
    State(state): State<AppState>,
    Extension(who): Extension<ClientIdentity>,
) -> Result<(HeaderMap, Json<Value>)> {
    let store = admin(&state, &who)?;
    Ok((
        no_store(),
        Json(client::panel(&state.service, &store).await?),
    ))
}
async fn command(
    State(state): State<AppState>,
    Extension(who): Extension<ClientIdentity>,
    Json(cmd): Json<Command>,
) -> Result<(HeaderMap, Json<Value>)> {
    let store = admin(&state, &who)?;
    let svc = &state.service;
    let _gate = if matches!(
        cmd.action.as_str(),
        "policy" | "revoke" | "check" | "preview"
    ) {
        None
    } else {
        Some(svc.group_sync().changes.lock().await)
    };
    let key = root(svc).await?;
    if svc.vision_shutdown().is_cancelled() {
        return Err(Failure::stale());
    }
    let action = cmd.label();
    let group_name = Group::find(&store, &cmd.group)
        .map(|g| g.name)
        .unwrap_or_default();
    let name: Option<String> = if !cmd.id.is_empty() {
        sqlx::query_scalar("SELECT json_extract(card,'$.name') FROM source_publications WHERE root=? AND scope=? AND id=?")
            .bind(key).bind(&cmd.group).bind(&cmd.id).fetch_optional(svc.pool()).await?
    } else if cmd.action == "listSave" {
        Some(cmd.name.clone())
    } else {
        None
    };
    let result = client::run(svc, &store, cmd).await;
    if !action.is_empty() {
        let (success, detail) = match &result {
            Ok(v) => (true, v["message"].as_str().unwrap_or("操作完成")),
            Err(Failure(StatusCode::CONFLICT, _)) => (false, "版本已变化，请核对修改后重试"),
            Err(Failure(StatusCode::FORBIDDEN, _)) => {
                (false, "没有此操作的权限，请核对设备和组授权")
            }
            Err(_) => (false, "操作未完成，请检查权限、来源版本和连接"),
        };
        let title = name
            .as_deref()
            .filter(|s| model::text_ok(s, 160))
            .unwrap_or_default();
        let _ = history(svc, key, &group_name, action, title, success, detail).await;
        svc.publish("sync");
    }
    Ok((no_store(), Json(result?)))
}

async fn history(
    svc: &AppService,
    root: &str,
    group: &str,
    action: &str,
    name: &str,
    ok: bool,
    detail: &str,
) -> Result<()> {
    let mut tx = svc.pool().begin().await?;
    sqlx::query(
        "INSERT INTO sync_history(root,at,group_name,action,name,ok,detail) VALUES(?,?,?,?,?,?,?)",
    )
    .bind(root)
    .bind(now_ms())
    .bind(group)
    .bind(action)
    .bind(name)
    .bind(ok)
    .bind(detail)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM sync_history WHERE root=? AND seq <= (SELECT seq FROM sync_history WHERE root=? ORDER BY seq DESC LIMIT 1 OFFSET 300)")
      .bind(root).bind(root).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// The foreground and automatic paths share the same merge logic. A LAN
/// shutdown or root change stops the worker even during a stalled request.
pub(super) async fn start(
    svc: &AppService,
    store: Arc<ShareDeviceStore>,
    stop: CancellationToken,
) -> anyhow::Result<()> {
    // Complete schema initialization before a caller can enroll a peer
    // through the synchronous device store on this same executor.
    root(svc)
        .await
        .map_err(|_| anyhow::anyhow!("无法初始化工作区同步记录"))?;
    svc.group_sync().attach(&store);
    svc.group_sync().activate(stop.clone());
    transport::start_notifications(svc, &store, stop.clone());
    let svc = svc.clone();
    let closing = svc.vision_shutdown();
    let mut events = svc.subscribe();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let work = async {
            loop {
                let mut notice = tokio::select! {
                    _=tick.tick()=>false,
                    event=events.recv()=>match event {
                        Ok(e) if matches!(e.kind.as_str(),"sync-sources"|"book-sources"|"device-access"|"sync-notify")=>{
                            tokio::time::sleep(Duration::from_millis(600)).await;
                            e.kind=="sync-notify"
                        }
                        Ok(_)=>continue,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>true,
                        Err(_)=>return,
                    }
                };
                while let Ok(event) = events.try_recv() {
                    notice |= event.kind == "sync-notify";
                }
                let _gate = svc.group_sync().changes.lock().await;
                let _ = client::background(&svc, &store, notice).await;
            }
        };
        tokio::select! {_=stop.cancelled()=>{},_=closing.cancelled()=>{},_=work=>{}}
    });
    Ok(())
}
