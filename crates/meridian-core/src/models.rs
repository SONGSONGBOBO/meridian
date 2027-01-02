use serde::{Deserialize, Serialize};

pub use crate::platform::events::ServerEvent;

pub type Millis = i64;

/// Which filesystem capabilities a request has. Loopback/local requests can
/// browse every path on the machine; other network clients are restricted to
/// the configured shared roots.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccessScope {
    #[default]
    Local,
    Remote,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRootInfo {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedRootInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    pub path: String,
}

/// Authenticated caller identity injected by the HTTP middleware.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientIdentity {
    pub device_id: Option<String>,
    pub name: String,
    pub local: bool,
}

impl Default for ClientIdentity {
    fn default() -> Self {
        Self {
            device_id: None,
            name: "其他设备".to_string(),
            local: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Clipboard history and cross-device sharing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,
    /// text | link
    pub kind: String,
    pub text: String,
    pub content_hash: String,
    pub source_device_id: Option<String>,
    pub source_name: String,
    /// Whether other authorized devices may read this item.
    pub shared: bool,
    pub pinned: bool,
    pub created_at: Millis,
    pub updated_at: Millis,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSettings {
    pub sharing_enabled: bool,
    #[serde(default)]
    pub share_captures: bool,
    pub auto_capture: bool,
    pub max_items: u32,
    /// 0 means never expire automatically.
    pub retention_days: u32,
}

impl Default for ClipboardSettings {
    fn default() -> Self {
        Self {
            sharing_enabled: true,
            share_captures: false,
            auto_capture: true,
            max_items: 200,
            retention_days: 30,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardList {
    pub limit: u32,
    pub offset: u32,
    pub items: Vec<ClipboardItem>,
    pub total: u32,
    pub settings: ClipboardSettings,
    pub local_access: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardState {
    pub settings: ClipboardSettings,
    pub local_access: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardCreateRequest {
    pub text: String,
    #[serde(default)]
    pub shared: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardUpdateRequest {
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub shared: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardSettingsPatch {
    #[serde(default)]
    pub share_captures: Option<bool>,
    #[serde(default)]
    pub sharing_enabled: Option<bool>,
    #[serde(default)]
    pub auto_capture: Option<bool>,
    #[serde(default)]
    pub max_items: Option<u32>,
    #[serde(default)]
    pub retention_days: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardClearResponse {
    pub removed: u32,
}

pub fn now_ms() -> Millis {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    #[serde(default)]
    pub probe: String,
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    /// Managed yt-dlp plugin directory inside the data directory.
    pub dir: String,
    /// All plugin directories currently passed to yt-dlp.
    pub dirs: Vec<String>,
    /// Discovered plugin files / packages (display names).
    pub plugins: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolsInfo {
    pub yt_dlp: ToolInfo,
    pub ffmpeg: ToolInfo,
    pub ffprobe: ToolInfo,
    #[serde(default)]
    pub lux: ToolInfo,
    #[serde(default)]
    pub you_get: ToolInfo,
    #[serde(default)]
    pub phantom_js: ToolInfo,
    #[serde(default)]
    pub plugins: PluginInfo,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMeta {
    pub host: String,
    pub port: u16,
    pub lan_urls: Vec<String>,
    pub token_required: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub max_upload_bytes: usize,
    pub resumable_upload_bytes: u64,
    pub image_thumbnails: bool,
    pub workspace_id: String,
    #[serde(default)]
    pub permissions: Option<crate::platform::share::DevicePermissions>,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub share_root_name: String,
    pub share_root: String,
    pub data_dir: String,
    #[serde(flatten)]
    pub parser: ParseSettings,
    pub max_concurrent_downloads: u32,
    pub default_download_dir: String,
    pub tools: ToolsInfo,
    /// Extra paths shared with remote/LAN clients (the primary root is always
    /// shared and reported separately in `shareRoot`).
    pub remote_roots: Vec<SharedRootInfo>,
    /// True when this request comes from the local machine and can access all
    /// paths; set by the HTTP layer from the peer address.
    #[serde(default)]
    pub local_access: bool,
    #[serde(default)]
    pub directory_only: bool,
    #[serde(default)]
    pub vision_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<ServerMeta>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagRef {
    pub name: String,
    pub color: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoBrief {
    pub video_id: i64,
    pub source_id: String,
    pub extractor: String,
    pub title: String,
    pub uploader: Option<String>,
    pub duration_secs: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    /// Relative path from the shared root, using forward slashes.
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_at: Millis,
    /// image | video | audio | pdf | text | archive | other
    pub kind: String,
    pub extension: Option<String>,
    pub tags: Vec<TagRef>,
    pub video: Option<VideoBrief>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Breadcrumb {
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileListing {
    pub matched: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_total: Option<usize>,
    pub path: String,
    pub parent: Option<String>,
    pub breadcrumbs: Vec<Breadcrumb>,
    pub entries: Vec<FileEntry>,
    pub total: usize,
    pub filtered: bool,
    pub sort: String,
    pub root_name: String,
    /// Whether mutating operations are allowed for this directory (inside a
    /// managed shared root). Local absolute browsing outside shared roots is
    /// readable but not writable.
    #[serde(default)]
    pub writable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMkdirRequest {
    #[serde(default)]
    pub path: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRenameRequest {
    pub path: String,
    pub new_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTextWriteRequest {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub expected_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTextContent {
    pub version: String,
    pub path: String,
    pub content: String,
    pub size: u64,
    pub modified_at: Millis,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWriteResponse {
    pub path: String,
    pub size: u64,
    pub modified_at: Millis,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDeleteResponse {
    pub path: String,
    pub removed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub path: String,
    pub items: Vec<FileEntry>,
    pub total: usize,
    pub truncated: bool,
    #[serde(default)]
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub path: String,
    pub query: String,
    pub limit: usize,
    pub engine: String,
    pub kind: String,
    pub global: bool,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            path: String::new(),
            query: String::new(),
            limit: 100,
            engine: "auto".to_string(),
            kind: String::new(),
            global: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FileIndexCommand {
    pub action: String,
    pub path: String,
    pub kinds: Vec<String>,
    pub persistent: bool,
    pub watch: bool,
    pub confirm_volume: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FileIndexStatus {
    pub ready: bool,
    pub path: String,
    pub kinds: Vec<String>,
    pub persistent: bool,
    pub running: bool,
    pub paused: bool,
    pub playback_paused: bool,
    pub visited: u64,
    pub files: u64,
    pub directories: u64,
    pub memory_bytes: u64,
    pub disk_bytes: u64,
    pub built_at: Option<i64>,
    pub dirty: bool,
    pub watching: bool,
    pub watch_supported: bool,
    pub skipped: u64,
    pub error: Option<String>,
    pub everything_compiled: bool,
    pub everything_available: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverCacheStats {
    pub bytes: u64,
    pub files: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    /// Relative path from the shared root, using forward slashes.
    pub path: String,
    pub modified_at: Millis,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub path: String,
    pub parent: Option<String>,
    pub breadcrumbs: Vec<Breadcrumb>,
    pub entries: Vec<DirEntry>,
    pub total: usize,
    pub root_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagFacet {
    pub name: String,
    pub color: String,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorFacet {
    pub name: String,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFacets {
    pub tags: Vec<TagFacet>,
    pub authors: Vec<AuthorFacet>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTagsResponse {
    pub path: String,
    pub tags: Vec<TagRef>,
}

// ---------------------------------------------------------------------------
// Parse queue / media metadata
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatOption {
    pub key: String,
    pub label: String,
    pub detail: String,
    pub selector: String,
    pub merge_ext: Option<String>,
    pub ext: Option<String>,
    /// video | audio
    pub kind: String,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub filesize: Option<u64>,
    pub needs_merge: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedInfo {
    pub title: String,
    pub uploader: Option<String>,
    pub extractor: String,
    pub source_id: String,
    pub thumbnail_url: Option<String>,
    pub duration_secs: Option<f64>,
    pub upload_date: Option<String>,
    pub view_count: Option<u64>,
    pub description: Option<String>,
    pub is_live: bool,
    pub webpage_url: String,
    pub formats: Vec<FormatOption>,
    /// Suggested output stem without extension: "Author - Title [id]".
    pub suggested_stem: String,
    /// Parsing/download engine: yt-dlp | lux | you-get.
    #[serde(default = "default_engine")]
    pub engine: String,
}

pub fn default_engine() -> String {
    "yt-dlp".to_string()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ParseSettings {
    pub parse_concurrency: usize,
    pub parse_site_concurrency: usize,
    pub parse_socket_timeout_secs: u64,
    pub parse_timeout_secs: u64,
    pub parse_retries: u32,
    pub parse_retry_delays_secs: [u64; 3],
    /// Completed engine invocations per item. Zero keeps every attempt.
    pub parse_history_limit: u32,
}

impl Default for ParseSettings {
    fn default() -> Self {
        Self {
            parse_concurrency: 3,
            parse_site_concurrency: 2,
            parse_socket_timeout_secs: 30,
            parse_timeout_secs: 90,
            parse_retries: 2,
            parse_retry_delays_secs: [2, 5, 10],
            parse_history_limit: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ParseSettingsPatch {
    pub parse_concurrency: Option<usize>,
    pub parse_site_concurrency: Option<usize>,
    pub parse_socket_timeout_secs: Option<u64>,
    pub parse_timeout_secs: Option<u64>,
    pub parse_retries: Option<u32>,
    pub parse_retry_delays_secs: Option<[u64; 3]>,
    pub parse_history_limit: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseAttempt {
    pub id: i64,
    pub queue_seq: i64,
    pub attempt: u32,
    pub engine: String,
    pub version: Option<String>,
    pub status: String,
    pub error_kind: Option<String>,
    pub error: Option<String>,
    pub started_at: Millis,
    pub finished_at: Option<Millis>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseItem {
    pub attempt: u32,
    pub retry_at: Option<Millis>,
    pub site_paused_until: Option<Millis>,
    pub error_kind: Option<String>,
    pub parse_engine: Option<String>,
    pub deadline_at: Option<Millis>,
    pub site: String,
    pub id: String,
    pub url: String,
    /// queued | parsing | retry_wait | ready | error | canceled
    pub status: String,
    pub error: Option<String>,
    pub video_id: Option<i64>,
    pub queue_seq: i64,
    pub position: Option<u32>,
    pub created_at: Millis,
    pub started_at: Option<Millis>,
    pub finished_at: Option<Millis>,
    pub updated_at: Millis,
    pub info: Option<ParsedInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseCounts {
    pub retry_wait: u32,
    pub failed: u32,
    pub parsing: u32,
    pub queued: u32,
    pub ready: u32,
    pub ended: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseList {
    pub items: Vec<ParseItem>,
    pub counts: ParseCounts,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseHistoryItem {
    pub id: String,
    pub url: String,
    pub video_id: Option<i64>,
    pub queue_seq: i64,
    pub created_at: Millis,
    pub started_at: Option<Millis>,
    pub finished_at: Option<Millis>,
    pub updated_at: Millis,
    pub archived_at: Millis,
    pub download_job_id: Option<String>,
    pub download_status: Option<String>,
    pub download_error: Option<String>,
    pub info: Option<ParsedInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseHistoryPage {
    pub items: Vec<ParseHistoryItem>,
    pub total: u32,
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/// A download task. Rows in `download_jobs` represent unfinished work; rows in
/// `download_history` are archived terminal states. Both share this shape.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    #[serde(default)]
    pub replace_path: Option<String>,
    #[serde(skip)]
    pub replace_version: Option<String>,
    #[serde(default)]
    pub replacement_note: Option<String>,
    #[serde(default)]
    pub retry_count: u32,
    #[serde(default)]
    pub retry_at: Option<Millis>,
    pub id: String,
    pub parse_id: Option<String>,
    pub video_id: Option<i64>,
    pub url: String,
    pub title: String,
    pub uploader: Option<String>,
    pub extractor: String,
    pub source_id: String,
    pub thumbnail_url: Option<String>,
    pub duration_secs: Option<f64>,
    pub format_key: String,
    pub format_label: String,
    pub format_selector: String,
    pub merge_ext: Option<String>,
    #[serde(default = "default_engine")]
    pub engine: String,
    pub download_dir: String,
    /// jobs: queued | resuming | downloading | processing | verifying | pausing | paused | interrupted | retry_wait
    /// history: done | error | canceled
    pub status: String,
    pub error: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub speed_bps: Option<f64>,
    pub eta_secs: Option<u64>,
    pub fragment_threads: u32,
    pub output_stem: String,
    pub page_url: Option<String>,
    pub file_name: Option<String>,
    pub file_rel: Option<String>,
    pub file_size: Option<u64>,
    pub created_at: Millis,
    pub started_at: Option<Millis>,
    pub updated_at: Millis,
    pub finished_at: Option<Millis>,
    pub archived_at: Option<Millis>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadList {
    pub items: Vec<DownloadTask>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadHistoryPage {
    pub items: Vec<DownloadTask>,
    pub total: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateItem {
    #[cfg(feature = "downloads")]
    #[serde(skip)]
    pub(crate) file_version: Option<String>,
    /// file | queue
    pub kind: String,
    /// high | medium | low
    pub confidence: String,
    pub reason_code: String,
    pub reason: String,
    pub file_name: Option<String>,
    pub path: Option<String>,
    pub job_id: Option<String>,
    pub title: String,
    pub size_bytes: Option<u64>,
    pub duration_secs: Option<f64>,
    pub expected_duration_secs: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub modified_at: Option<Millis>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateReport {
    pub items: Vec<DuplicateItem>,
    pub token: String,
    pub highest_confidence: Option<String>,
    pub checked_files: usize,
    pub probe_available: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateFileRequest {
    pub parse_id: Option<String>,
    pub history_id: Option<String>,
    pub format_key: Option<String>,
    pub download_dir: String,
    pub fragment_threads: Option<u32>,
    pub duplicate_token: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartDownloadRequest {
    pub parse_id: String,
    #[serde(default)]
    pub format_key: Option<String>,
    pub download_dir: String,
    #[serde(default)]
    pub fragment_threads: Option<u32>,
    #[serde(default)]
    pub duplicate_token: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryDownloadRequest {
    #[serde(default)]
    pub download_dir: Option<String>,
    #[serde(default)]
    pub fragment_threads: Option<u32>,
    #[serde(default)]
    pub duplicate_token: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckDuplicatesRequest {
    pub parse_id: String,
    #[serde(default)]
    pub format_key: Option<String>,
    pub download_dir: String,
}

// ---------------------------------------------------------------------------
// Library, settings, overview
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItem {
    pub id: i64,
    pub extractor: String,
    pub source_id: String,
    pub title: String,
    pub uploader: Option<String>,
    pub duration_secs: Option<f64>,
    pub upload_date: Option<String>,
    pub view_count: Option<u64>,
    pub description: Option<String>,
    pub webpage_url: String,
    pub thumbnail_url: Option<String>,
    pub is_live: bool,
    pub formats_count: u32,
    pub parsed_count: u32,
    pub first_seen_at: Millis,
    pub last_parsed_at: Millis,
    pub local_files: Vec<LibraryLocalFile>,
    /// video | image | audio | other
    pub category: String,
    /// archive (parsed/downloaded metadata) or file (scanned directory file)
    #[serde(default = "default_library_origin")]
    pub origin: String,
    /// Logical file path for scanned directory entries.
    #[serde(default)]
    pub file_rel: Option<String>,
    #[serde(default)]
    pub file_size: Option<u64>,
    #[serde(default)]
    pub file_modified_at: Option<Millis>,
}

fn default_library_origin() -> String {
    "archive".to_string()
}

/// A local file linked to a library archive row through `file_links`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryLocalFile {
    pub file_rel: String,
    pub file_name: String,
    pub exists: bool,
    pub size: Option<u64>,
    /// Unix milliseconds, when a file version is available.
    #[serde(default)]
    pub modified_at: Option<Millis>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct LibraryFilter<'a> {
    pub q: Option<&'a str>,
    pub uploader: Option<&'a str>,
    pub extractor: Option<&'a str>,
    pub category: Option<&'a str>,
    pub playable_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryFacet {
    pub name: String,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryCategoryFacet {
    pub key: String,
    pub label: String,
    pub count: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryResponse {
    #[serde(default)]
    pub scan: LibraryScanProgress,
    pub items: Vec<LibraryItem>,
    pub total: u32,
    /// Only set for playable-only pages. A lower bound still includes one
    /// confirmed item beyond this page, so offset + items.len() < total works.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_is_exact: Option<bool>,
    pub limit: u32,
    pub offset: u32,
    pub uploaders: Vec<LibraryFacet>,
    pub extractors: Vec<LibraryFacet>,
    pub categories: Vec<LibraryCategoryFacet>,
    #[serde(default)]
    pub scanned_files: u32,
    #[serde(default)]
    pub last_scanned_at: Option<Millis>,
    #[serde(default)]
    pub truncated: bool,
}

/// Path-free snapshot shared by all clients of this workspace.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanProgress {
    #[cfg(feature = "library")]
    #[serde(skip)]
    pub(crate) retry_after: Option<Millis>,
    pub run_id: u64,
    pub revision: u64,
    pub content_revision: u64,
    pub running: bool,
    pub visited: u32,
    pub discovered: u32,
    pub indexed: u32,
    pub media_files: u32,
    pub total_files: Option<u32>,
    pub last_result: Option<LibraryScanResult>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanResult {
    pub roots: u32,
    pub files: u32,
    pub media_files: u32,
    pub truncated: bool,
    pub scanned_at: Millis,
}

fn default_media_source_mode() -> String {
    "manual".to_string()
}

fn default_media_source_true() -> bool {
    true
}

/// Logical directories and indexing policy for one shared workspace.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaSourceConfig {
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default = "default_media_source_mode")]
    pub mode: String,
    #[serde(default = "default_media_source_true")]
    pub media_only: bool,
    #[serde(default = "default_media_source_true")]
    pub recursive: bool,
    #[serde(default)]
    pub categories: Vec<String>,
}

impl Default for MediaSourceConfig {
    fn default() -> Self {
        Self {
            paths: Vec::new(),
            mode: default_media_source_mode(),
            media_only: true,
            recursive: true,
            categories: Vec::new(),
        }
    }
}

impl MediaSourceConfig {
    /// Categories are an explicit whitelist when non-empty. Otherwise mediaOnly
    /// keeps the three media classes and false admits every library category.
    pub fn allows_category(&self, category: &str) -> bool {
        if !self.categories.is_empty() {
            self.categories.iter().any(|item| item == category)
        } else if self.media_only {
            matches!(category, "video" | "audio" | "image")
        } else {
            true
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaIndexRequest {
    pub action: String,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSourceStatus {
    pub configured: bool,
    pub config: MediaSourceConfig,
    pub dirty: bool,
    pub watching: bool,
    pub watch_error: Option<String>,
    pub paused: bool,
    pub playback_paused: bool,
    pub scan: LibraryScanProgress,
    pub indexed_files: u64,
    pub reclaimable_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(flatten)]
    pub parser: ParseSettings,
    pub max_concurrent_downloads: u32,
    pub default_download_dir: String,
    pub remote_roots: Vec<SharedRootInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    #[serde(flatten)]
    pub parser: ParseSettingsPatch,
    #[serde(default)]
    pub expected_defaults: Option<(u32, String)>,
    pub max_concurrent_downloads: Option<u32>,
    pub default_download_dir: Option<String>,
    pub remote_roots: Option<Vec<SharedRootInput>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewCounts {
    pub parsing: u32,
    pub queued_parse: u32,
    pub ready_parse: u32,
    pub active_downloads: u32,
    pub queued_downloads: u32,
    pub videos: u32,
    pub tags: u32,
    pub history_parses: u32,
    pub history_downloads: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareSummary {
    pub root_name: String,
    pub top_level_files: u32,
    pub top_level_dirs: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDay {
    /// YYYY-MM-DD in the server's local timezone.
    pub date: String,
    pub done: u32,
    pub failed: u32,
    pub canceled: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub share: ShareSummary,
    pub counts: OverviewCounts,
    pub completed_downloads: u32,
    pub completed_bytes: u64,
    pub recent_downloads: Vec<DownloadTask>,
    pub recent_ready: Vec<ParseItem>,
    pub weekly: Vec<ActivityDay>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct DownloadPolicy {
    pub resume_enabled: bool,
    pub restore_on_launch: bool,
    pub keep_on_exit: bool,
    pub max_retries: u32,
    pub retry_delays: [u32; 5],
    pub fragment_retries: u32,
    pub socket_timeout_secs: u32,
    pub refresh_expired: bool,
    pub verify_integrity: bool,
    pub restart_invalid: bool,
    pub orphan_days: u32,
}

impl Default for DownloadPolicy {
    fn default() -> Self {
        Self {
            resume_enabled: true,
            restore_on_launch: true,
            keep_on_exit: true,
            max_retries: 5,
            retry_delays: [5, 15, 30, 60, 120],
            fragment_retries: 10,
            socket_timeout_secs: 30,
            refresh_expired: true,
            verify_integrity: true,
            restart_invalid: false,
            orphan_days: 30,
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferStorage {
    pub active_bytes: u64,
    pub orphan_bytes: u64,
    pub orphan_count: u32,
    pub removed_bytes: u64,
}
