use super::{
    wire::{self, Command, Reply},
    Credentials, DENIED, MEDIA_TYPE, PATH, PEER, SESSION, TOO_LARGE,
};
use meridian_core::{
    platform::share::{groups::lan_origin, ShareDeviceStore},
    AppService,
};
use reqwest::{
    header::{CONTENT_ENCODING, CONTENT_TYPE},
    Client, StatusCode,
};
use serde_json::Value;
use std::{sync::OnceLock, time::Duration};

const OFFLINE: &str = "无法连接组主机，请检查局域网共享和配对状态";

fn client() -> Result<&'static Client, String> {
    static LOCAL: OnceLock<Result<Client, String>> = OnceLock::new();
    LOCAL
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .no_gzip()
                .no_brotli()
                .no_zstd()
                .no_deflate()
                .connect_timeout(Duration::from_secs(3))
                .build()
                .map_err(|_| OFFLINE.into())
        })
        .as_ref()
        .map_err(Clone::clone)
}

pub(super) async fn post(
    origin: &str,
    header: &'static str,
    id: &str,
    body: Vec<u8>,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    // Revalidate at the send boundary. Even a corrupted local record cannot
    // introduce DNS resolution, userinfo, URL parameters or a callback path.
    if lan_origin(origin).as_deref() != Ok(origin) {
        return Err(DENIED.into());
    }
    let mut response = client()?
        .post(format!("{origin}{PATH}"))
        .header(CONTENT_TYPE, MEDIA_TYPE)
        .header(header, id)
        .timeout(timeout)
        .body(body)
        .send()
        .await
        .map_err(|_| OFFLINE)?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err("同步请求过于频繁，请稍后再试".into());
    }
    if response.status() != StatusCode::OK
        || response
            .headers()
            .get(CONTENT_TYPE)
            .is_none_or(|v| v != MEDIA_TYPE)
        || response.headers().contains_key(CONTENT_ENCODING)
    {
        return Err(DENIED.into());
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| OFFLINE)? {
        if chunk.len() > limit - bytes.len() {
            return Err(TOO_LARGE.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(super) async fn exchange(
    svc: &AppService,
    store: &ShareDeviceStore,
    keys: &Credentials,
    cmd: Command,
) -> Result<Value, String> {
    let lease = &keys.lease;
    let notify = matches!(cmd, Command::Notify);
    let origin = match (notify, lease.peer.host_origin.as_deref()) {
        (true, None) if !lease.binding.is_empty() => lease.peer.origin.as_str(),
        (false, Some(host)) => host,
        _ => return Err(DENIED.into()),
    };
    let data = matches!(cmd, Command::Exchange(_));
    static OUTBOUND: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _permit = if data {
        Some(
            tokio::time::timeout(Duration::from_secs(3), OUTBOUND.acquire())
                .await
                .map_err(|_| "本机正在同步，请稍后再试")?
                .map_err(|_| OFFLINE)?,
        )
    } else {
        None
    };
    let check = || async {
        if !svc.group_sync().online() {
            return Err(OFFLINE.into());
        }
        if data || notify {
            lease.current(svc, store).await
        } else {
            // The local key is not yet saved on acceptance, and is already
            // deleted on revocation. Still pin the same enrollment and origin.
            lease.member(svc, store)
        }
    };
    check().await?;
    let (handshake, hello) = if notify {
        wire::start_notification(keys)?
    } else {
        wire::start(keys)?
    };
    let remote = post(
        origin,
        PEER,
        &lease.peer.peer,
        hello,
        wire::HELLO,
        Duration::from_secs(5),
    )
    .await?;
    let mut channel = wire::finish(handshake, &remote)?;
    let (mut channel, body) =
        tokio::task::spawn_blocking(move || channel.seal(&cmd).map(|body| (channel, body)))
            .await
            .map_err(|_| DENIED)??;
    check().await?;
    let (limit, seconds) = if data { (wire::MAX_WIRE, 90) } else { (256, 5) };
    let response = post(
        origin,
        SESSION,
        &channel.id,
        body,
        limit,
        Duration::from_secs(seconds),
    )
    .await?;
    // A local revoke can overlap the wait for a remote response. Do not
    // decrypt or deserialize it after the local grant has been invalidated.
    check().await?;
    let reply = tokio::task::spawn_blocking(move || channel.open::<Reply>(&response))
        .await
        .map_err(|_| DENIED)??;
    check().await?;
    reply.map_err(|_| "组主机未完成同步，请检查权限、内容及版本".into())
}
