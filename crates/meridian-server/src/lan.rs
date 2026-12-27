//! Short-lived credentials owned by one desktop LAN listener. Only the
//! desktop bridge can issue them. They never authenticate ordinary API calls.
use crate::routes::files::stream_open_file;
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use meridian_core::{platform::share::ShareDeviceStore, AppService};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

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
            .route("/s/{code}", get(download))
            .layer(DefaultBodyLimit::max(1024))
            .with_state(self.clone())
    }

    fn codes(&self) -> std::sync::MutexGuard<'_, Codes> {
        let mut guard = self.codes.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        guard.pairs.retain(|_, (_, until)| *until > now);
        guard.files.retain(|_, grant| grant.expires > now);
        guard
    }

    pub(crate) fn clear(&self) {
        *self.codes() = Codes::default();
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
        codes.pairs.insert(
            code.clone(),
            (token, Instant::now() + Duration::from_secs(300)),
        );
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
