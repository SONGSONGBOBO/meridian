//! Standalone Meridian Vision HTTP server without the shared-root service or SQLite.

use crate::{
    assets::static_handler,
    http::should_compress,
    middleware::{
        cors_layer, inject_access_scope, require_token, standalone_workspace_precondition,
        AuthState,
    },
    vision::{router as vision_router, Vision, VisionState},
};
use anyhow::{bail, Context};
use axum::{
    extract::{FromRef, State},
    middleware::from_fn_with_state,
    routing::get,
    Json, Router,
};
use meridian_core::models::AccessScope;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::compression::CompressionLayer;
use uuid::Uuid;

const STANDALONE_DATA_DIR_NAME: &str = "com.meridian.vision";
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

pub struct VisionServer {
    pub base_url: String,
    shutdown: CancellationToken,
    join: Option<tokio::task::JoinHandle<()>>,
}

impl VisionServer {
    pub async fn shutdown(mut self) {
        self.shutdown.cancel();
        if let Some(mut join) = self.join.take() {
            if tokio::time::timeout(SHUTDOWN_TIMEOUT, &mut join)
                .await
                .is_err()
            {
                join.abort();
                let _ = join.await;
            }
        }
    }
}

impl Drop for VisionServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

#[derive(Clone)]
struct StandaloneState {
    workspace_id: String,
    vision: VisionState,
    token_required: bool,
    port: u16,
}

impl FromRef<StandaloneState> for VisionState {
    fn from_ref(state: &StandaloneState) -> Self {
        state.vision.clone()
    }
}

/// Start the loopback-only standalone Vision server.
pub async fn spawn(
    data_dir: PathBuf,
    port: u16,
    token: Option<String>,
    cors_origins: Vec<String>,
) -> anyhow::Result<VisionServer> {
    let token = token.filter(|value| !value.trim().is_empty());
    let data_dir = prepare_data_dir(&data_dir)?;
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("无法监听 127.0.0.1:{port}"))?;
    let actual_port = listener.local_addr()?.port();
    let base_url = format!("http://127.0.0.1:{actual_port}");
    let workspace_id = Uuid::new_v4().to_string();
    let token_required = token.is_some();
    let shutdown = CancellationToken::new();
    let state = StandaloneState {
        workspace_id: workspace_id.clone(),
        vision: VisionState::new(Vision::for_standalone(&data_dir), shutdown.clone()),
        token_required,
        port: actual_port,
    };
    let auth = AuthState {
        token,
        share_devices: None,
    };
    let app = build_app(state, auth, workspace_id, cors_origins);
    let serve_shutdown = shutdown.clone();
    let join = tokio::spawn(async move {
        let result = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                serve_shutdown.cancelled().await;
            })
            .await;
        if let Err(error) = result {
            tracing::error!(%error, "Meridian Vision HTTP server stopped unexpectedly");
        }
    });
    Ok(VisionServer {
        base_url,
        shutdown,
        join: Some(join),
    })
}

/// Resolve the isolated standalone Vision data directory.
pub fn default_data_dir() -> PathBuf {
    if let Some(explicit) =
        std::env::var_os("MERIDIAN_VISION_DATA_DIR").filter(|value| !value.is_empty())
    {
        return PathBuf::from(explicit);
    }
    platform_default_data_dir()
        .unwrap_or_else(|| std::env::temp_dir().join(STANDALONE_DATA_DIR_NAME))
}

fn platform_default_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|value| !value.is_empty()) {
            return Some(PathBuf::from(appdata).join(STANDALONE_DATA_DIR_NAME));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
            return Some(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join(STANDALONE_DATA_DIR_NAME),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|value| !value.is_empty()) {
            return Some(PathBuf::from(xdg).join(STANDALONE_DATA_DIR_NAME));
        }
        if let Some(home) = std::env::var_os("HOME").filter(|value| !value.is_empty()) {
            return Some(
                PathBuf::from(home)
                    .join(".local")
                    .join("share")
                    .join(STANDALONE_DATA_DIR_NAME),
            );
        }
    }
    None
}

fn prepare_data_dir(raw: &Path) -> anyhow::Result<PathBuf> {
    if raw.as_os_str().is_empty() {
        bail!("Meridian Vision 数据目录不能为空");
    }
    fs::create_dir_all(raw).context("无法创建 Meridian Vision 数据目录")?;
    let data_dir = fs::canonicalize(raw).context("无法解析 Meridian Vision 数据目录")?;
    ensure_plain_dir(&data_dir, "Meridian Vision 数据目录")?;
    ensure_plain_dir(&data_dir.join("vision-v1"), "Meridian Vision 存储目录")?;
    Ok(data_dir)
}

fn ensure_plain_dir(path: &Path, label: &str) -> anyhow::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                bail!("{label}不能是链接、重解析点或普通文件");
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(error).with_context(|| format!("无法创建{label}"));
                }
            }
            let metadata =
                fs::symlink_metadata(path).with_context(|| format!("无法检查{label}"))?;
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                bail!("{label}不能是链接、重解析点或普通文件");
            }
            Ok(())
        }
        Err(error) => Err(error).with_context(|| format!("无法检查{label}")),
    }
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn build_app(
    state: StandaloneState,
    auth: AuthState,
    workspace_id: String,
    cors_origins: Vec<String>,
) -> Router {
    let api = Router::new()
        .route("/api/health", get(health))
        .route("/api/system", get(system))
        .merge(vision_router::<StandaloneState>())
        .layer(from_fn_with_state(
            workspace_id,
            standalone_workspace_precondition,
        ))
        .layer(from_fn_with_state(auth, require_token))
        .layer(from_fn_with_state(
            Some(AccessScope::Local),
            inject_access_scope,
        ));
    Router::new()
        .merge(api)
        .fallback(static_handler)
        .layer(cors_layer(cors_origins))
        .layer(
            CompressionLayer::new()
                .gzip(true)
                .br(true)
                .compress_when(should_compress),
        )
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "name": "Meridian Vision",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn system(State(state): State<StandaloneState>) -> Json<Value> {
    Json(json!({
        "workspaceId": state.workspace_id,
        "name": "Meridian Vision",
        "visionEnabled": true,
        "visionStandalone": true,
        "localAccess": true,
        "platform": std::env::consts::OS,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
        "server": {
            "host": "127.0.0.1",
            "port": state.port,
            "lanUrls": [],
            "tokenRequired": state.token_required,
        }
    }))
}
