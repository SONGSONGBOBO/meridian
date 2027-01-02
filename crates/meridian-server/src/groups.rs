//! Direct LAN handoff. File bodies never pass through the group's coordinator.
use crate::http::AppState;
use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Extension, Json, Router,
};
use meridian_core::{
    models::ClientIdentity,
    platform::share::{
        groups::{lan_origin, Directory, Enrollment, Launch, Link, Verified},
        DevicePermissions, ShareDeviceStore,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::OnceLock, time::Duration};

type Failure = (StatusCode, Json<Value>);
fn denied() -> Failure {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"code":"forbidden","message":"未获共享组授权，或邀请已失效"})),
    )
}

fn client() -> Result<&'static reqwest::Client, String> {
    static LAN: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    LAN.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(4))
            .connect_timeout(Duration::from_secs(2))
            .build()
            .map_err(|_| "无法初始化局域网连接".into())
    })
    .as_ref()
    .map_err(Clone::clone)
}

async fn send<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, String> {
    let mut response = request
        .send()
        .await
        .map_err(|_| "无法连接组主机，请检查局域网地址和共享开关")?;
    if !response.status().is_success() {
        return Err("组主机拒绝连接，请检查邀请码、服务器名称及注册状态".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取组主机响应")? {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err("组主机响应过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "组主机响应不正确，请检查版本".into())
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub async fn join(
    store: &ShareDeviceStore,
    invite: &str,
    name: &str,
    origin: &str,
) -> Result<(), String> {
    let invalid = "请粘贴完整的服务器邀请码";
    let (host, fragment) = invite
        .trim()
        .split_once("/#meridian-join=")
        .ok_or(invalid)?;
    let host = lan_origin(host)?;
    let origin = lan_origin(origin)?;
    let (group, code) = fragment.split_once('.').ok_or(invalid)?;
    if !hex(group, 32) || !hex(code, 64) || origin == host {
        return Err(invalid.into());
    }
    let req = Enrollment {
        group_id: group.to_owned(),
        code: code.to_owned(),
        name: name.to_owned(),
        origin: origin.clone(),
    };
    let mut link: Link = send(
        client()?
            .post(format!("{host}/api/share-groups/enroll"))
            .json(&req),
    )
    .await?;
    if !hex(&link.id, 32)
        || !hex(&link.key, 64)
        || link.group_id != group
        || link.host_origin != host
        || link.origin != origin
        || store.link(&link.id).is_some()
    {
        return Err("组主机返回的服务器身份无效".into());
    }
    // A remote coordinator can never set the local permission ceiling.
    link.limits = DevicePermissions::default();
    if let Err(error) = store.remember_link(link.clone()) {
        notify_departure(&link).await;
        return Err(error);
    }
    Ok(())
}

async fn notify_departure(link: &Link) -> bool {
    let Ok(c) = client() else { return false };
    c.post(format!("{}/api/share-groups/depart", link.host_origin))
        .header("x-meridian-peer", &link.key)
        .json(&json!({"peer":link.id}))
        .send()
        .await
        .is_ok_and(|r| r.status().is_success())
}

pub async fn leave(store: &ShareDeviceStore, peer: &str) -> Result<bool, String> {
    let link = store.link(peer).ok_or("关联已不存在")?;
    store.configure_link(peer, None)?;
    Ok(notify_departure(&link).await)
}

#[derive(Clone)]
pub(crate) struct Delegation {
    pub peer: String,
    pub home: String,
    pub user: Verified,
}

pub(crate) async fn resolve(store: &ShareDeviceStore, token: &str) -> Option<Delegation> {
    let (id, secret) = token.strip_prefix("mg1.")?.split_once('.')?;
    if !hex(id, 32) || !hex(secret, 64) {
        return None;
    }
    let link = store.link(id)?;
    let mut user: Verified = send(
        client()
            .ok()?
            .post(format!("{}/api/share-groups/verify", link.host_origin))
            .header("x-meridian-peer", &link.key)
            .json(&json!({"token":token})),
    )
    .await
    .ok()?;
    if user.group.id != link.group_id
        || !user
            .group
            .servers
            .iter()
            .any(|p| p.id == id && p.origin == link.origin)
    {
        return None;
    }
    // Re-read after the await so leaving the group wins over an in-flight check.
    let current = store.link(id)?;
    if current.key != link.key {
        return None;
    }
    let limits = current.limits;
    let p = &mut user.permissions;
    p.write &= limits.write;
    p.delete &= limits.delete && p.write;
    p.downloads &= limits.downloads;
    p.clipboard &= limits.clipboard;
    Some(Delegation {
        peer: id.to_string(),
        home: link.host_origin,
        user,
    })
}

#[derive(Serialize)]
pub(crate) struct Listing {
    groups: Vec<Directory>,
    home: Option<String>,
    active: Option<String>,
}

pub(crate) async fn list(
    State(state): State<AppState>,
    directories: Option<Extension<crate::http::DirectoryView>>,
    Extension(identity): Extension<ClientIdentity>,
    via: Option<Extension<Delegation>>,
) -> Result<Json<Listing>, Failure> {
    if let Some(Extension(session)) = via {
        return Ok(Json(Listing {
            groups: vec![session.user.group],
            home: Some(session.home),
            active: Some(session.peer),
        }));
    }
    let groups = match (
        state
            .auth
            .share_devices
            .as_ref()
            .filter(|_| directories.is_none()),
        identity.device_id,
    ) {
        (Some(store), Some(member)) => {
            store
                .group_panel(Some(&member))
                .map_err(|_| denied())?
                .groups
        }
        _ => vec![],
    };
    Ok(Json(Listing {
        groups,
        home: None,
        active: None,
    }))
}

#[derive(Deserialize)]
pub(crate) struct Target {
    peer: String,
}
pub(crate) async fn launch(
    State(state): State<AppState>,
    Extension(identity): Extension<ClientIdentity>,
    via: Option<Extension<Delegation>>,
    Json(body): Json<Target>,
) -> Result<(HeaderMap, Json<Launch>), Failure> {
    if via.is_some() {
        return Err(denied());
    }
    let store = state.auth.share_devices.ok_or_else(denied)?;
    let member = identity.device_id.ok_or_else(denied)?;
    let launch = store
        .launch_server(&member, &body.peer)
        .map_err(|_| denied())?;
    Ok((no_store(), Json(launch)))
}
fn no_store() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("cache-control", "no-store".parse().unwrap());
    headers
}

// These are machine-to-machine routes. Each requires its own single-use
// enrollment secret or peer key, never a device credential or CLI token.
pub(crate) fn pairing() -> Router<AppState> {
    Router::new()
        .route("/api/share-groups/enroll", post(enroll))
        .route("/api/share-groups/verify", post(verify))
        .route("/api/share-groups/depart", post(depart))
        .layer(DefaultBodyLimit::max(4096))
}

async fn enroll(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Json(body): Json<Enrollment>,
) -> Result<(HeaderMap, Json<Link>), Failure> {
    let url = url::Url::parse(&body.origin).map_err(|_| denied())?;
    if url.host_str() != Some(remote.ip().to_string().as_str()) {
        return Err(denied());
    }
    let store = state.auth.share_devices.ok_or_else(denied)?;
    let link = store.enroll(body).map_err(|_| denied())?;
    Ok((no_store(), Json(link)))
}

fn peer_key(headers: &HeaderMap) -> Result<&str, Failure> {
    headers
        .get("x-meridian-peer")
        .and_then(|v| v.to_str().ok())
        .filter(|v| hex(v, 64))
        .ok_or_else(denied)
}

#[derive(Deserialize)]
struct Check {
    token: String,
}
async fn verify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Check>,
) -> Result<(HeaderMap, Json<Verified>), Failure> {
    let store = state.auth.share_devices.ok_or_else(denied)?;
    Ok((
        no_store(),
        Json(
            store
                .verify_grant(&body.token, peer_key(&headers)?)
                .ok_or_else(denied)?,
        ),
    ))
}

async fn depart(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Target>,
) -> Result<StatusCode, Failure> {
    let store = state.auth.share_devices.ok_or_else(denied)?;
    store
        .detach_server(&body.peer, Some(peer_key(&headers)?))
        .map_err(|_| denied())?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Clone)]
pub(crate) struct Watch(pub String);
