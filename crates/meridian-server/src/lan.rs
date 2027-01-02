//! Short-lived credentials owned by one desktop LAN listener. Only the
//! desktop bridge can issue them. They never authenticate ordinary API calls.
use crate::routes::files::stream_open_file;
use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use meridian_core::{
    platform::share::{DeviceAccess, DevicePermissions, ShareDevice, ShareDeviceStore},
    AppService,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

#[cfg(test)]
mod tests;

const PAIR_TTL: Duration = Duration::from_secs(300);
const MAX_PAIR_REQUESTS: usize = 16;
const PAIR_UNAVAILABLE: &str = "申请已过期或已处理，请在接入设备上重新申请";

/// A desktop decision uses an independent id. Neither this id nor the
/// human-readable comparison code can redeem a credential.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairRequest {
    pub id: String,
    pub name: String,
    pub address: IpAddr,
    pub code: String,
    pub expires_in: u64,
}

struct PairRequest {
    id: String,
    name: String,
    address: IpAddr,
    code: String,
    secret: String,
    expires: Instant,
    token: Option<String>,
}

struct PairWindow {
    expires: Instant,
    requests_left: u8,
    polls_left: u8,
}

#[derive(Clone)]
struct FileGrant {
    logical: String,
    path: PathBuf,
    modified: SystemTime,
    len: u64,
    #[cfg(unix)]
    identity: (u64, u64),
    expires: Instant,
}

impl FileGrant {
    fn matches(&self, meta: &std::fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if self.identity != (meta.dev(), meta.ino()) {
                return false;
            }
        }
        meta.is_file() && meta.len() == self.len && meta.modified().ok() == Some(self.modified)
    }
}

#[derive(Default)]
struct Codes {
    pairs: HashMap<String, (String, Instant)>,
    files: HashMap<String, FileGrant>,
    requests: Vec<PairRequest>,
    limits: HashMap<IpAddr, PairWindow>,
    closed: bool,
}

impl Codes {
    // Bound both the listener's queue and its per-peer rate limit state.
    // A burst of new requests must not consume a TV's poll allowance.
    fn pair_window(&mut self, ip: IpAddr) -> Result<&mut PairWindow, StatusCode> {
        if self.closed {
            return Err(StatusCode::GONE);
        }
        let now = Instant::now();
        self.limits.retain(|_, w| w.expires > now);
        if self.limits.len() >= 128 && !self.limits.contains_key(&ip) {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        Ok(self.limits.entry(ip).or_insert(PairWindow {
            expires: now + Duration::from_secs(30),
            requests_left: 5,
            polls_left: 90,
        }))
    }

    fn pending_index(&self, id: &str) -> Result<usize, String> {
        self.requests
            .iter()
            .position(|r| r.id == id && r.token.is_none())
            .ok_or_else(|| PAIR_UNAVAILABLE.to_owned())
    }
}

#[derive(Clone)]
pub struct LanAccess {
    service: AppService,
    devices: Arc<ShareDeviceStore>,
    codes: Arc<Mutex<Codes>>,
}

fn random_code() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

impl LanAccess {
    pub(crate) fn new(service: AppService, devices: Arc<ShareDeviceStore>) -> Self {
        Self {
            service,
            devices,
            codes: Default::default(),
        }
    }

    pub(crate) fn routes(&self) -> Router {
        Router::new()
            .route("/api/pair", post(redeem))
            .route("/api/pair/request", post(request_pair))
            .route("/api/pair/poll", post(poll_pair))
            .route("/s/{code}", get(download))
            .layer(DefaultBodyLimit::max(1024))
            .with_state(self.clone())
    }

    fn codes(&self) -> std::sync::MutexGuard<'_, Codes> {
        let mut guard = self.codes.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        guard.pairs.retain(|_, (_, until)| *until > now);
        guard.files.retain(|_, grant| grant.expires > now);
        guard.requests.retain(|r| r.expires > now);
        guard
    }

    pub(crate) fn clear(&self) {
        // Existing keep-alive connections can outlive a listener being stopped.
        *self.codes() = Codes {
            closed: true,
            ..Codes::default()
        };
    }

    pub fn pending_pair_requests(&self) -> Vec<PendingPairRequest> {
        let codes = self.codes();
        let now = Instant::now();
        codes
            .requests
            .iter()
            .filter(|r| r.token.is_none())
            .map(|r| PendingPairRequest {
                id: r.id.clone(),
                name: r.name.clone(),
                address: r.address,
                code: r.code.clone(),
                expires_in: r
                    .expires
                    .saturating_duration_since(now)
                    .as_secs_f64()
                    .ceil() as u64,
            })
            .collect()
    }

    pub fn approve_pair_request(&self, id: &str) -> Result<ShareDevice, String> {
        self.approve_pair_with_access(id, DevicePermissions::default(), None)
    }

    pub fn approve_pair_with_access(
        &self,
        id: &str,
        permissions: DevicePermissions,
        group_id: Option<&str>,
    ) -> Result<ShareDevice, String> {
        self.approve_pair_with_policy(id, permissions, group_id, DeviceAccess::Shared)
    }

    pub fn approve_pair_with_policy(
        &self,
        id: &str,
        permissions: DevicePermissions,
        group_id: Option<&str>,
        access: DeviceAccess,
    ) -> Result<ShareDevice, String> {
        // Serialize the decision with expiry, rejection, polling and shutdown.
        // A failed database write leaves the request pending for a retry.
        let mut codes = self.codes();
        let index = codes.pending_index(id)?;
        let request = &mut codes.requests[index];
        let device =
            self.devices
                .create_with_policy(Some(&request.name), permissions, group_id, access)?;
        request.token = Some(device.token.clone());
        Ok(device)
    }

    pub fn reject_pair_request(&self, id: &str) -> Result<(), String> {
        let mut codes = self.codes();
        let index = codes.pending_index(id)?;
        codes.requests.remove(index);
        Ok(())
    }

    pub fn pairing_code(&self, device: &str) -> Result<String, String> {
        let token = self
            .devices
            .list()
            .into_iter()
            .find(|d| d.id == device)
            .ok_or("设备已移除")?
            .token;
        let mut codes = self.codes();
        codes.pairs.retain(|_, (existing, _)| existing != &token);
        let code = random_code();
        codes
            .pairs
            .insert(code.clone(), (token, Instant::now() + PAIR_TTL));
        Ok(code)
    }

    pub async fn share(&self, workspace: &str, path: &str) -> Result<String, String> {
        if self.service.workspace_id() != workspace {
            return Err("工作区已更改，请刷新后重试".into());
        }
        let (logical, path) = self
            .service
            .resolve_share_file(path)
            .await
            .map_err(|_| "只能分享共享目录中的普通文件")?;
        let meta = tokio::fs::metadata(&path).await.map_err(|_| "文件不可用")?;
        let mut codes = self.codes();
        // Reissuing for the same file invalidates all prior links.
        codes.files.retain(|_, grant| grant.path != path);
        if codes.files.len() >= 128 {
            return Err("临时链接过多，请稍后再试".into());
        }
        let code = format!("mf1.{}", random_code());
        codes.files.insert(
            code.clone(),
            FileGrant {
                logical,
                path,
                modified: meta.modified().map_err(|_| "无法确认文件版本")?,
                len: meta.len(),
                #[cfg(unix)]
                identity: {
                    use std::os::unix::fs::MetadataExt;
                    (meta.dev(), meta.ino())
                },
                expires: Instant::now() + Duration::from_secs(600),
            },
        );
        Ok(code)
    }

    pub fn revoke(&self, code: &str) {
        self.codes().files.remove(code);
    }
}

#[derive(Deserialize)]
struct RequestPair {
    name: String,
}

async fn request_pair(
    State(state): State<LanAccess>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Json(request): Json<RequestPair>,
) -> Result<Response, StatusCode> {
    let mut codes = state.codes();
    let window = codes.pair_window(remote.ip())?;
    if window.requests_left == 0 {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    window.requests_left -= 1;
    if codes.requests.len() >= MAX_PAIR_REQUESTS {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    // Keep an untrusted display name on one line and match the device store's limit.
    let name: String = request.name.trim().chars().take(48).collect();
    let name = name.trim();
    if name.is_empty()
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let code = loop {
        let code = format!("{:06}", Uuid::new_v4().as_u128() % 1_000_000);
        if !codes.requests.iter().any(|r| r.code == code) {
            break code;
        }
    };
    let secret = random_code();
    let result = json!({"code":code,"secret":secret,"expiresIn":PAIR_TTL.as_secs()});
    codes.requests.push(PairRequest {
        id: Uuid::new_v4().simple().to_string(),
        name: name.to_owned(),
        address: remote.ip(),
        code,
        secret,
        expires: Instant::now() + PAIR_TTL,
        token: None,
    });
    drop(codes);
    // Wake the local desktop without exposing the challenge, device or secret.
    state.service.publish("pair-request");
    Ok(([("cache-control", "no-store")], Json(result)).into_response())
}

#[derive(Deserialize)]
struct PollPair {
    secret: String,
}

async fn poll_pair(
    State(state): State<LanAccess>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Json(poll): Json<PollPair>,
) -> Result<Response, StatusCode> {
    let mut codes = state.codes();
    let window = codes.pair_window(remote.ip())?;
    if window.polls_left == 0 {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    window.polls_left -= 1;
    let index = codes
        .requests
        .iter()
        .position(|r| r.secret == poll.secret)
        .ok_or(StatusCode::GONE)?;
    if codes.requests[index].token.is_none() {
        return Ok((
            StatusCode::ACCEPTED,
            [("cache-control", "no-store")],
            Json(json!({"status":"pending"})),
        )
            .into_response());
    }
    let token = codes.requests.remove(index).token.ok_or(StatusCode::GONE)?;
    drop(codes);
    redeem_token(&state, token)
}

#[derive(Deserialize)]
struct Pair {
    code: String,
}

async fn redeem(
    State(state): State<LanAccess>,
    Json(pair): Json<Pair>,
) -> Result<Response, StatusCode> {
    let (token, _) = state
        .codes()
        .pairs
        .remove(&pair.code)
        .ok_or(StatusCode::GONE)?;
    redeem_token(&state, token)
}

fn redeem_token(state: &LanAccess, token: String) -> Result<Response, StatusCode> {
    // Rotating or revoking a device also invalidates any unredeemed code.
    state
        .devices
        .validate_and_touch_device(&token)
        .ok_or(StatusCode::GONE)?;
    Ok((
        [("cache-control", "no-store")],
        Json(json!({"token":token})),
    )
        .into_response())
}

async fn download(
    State(state): State<LanAccess>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let gone = StatusCode::NOT_FOUND;
    let grant = state.codes().files.get(&code).cloned().ok_or(gone)?;
    let (_, path) = state
        .service
        .resolve_file_for_read(&grant.logical)
        .await
        .map_err(|_| gone)?;
    if path != grant.path {
        return Err(gone);
    }
    let file = tokio::fs::File::open(&path).await.map_err(|_| gone)?;
    if !grant.matches(&file.metadata().await.map_err(|_| gone)?)
        || !state.codes().files.contains_key(&code)
    {
        return Err(gone);
    }
    let name = path.file_name().ok_or(gone)?.to_string_lossy().into_owned();
    let mut response = stream_open_file(file, name, "application/octet-stream", false, headers)
        .await
        .map_err(|_| gone)?;
    response
        .headers_mut()
        .insert("cache-control", "private, no-store".parse().unwrap());
    response
        .headers_mut()
        .insert("referrer-policy", "no-referrer".parse().unwrap());
    Ok(response)
}
