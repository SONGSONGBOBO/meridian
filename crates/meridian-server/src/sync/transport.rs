//! Duplex desktop sync over a single LAN POST path. The first request and
//! response complete an empty Noise NNpsk0 handshake. Exactly one encrypted
//! application exchange follows on that fresh channel. Only the public peer id
//! or the public Noise channel binding appears in HTTP headers.
mod client;
mod keys;
mod sessions;
mod wire;

pub(super) use keys::retire_inactive;

#[cfg(test)]
mod tests;

use crate::http::AppState;
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{ConnectInfo, Request, State},
    http::{
        header::{CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, ORIGIN},
        HeaderMap, StatusCode,
    },
    response::{IntoResponse, Response},
    routing::post,
    Extension, Router,
};
use keys::{topology, Credentials, Lease};
use meridian_core::{platform::share::ShareDeviceStore, AppService};
use serde_json::Value;
use sessions::{Listener, Session, Transfer};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use wire::{Command, Reply};

const PATH: &str = "/api/share-groups/sync/exchange";
const MEDIA_TYPE: &str = "application/octet-stream";
const PEER: &str = "x-meridian-sync-peer";
const SESSION: &str = "x-meridian-sync-session";
const DENIED: &str = "同步配对无效、已撤销或工作区已更改，请重新配对";
const TOO_LARGE: &str = "单次同步内容过大，请分批同步";
const FORBIDDEN: StatusCode = StatusCode::FORBIDDEN;
const BUSY: StatusCode = StatusCode::TOO_MANY_REQUESTS;

/// Only the fact that something changed travels in this direction. The
/// receiving computer decides whether to pull. Periodic catch-up covers any
/// missed notices, including those sent while a computer was switched off.
pub(super) fn start_notifications(
    svc: &AppService,
    store: &Arc<ShareDeviceStore>,
    stop: tokio_util::sync::CancellationToken,
) {
    use futures_util::StreamExt;
    use tokio::sync::broadcast::error::{RecvError, TryRecvError};
    let svc = svc.clone();
    let store = store.clone();
    let mut changes = svc.group_sync().subscribe();
    let closing = svc.vision_shutdown();
    tokio::spawn(async move {
        let work = async {
            loop {
                let first = match changes.recv().await {
                    Ok(id) => id,
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                };
                let mut groups = std::collections::HashSet::from([first]);
                tokio::time::sleep(Duration::from_millis(240)).await;
                loop {
                    match changes.try_recv() {
                        Ok(id) => {
                            groups.insert(id);
                        }
                        Err(TryRecvError::Lagged(_)) => continue,
                        Err(_) => break,
                    }
                }
                let Ok(panel) = store.group_panel(None) else {
                    continue;
                };
                let peers = panel
                    .groups
                    .into_iter()
                    .filter(|g| groups.contains(&g.id))
                    .flat_map(|g| g.servers)
                    .map(|p| p.id)
                    .collect::<Vec<_>>();
                let svc = &svc;
                let store = &store;
                futures_util::stream::iter(peers)
                    .for_each_concurrent(3, |id| async move {
                        let Ok(node) = topology(svc, store, &id) else {
                            return;
                        };
                        if node.host_origin.is_some() {
                            return;
                        }
                        let Ok(Some(keys)) = Credentials::load(svc, store, node).await else {
                            return;
                        };
                        if !keys.lease.binding.is_empty() {
                            let _ = client::exchange(svc, store, &keys, Command::Notify).await;
                        }
                    })
                    .await;
            }
        };
        tokio::select! {_=stop.cancelled()=>{},_=closing.cancelled()=>{},_=work=>{}}
    });
}

pub(super) async fn pair(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
    action: &str,
    code: Option<&str>,
) -> Result<Value, String> {
    keys::manage(svc, store, peer, action, code).await
}

pub(super) async fn paired(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
) -> Result<bool, String> {
    keys::configured(svc, store, peer).await
}

pub(super) async fn call(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
    request: Value,
) -> Result<Value, String> {
    let node = topology(svc, store, peer)?;
    let keys = Credentials::load(svc, store, node)
        .await?
        .filter(|keys| !keys.lease.binding.is_empty())
        .ok_or(DENIED)?;
    client::exchange(svc, store, &keys, Command::Exchange(request)).await
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(PATH, post(receive))
        .layer(Extension(Arc::new(Listener::new())))
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, StatusCode> {
    let mut values = headers.get_all(name).iter();
    let first = values
        .next()
        .map(|v| v.to_str())
        .transpose()
        .map_err(|_| FORBIDDEN)?;
    if values.next().is_some() {
        return Err(FORBIDDEN);
    }
    Ok(first)
}

async fn read(body: Body, limit: usize, seconds: u64) -> Result<Bytes, StatusCode> {
    tokio::time::timeout(Duration::from_secs(seconds), to_bytes(body, limit))
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)
}

async fn receive(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Extension(listener): Extension<Arc<Listener>>,
    req: Request,
) -> Result<Response, StatusCode> {
    let svc = &state.service;
    let store = state.auth.share_devices.as_ref().ok_or(FORBIDDEN)?;
    let (parts, body) = req.into_parts();
    let headers = &parts.headers;
    if !svc.group_sync().online()
        || parts.uri.query().is_some()
        || header(headers, CONTENT_TYPE.as_str())? != Some(MEDIA_TYPE)
        || headers.contains_key(CONTENT_ENCODING)
        || headers.contains_key(ORIGIN)
    {
        return Err(FORBIDDEN);
    }
    let response = match (header(headers, PEER)?, header(headers, SESSION)?) {
        (Some(id), None) => {
            listener.admit(remote.ip())?;
            let _permit = listener.handshakes.try_acquire().map_err(|_| BUSY)?;
            let node = topology(svc, store, id).map_err(|_| FORBIDDEN)?;
            let origin = url::Url::parse(node.host_origin.as_ref().unwrap_or(&node.origin))
                .map_err(|_| FORBIDDEN)?;
            if origin.host_str() != Some(remote.ip().to_string().as_str()) {
                return Err(FORBIDDEN);
            }
            let msg = read(body, wire::HELLO, 5).await?;
            let keys = Credentials::load(svc, store, node)
                .await
                .map_err(|_| FORBIDDEN)?
                .ok_or(FORBIDDEN)?;
            let (channel, reply) = wire::respond(&keys, &msg).map_err(|_| FORBIDDEN)?;
            keys.lease
                .current(svc, store)
                .await
                .map_err(|_| FORBIDDEN)?;
            listener.insert(remote.ip(), &msg, keys.lease, channel)?;
            Body::from(reply)
        }
        (None, Some(id)) if id.len() == 64 => {
            let session = listener.take(remote.ip(), id)?;
            let permit = listener
                .transfers
                .clone()
                .try_acquire_owned()
                .map_err(|_| BUSY)?;
            session
                .lease
                .current(svc, store)
                .await
                .map_err(|_| FORBIDDEN)?;
            let limit =
                if session.lease.binding.is_empty() || session.lease.peer.host_origin.is_some() {
                    256
                } else {
                    wire::MAX_WIRE
                };
            let bytes = read(body, limit, 60).await?;
            let (data, lease) = process(svc, store, session, bytes)
                .await
                .map_err(|_| FORBIDDEN)?;
            let encrypted = Bytes::from_owner(Transfer {
                data,
                _permit: permit,
            });
            match lease {
                Some(lease) => protected_body(svc.clone(), store.clone(), lease, encrypted),
                None => Body::from(encrypted), // Empty revocation acknowledgement.
            }
        }
        _ => return Err(FORBIDDEN),
    };
    Ok((
        [(CONTENT_TYPE, MEDIA_TYPE), (CACHE_CONTROL, "no-store")],
        response,
    )
        .into_response())
}

/// Revalidate while Hyper pulls the response, including after backpressure.
/// Revocation cannot retract bytes already handed to the socket. It stops
/// subsequent chunks, and the client cannot accept a truncated Noise message.
fn protected_body(
    svc: AppService,
    store: Arc<ShareDeviceStore>,
    lease: Lease,
    bytes: Bytes,
) -> Body {
    let stream = futures_util::stream::try_unfold(
        (svc, store, lease, bytes),
        |(svc, store, lease, mut remaining)| async move {
            if remaining.is_empty() {
                return Ok(None);
            }
            if lease.current(&svc, &store).await.is_err() || !svc.group_sync().online() {
                return Err(std::io::Error::other(DENIED));
            }
            let chunk = remaining.split_to(remaining.len().min(64 * 1024));
            Ok(Some((chunk, (svc, store, lease, remaining))))
        },
    );
    Body::from_stream(stream)
}

async fn process(
    svc: &AppService,
    store: &ShareDeviceStore,
    session: Session,
    body: Bytes,
) -> Result<(Vec<u8>, Option<Lease>), String> {
    if session.expired() {
        return Err(DENIED.into());
    }
    let Session {
        mut lease,
        mut channel,
        ..
    } = session;
    let (mut channel, command) = tokio::task::spawn_blocking(move || {
        channel.open::<Command>(&body).map(|cmd| (channel, cmd))
    })
    .await
    .map_err(|_| DENIED)??;
    lease.current(svc, store).await?;
    if !svc.group_sync().online() {
        return Err(DENIED.into());
    }
    let revoked = matches!(command, Command::Revoke);
    if lease.peer.host_origin.is_some() != matches!(command, Command::Notify) {
        return Err(DENIED.into());
    }
    let reply: Reply = match command {
        Command::Notify if !lease.binding.is_empty() => {
            svc.publish("sync-notify");
            Ok(Value::Null)
        }
        Command::Accept(binding) => {
            lease.activate(svc, &binding).await?;
            lease.binding = binding;
            svc.publish("sync");
            Ok(Value::Null)
        }
        Command::Revoke if !lease.binding.is_empty() => {
            lease.revoke(svc, store).await?;
            svc.publish("sync");
            Ok(Value::Null)
        }
        Command::Exchange(request) if !lease.binding.is_empty() => {
            super::hub::exchange(svc, store, &lease.peer.group, &lease.peer.peer, request)
                .await
                .map_err(|_| ())
        }
        _ => return Err(DENIED.into()),
    };
    let response = tokio::task::spawn_blocking(move || channel.seal(&reply))
        .await
        .map_err(|_| DENIED)??;
    if !revoked {
        lease.current(svc, store).await?;
    }
    if !svc.group_sync().online() {
        return Err(DENIED.into());
    }
    Ok((response, (!revoked).then_some(lease)))
}
