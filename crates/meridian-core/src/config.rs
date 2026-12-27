use std::collections::HashMap;
use std::path::PathBuf;

/// Configuration for a Meridian core instance.
#[derive(Clone, Debug)]
pub struct CoreConfig {
    /// The directory exposed by the file browser. Every disk access is confined to it.
    pub root_dir: PathBuf,
    /// Directory that holds the SQLite database and other private application data.
    pub data_dir: PathBuf,
    /// Initial parser limit (1..=8) when the database has no saved preference.
    pub parse_concurrency: usize,
    /// Explicit standalone server flag wins on startup only.
    pub parse_concurrency_override: Option<usize>,
    /// Per-item parse timeout.
    pub parse_timeout_secs: u64,
    /// Timeout for the post-download integrity scan.
    pub verify_timeout_secs: u64,
    /// Maximum number of parallel downloads allowed by the UI.
    pub initial_max_downloads: usize,
    /// Default download folder, relative to the shared root.
    pub default_download_dir: String,
    /// When false, binaries are only taken from explicit paths / env vars. Used by tests.
    pub discover_tools: bool,
    /// Used only until the host explicitly saves a capture preference.
    pub capture_by_default: bool,
    /// Extra environment variables passed to spawned media tools. Useful for deterministic tests.
    pub tool_env: HashMap<String, String>,
    pub yt_dlp_path: Option<PathBuf>,
    pub ffmpeg_path: Option<PathBuf>,
    pub ffprobe_path: Option<PathBuf>,
    /// Optional fallback parsing/download engines. When absent they are
    /// discovered from PATH / managed tool directories just like yt-dlp.
    pub lux_path: Option<PathBuf>,
    pub you_get_path: Option<PathBuf>,
    /// Additional yt-dlp plugin directories (community extractor rules).
    /// `<data-dir>/yt-dlp-plugins` is always included when it exists.
    pub yt_dlp_plugin_dirs: Vec<PathBuf>,
    /// Explicit legacy `lan-files` SQLite database to import once.
    pub legacy_db_path: Option<PathBuf>,
    /// When true, look for a legacy `lan-files` database in well-known user
    /// locations and import it once when the destination has not migrated yet.
    /// Disabled by default so tests and embedding callers stay deterministic.
    pub auto_import_legacy: bool,
}

impl CoreConfig {
    pub fn new(root_dir: impl Into<PathBuf>, data_dir: impl Into<PathBuf>) -> Self {
        Self {
            root_dir: root_dir.into(),
            data_dir: data_dir.into(),
            parse_concurrency: crate::models::ParseSettings::default().parse_concurrency,
            parse_concurrency_override: None,
            parse_timeout_secs: crate::models::ParseSettings::default().parse_timeout_secs,
            verify_timeout_secs: 300,
            initial_max_downloads: 3,
            default_download_dir: "Downloads".to_string(),
            discover_tools: true,
            capture_by_default: true,
            tool_env: HashMap::new(),
            yt_dlp_path: None,
            ffmpeg_path: None,
            ffprobe_path: None,
            lux_path: None,
            you_get_path: None,
            yt_dlp_plugin_dirs: Vec::new(),
            legacy_db_path: None,
            auto_import_legacy: false,
        }
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("meridian.sqlite")
    }
}
