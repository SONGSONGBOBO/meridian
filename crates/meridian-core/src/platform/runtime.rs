//! Shared runtime state behind `AppService`.

use crate::config::CoreConfig;
use crate::models::ToolsInfo;
use crate::modules::files::access::RemoteRoot;
#[cfg(feature = "downloads")]
use crate::modules::media::duplicates::ProbeCache;
use crate::platform::events::ServerEvent;
use crate::platform::tools::ResolvedTools;
use sqlx::SqlitePool;
#[cfg(feature = "downloads")]
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
#[cfg(feature = "downloads")]
use std::sync::atomic::AtomicI64;
#[cfg(feature = "downloads")]
use tokio::sync::Notify;
use tokio::sync::{broadcast, Mutex};
use tokio_util::sync::CancellationToken;

pub(crate) struct AppInner {
    pub(crate) config: CoreConfig,
    pub(crate) root: PathBuf,
    pub(crate) workspace_id: String,
    pub(crate) group_sync: crate::platform::group_sync::GroupSync,
    /// Extra directories exposed to remote/LAN clients.
    pub(crate) remote_roots: std::sync::RwLock<Vec<RemoteRoot>>,
    pub(crate) pool: SqlitePool,
    pub(crate) tools: std::sync::RwLock<ResolvedTools>,
    pub(crate) tool_info: std::sync::RwLock<ToolsInfo>,
    #[cfg(feature = "downloads")]
    pub(crate) tool_install_lock: Mutex<()>,
    pub(crate) events: broadcast::Sender<ServerEvent>,
    pub(crate) parse_settings: std::sync::RwLock<crate::models::ParseSettings>,
    #[cfg(feature = "downloads")]
    pub(crate) parse_notify: Notify,
    #[cfg(feature = "downloads")]
    pub(crate) download_notify: Notify,
    #[cfg(feature = "downloads")]
    pub(crate) parse_cancels: Mutex<HashMap<String, CancellationToken>>,
    #[cfg(feature = "downloads")]
    pub(crate) download_cancels: Mutex<HashMap<String, CancellationToken>>,
    pub(crate) shutdown: CancellationToken,
    pub(crate) workers: Mutex<Option<crate::modules::media::lifecycle::Workers>>,
    /// Monotonic sequence for the parse queue (`parse_items.queue_seq`).
    #[cfg(feature = "downloads")]
    pub(crate) queue_seq: AtomicI64,
    /// Monotonic sequence for the download queue (`download_jobs.queue_seq`).
    #[cfg(feature = "downloads")]
    pub(crate) download_queue_seq: AtomicI64,
    #[cfg(feature = "downloads")]
    pub(crate) enqueue_lock: Mutex<()>,
    #[cfg(feature = "downloads")]
    pub(crate) download_control: Mutex<()>,
    #[cfg(feature = "downloads")]
    pub(crate) start_lock: Mutex<()>,
    #[cfg(feature = "clipboard")]
    pub(crate) clipboard_config: tokio::sync::RwLock<Option<crate::models::ClipboardSettings>>,
    pub(crate) settings_lock: Mutex<()>,
    pub(crate) file_mutations: Mutex<()>,
    pub(crate) browse: std::sync::Arc<crate::modules::files::cache::BrowseCache>,
    pub(crate) file_index: crate::modules::files::find::FileIndexState,
    pub(crate) upload_sessions: crate::modules::files::uploads::SessionLocks,
    pub(crate) uploads: std::sync::Arc<tokio::sync::Semaphore>,
    #[cfg(feature = "books")]
    pub(crate) book_imports: std::sync::Arc<tokio::sync::Semaphore>,
    #[cfg(feature = "books")]
    pub(crate) book_sources: crate::modules::books::online::Runtime,
    pub(crate) library_dirty: AtomicBool,
    pub(crate) library_scan_lock: Mutex<()>,
    #[cfg(feature = "library")]
    pub(crate) library_scan: tokio::sync::watch::Sender<crate::models::LibraryScanProgress>,
    #[cfg(feature = "library")]
    pub(crate) media: crate::modules::media::sources::MediaControl,
    #[cfg(feature = "downloads")]
    pub(crate) probe_cache: ProbeCache,
}
