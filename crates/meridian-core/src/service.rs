//! Thin `AppService` facade combining shared platform state and domain modules.

use crate::config::CoreConfig;
use crate::error::CoreError;
#[cfg(feature = "downloads")]
use crate::models::ToolsInfo;
#[cfg(feature = "downloads")]
use crate::modules::media::duplicates::ProbeCache;
#[cfg(feature = "downloads")]
use crate::platform::events::ServerEvent;
#[cfg(any(feature = "downloads", feature = "library"))]
use crate::platform::legacy;
use crate::platform::runtime::AppInner;
use crate::platform::{db, tools};
use sqlx::SqlitePool;
#[cfg(feature = "downloads")]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(feature = "downloads")]
use std::sync::atomic::AtomicI64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(feature = "downloads")]
use tokio::sync::Notify;
use tokio::sync::{broadcast, Mutex};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct AppService {
    pub(crate) inner: Arc<AppInner>,
    pub(crate) directory_roots: Option<Arc<Vec<crate::modules::files::access::RemoteRoot>>>,
}

impl AppService {
    pub async fn new(config: CoreConfig) -> Result<Self, CoreError> {
        let init_started = std::time::Instant::now();
        std::fs::create_dir_all(&config.root_dir)?;
        let root = std::fs::canonicalize(&config.root_dir)?;
        if !root.is_dir() {
            return Err(CoreError::bad_request("共享路径必须是目录"));
        }
        tokio::fs::create_dir_all(&config.data_dir).await?;
        let data_dir = std::fs::canonicalize(&config.data_dir)?;
        if data_dir.starts_with(&root) {
            return Err(CoreError::bad_request(
                "数据目录不能位于共享根目录内，否则 SQLite 元数据会出现在文件浏览器中；请用 --data-dir 指定共享空间之外的独立目录",
            ));
        }
        let mut config = config;
        config.root_dir = root.clone();
        config.data_dir = data_dir;
        #[cfg(feature = "downloads")]
        let _ = std::fs::create_dir_all(tools::yt_dlp_plugins_dir(&config.data_dir));
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "core paths resolved"
        );
        let pool = db::connect(&config).await?;
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "database ready"
        );
        #[cfg(any(feature = "downloads", feature = "library"))]
        match legacy::maybe_auto_import_legacy(&pool, &config).await {
            Ok(Some(summary)) => tracing::info!(
                videos = summary.videos,
                parse_items = summary.parse_items,
                download_history = summary.download_history,
                file_links = summary.file_links,
                "legacy lan-files data imported"
            ),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "legacy lan-files import skipped"),
        }
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "legacy import checked"
        );
        let resolved_tools = tools::resolve_tools(&config).await;
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "tools resolved"
        );
        let tool_info = tools::quick_tool_infos(&resolved_tools, &config);
        let remote_roots =
            crate::modules::files::access::load_remote_roots(&pool, &config.data_dir, &root)
                .await?;
        #[cfg(feature = "downloads")]
        let max_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM parse_items")
                .fetch_one(&pool)
                .await?;
        #[cfg(feature = "downloads")]
        let max_download_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM download_jobs")
                .fetch_one(&pool)
                .await?;
        let (events, _) = broadcast::channel(256);
        #[cfg(feature = "downloads")]
        let tool_config = config.clone();
        let parse_settings = if cfg!(feature = "downloads") {
            crate::platform::settings::load_parse_settings(&pool, &config).await?
        } else {
            Default::default()
        };
        #[cfg(feature = "library")]
        let media_bootstrap = crate::modules::media::sources::bootstrap(&pool, &root).await?;
        #[cfg(feature = "library")]
        let (media_control, media_scan, library_dirty) = (
            media_bootstrap.control,
            media_bootstrap.scan,
            media_bootstrap.dirty,
        );
        #[cfg(not(feature = "library"))]
        let library_dirty = true;
        let inner = AppInner {
            config,
            workspace_id: uuid::Uuid::new_v4().to_string(),
            group_sync: Default::default(),
            root,
            remote_roots: std::sync::RwLock::new(remote_roots),
            pool,
            tools: std::sync::RwLock::new(resolved_tools.clone()),
            tool_info: std::sync::RwLock::new(tool_info),
            #[cfg(feature = "downloads")]
            tool_install_lock: Mutex::new(()),
            events,
            parse_settings: std::sync::RwLock::new(parse_settings),
            #[cfg(feature = "downloads")]
            parse_notify: Notify::new(),
            #[cfg(feature = "downloads")]
            download_notify: Notify::new(),
            #[cfg(feature = "downloads")]
            parse_cancels: Mutex::new(HashMap::new()),
            #[cfg(feature = "downloads")]
            download_cancels: Mutex::new(HashMap::new()),
            shutdown: CancellationToken::new(),
            workers: Mutex::new(None),
            #[cfg(feature = "downloads")]
            queue_seq: AtomicI64::new(max_seq),
            #[cfg(feature = "downloads")]
            download_queue_seq: AtomicI64::new(max_download_seq),
            #[cfg(feature = "downloads")]
            enqueue_lock: Mutex::new(()),
            #[cfg(feature = "downloads")]
            download_control: Mutex::new(()),
            #[cfg(feature = "downloads")]
            start_lock: Mutex::new(()),
            #[cfg(feature = "clipboard")]
            clipboard_config: tokio::sync::RwLock::new(None),
            settings_lock: Mutex::new(()),
            file_mutations: Mutex::new(()),
            browse: Default::default(),
            file_index: crate::modules::files::find::FileIndexState::default(),
            upload_sessions: Default::default(),
            uploads: std::sync::Arc::new(tokio::sync::Semaphore::new(4)),
            #[cfg(feature = "books")]
            book_imports: Arc::new(tokio::sync::Semaphore::new(2)),
            #[cfg(feature = "books")]
            book_sources: Default::default(),
            library_scan_lock: Mutex::new(()),
            library_dirty: AtomicBool::new(library_dirty),
            #[cfg(feature = "library")]
            library_scan: tokio::sync::watch::channel(media_scan).0,
            #[cfg(feature = "library")]
            media: media_control,
            #[cfg(feature = "downloads")]
            probe_cache: ProbeCache::default(),
        };
        let service = Self {
            inner: Arc::new(inner),
            directory_roots: None,
        };
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "app service ready"
        );
        // Background reads can return cached rows before the first walk. Do not
        // expose paths from a previous launch that no longer belong to this share.
        #[cfg(feature = "library")]
        {
            let mut conn = service.inner.pool.acquire().await?;
            service.prune_unshared_library_roots(&mut conn).await?;
        }
        // Version probing spawns external tools; do it after startup so the
        // window/HTTP server appear immediately, then publish updated info.
        #[cfg(feature = "downloads")]
        let tools_snapshot = resolved_tools;
        #[cfg(feature = "downloads")]
        if tools_snapshot.yt_dlp.is_some()
            || tools_snapshot.ffmpeg.is_some()
            || tools_snapshot.ffprobe.is_some()
            || tools_snapshot.lux.is_some()
            || tools_snapshot.you_get.is_some()
            || tools_snapshot.phantom_js.is_some()
        {
            let weak = Arc::downgrade(&service.inner);
            tokio::spawn(async move {
                let info = tools::tool_infos(&tools_snapshot, &tool_config).await;
                if let Some(inner) = weak.upgrade() {
                    if let Ok(mut guard) = inner.tool_info.write() {
                        *guard = info;
                    }
                    let _ = inner.events.send(ServerEvent {
                        kind: "settings".to_string(),
                        at: crate::models::now_ms(),
                    });
                }
            });
        }
        Ok(service)
    }

    pub(crate) async fn mark_library_scan_stale(&self) -> Result<(), CoreError> {
        self.inner.library_dirty.store(true, Ordering::Release);
        Ok(())
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.inner.pool
    }

    /// Opaque per-runtime identifier. Never reuse a stale confirmation on another root.
    pub fn workspace_id(&self) -> &str {
        &self.inner.workspace_id
    }

    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    /// Private application data root, guaranteed to be outside the shared root.
    pub fn data_dir(&self) -> &Path {
        &self.inner.config.data_dir
    }

    /// Shared cancellation token for stopping background work on shutdown.
    pub fn vision_shutdown(&self) -> CancellationToken {
        self.inner.shutdown.clone()
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn yt_dlp(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .yt_dlp
            .clone()
    }

    /// Resolved host tool, shared by media jobs and the optional live TV gateway.
    pub fn ffmpeg(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .ffmpeg
            .clone()
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn ffprobe(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .ffprobe
            .clone()
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn lux(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .lux
            .clone()
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn you_get(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .you_get
            .clone()
    }

    #[cfg(feature = "downloads")]
    async fn refresh_tools_info(&self) -> ToolsInfo {
        let resolved = tools::resolve_tools(&self.inner.config).await;
        let info = tools::tool_infos(&resolved, &self.inner.config).await;
        *self
            .inner
            .tools
            .write()
            .unwrap_or_else(|error| error.into_inner()) = resolved;
        *self
            .inner
            .tool_info
            .write()
            .unwrap_or_else(|error| error.into_inner()) = info.clone();
        self.publish("settings");
        info
    }

    /// Re-scan configured paths, managed tool dir, common install locations
    /// and PATH, then re-probe versions. Used by the settings page.
    #[cfg(feature = "downloads")]
    pub async fn detect_tools(&self) -> Result<ToolsInfo, CoreError> {
        Ok(self.refresh_tools_info().await)
    }

    /// Download a missing external tool into `<data-dir>/tools/bin` and make it
    /// active immediately without restarting the service.
    #[cfg(feature = "downloads")]
    pub async fn install_tool(&self, tool: &str) -> Result<ToolsInfo, CoreError> {
        let _guard = self.inner.tool_install_lock.lock().await;
        let normalized = tool.trim().to_ascii_lowercase();
        if !matches!(
            normalized.as_str(),
            "yt-dlp" | "ytdlp" | "ffmpeg" | "ffprobe" | "ffmpeg+ffprobe"
        ) {
            return Err(CoreError::bad_request(format!("不支持下载该工具：{tool}")));
        }
        let already_available = {
            let guard = self
                .inner
                .tools
                .read()
                .unwrap_or_else(|error| error.into_inner());
            match normalized.as_str() {
                "yt-dlp" | "ytdlp" => guard
                    .yt_dlp
                    .as_ref()
                    .map(|path| path.is_file())
                    .unwrap_or(false),
                _ => {
                    guard
                        .ffmpeg
                        .as_ref()
                        .map(|path| path.is_file())
                        .unwrap_or(false)
                        && guard
                            .ffprobe
                            .as_ref()
                            .map(|path| path.is_file())
                            .unwrap_or(false)
                }
            }
        };
        if !already_available {
            tools::install_managed_tool(&self.inner.config.data_dir, &normalized)
                .await
                .map_err(CoreError::bad_request)?;
        }
        Ok(self.refresh_tools_info().await)
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn next_queue_seq(&self) -> i64 {
        self.inner.queue_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    #[cfg(feature = "downloads")]
    pub(crate) fn next_download_queue_seq(&self) -> i64 {
        self.inner.download_queue_seq.fetch_add(1, Ordering::SeqCst) + 1
    }
}
