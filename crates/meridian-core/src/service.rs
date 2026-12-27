//! Thin `AppService` facade combining shared platform state and domain modules.

use crate::config::CoreConfig;
use crate::error::CoreError;
use crate::models::ToolsInfo;
use crate::modules::media::duplicates::ProbeCache;
use crate::platform::events::ServerEvent;
use crate::platform::legacy;
use crate::platform::runtime::AppInner;
use crate::platform::{db, tools};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, Notify};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct AppService {
    pub(crate) inner: Arc<AppInner>,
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
        let max_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM parse_items")
                .fetch_one(&pool)
                .await?;
        let max_download_seq: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(queue_seq), 0) FROM download_jobs")
                .fetch_one(&pool)
                .await?;
        let (events, _) = broadcast::channel(256);
        let tool_config = config.clone();
        let parse_settings = crate::platform::settings::load_parse_settings(&pool, &config).await?;
        let inner = AppInner {
            config,
            workspace_id: uuid::Uuid::new_v4().to_string(),
            root,
            remote_roots: std::sync::RwLock::new(remote_roots),
            pool,
            tools: std::sync::RwLock::new(resolved_tools.clone()),
            tool_info: std::sync::RwLock::new(tool_info),
            tool_install_lock: Mutex::new(()),
            events,
            parse_settings: std::sync::RwLock::new(parse_settings),
            parse_notify: Notify::new(),
            download_notify: Notify::new(),
            parse_cancels: Mutex::new(HashMap::new()),
            download_cancels: Mutex::new(HashMap::new()),
            shutdown: CancellationToken::new(),
            workers: Mutex::new(None),
            queue_seq: AtomicI64::new(max_seq),
            download_queue_seq: AtomicI64::new(max_download_seq),
            enqueue_lock: Mutex::new(()),
            download_control: Mutex::new(()),
            start_lock: Mutex::new(()),
            clipboard_config: tokio::sync::RwLock::new(None),
            settings_lock: Mutex::new(()),
            file_mutations: Mutex::new(()),
            uploads: tokio::sync::Semaphore::new(4),
            #[cfg(feature = "books")]
            book_imports: Arc::new(tokio::sync::Semaphore::new(2)),
            library_scan_lock: Mutex::new(()),
            library_scan: tokio::sync::watch::channel(Default::default()).0,
            library_dirty: AtomicBool::new(true),
            probe_cache: ProbeCache::default(),
        };
        let service = Self {
            inner: Arc::new(inner),
        };
        tracing::debug!(
            elapsed_ms = init_started.elapsed().as_millis() as u64,
            "app service ready"
        );
        // Background reads can return cached rows before the first walk. Do not
        // expose paths from a previous launch that no longer belong to this share.
        {
            let mut conn = service.inner.pool.acquire().await?;
            service.prune_unshared_library_roots(&mut conn).await?;
        }
        // Version probing spawns external tools; do it after startup so the
        // window/HTTP server appear immediately, then publish updated info.
        let tools_snapshot = resolved_tools;
        if tools_snapshot.yt_dlp.is_some()
            || tools_snapshot.ffmpeg.is_some()
            || tools_snapshot.ffprobe.is_some()
            || tools_snapshot.lux.is_some()
            || tools_snapshot.you_get.is_some()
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

    pub(crate) fn yt_dlp(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .yt_dlp
            .clone()
    }

    pub(crate) fn ffmpeg(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .ffmpeg
            .clone()
    }

    pub(crate) fn ffprobe(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .ffprobe
            .clone()
    }

    pub(crate) fn lux(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .lux
            .clone()
    }

    pub(crate) fn you_get(&self) -> Option<PathBuf> {
        self.inner
            .tools
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .you_get
            .clone()
    }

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
    pub async fn detect_tools(&self) -> Result<ToolsInfo, CoreError> {
        Ok(self.refresh_tools_info().await)
    }

    /// Download a missing external tool into `<data-dir>/tools/bin` and make it
    /// active immediately without restarting the service.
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

    pub(crate) fn next_queue_seq(&self) -> i64 {
        self.inner.queue_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn next_download_queue_seq(&self) -> i64 {
        self.inner.download_queue_seq.fetch_add(1, Ordering::SeqCst) + 1
    }
}
