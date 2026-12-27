//! Shared runtime state behind `AppService`.

use crate::config::CoreConfig;
use crate::models::ToolsInfo;
use crate::modules::files::access::RemoteRoot;
use crate::modules::media::duplicates::ProbeCache;
use crate::platform::events::ServerEvent;
use crate::platform::tools::ResolvedTools;
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64};
use tokio::sync::{broadcast, Mutex, Notify};
use tokio_util::sync::CancellationToken;

pub(crate) struct AppInner {
    pub(crate) config: CoreConfig,
    pub(crate) root: PathBuf,
    pub(crate) workspace_id: String,
    /// Extra directories exposed to remote/LAN clients.
    pub(crate) remote_roots: std::sync::RwLock<Vec<RemoteRoot>>,
    pub(crate) pool: SqlitePool,
    pub(crate) tools: std::sync::RwLock<ResolvedTools>,
    pub(crate) tool_info: std::sync::RwLock<ToolsInfo>,
    pub(crate) tool_install_lock: Mutex<()>,
    pub(crate) events: broadcast::Sender<ServerEvent>,
    pub(crate) parse_settings: std::sync::RwLock<crate::models::ParseSettings>,
    pub(crate) parse_notify: Notify,
    pub(crate) download_notify: Notify,
    pub(crate) parse_cancels: Mutex<HashMap<String, CancellationToken>>,
    pub(crate) download_cancels: Mutex<HashMap<String, CancellationToken>>,
    pub(crate) shutdown: CancellationToken,
    pub(crate) workers: Mutex<Option<crate::modules::media::lifecycle::Workers>>,
    /// Monotonic sequence for the parse queue (`parse_items.queue_seq`).
    pub(crate) queue_seq: AtomicI64,
    /// Monotonic sequence for the download queue (`download_jobs.queue_seq`).
    pub(crate) download_queue_seq: AtomicI64,
    pub(crate) enqueue_lock: Mutex<()>,
    pub(crate) download_control: Mutex<()>,
    pub(crate) start_lock: Mutex<()>,
    pub(crate) clipboard_config: tokio::sync::RwLock<Option<crate::models::ClipboardSettings>>,
    pub(crate) settings_lock: Mutex<()>,
    pub(crate) file_mutations: Mutex<()>,
    pub(crate) uploads: tokio::sync::Semaphore,
    #[cfg(feature = "books")]
    pub(crate) book_imports: std::sync::Arc<tokio::sync::Semaphore>,
    pub(crate) library_dirty: AtomicBool,
    pub(crate) library_scan_lock: Mutex<()>,
    pub(crate) library_scan: tokio::sync::watch::Sender<crate::models::LibraryScanProgress>,
    pub(crate) probe_cache: ProbeCache,
}
