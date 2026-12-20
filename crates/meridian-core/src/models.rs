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

pub fn now_ms() -> Millis {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolsInfo {
    pub yt_dlp: ToolInfo,
    pub ffmpeg: ToolInfo,
    pub ffprobe: ToolInfo,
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
    pub version: String,
    pub os: String,
    pub arch: String,
    pub share_root_name: String,
    pub share_root: String,
    pub data_dir: String,
    pub parse_concurrency: usize,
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
    pub path: String,
    pub parent: Option<String>,
    pub breadcrumbs: Vec<Breadcrumb>,
    pub entries: Vec<FileEntry>,
    pub total: usize,
    pub filtered: bool,
    pub sort: String,
    pub root_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub path: String,
    pub items: Vec<FileEntry>,
    pub total: usize,
    pub truncated: bool,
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
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseItem {
    pub id: String,
    pub url: String,
    /// queued | parsing | ready | error | canceled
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
    pub download_dir: String,
    /// jobs: queued | downloading | processing | verifying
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
}

/// A local file linked to a library archive row through `file_links`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryLocalFile {
    pub file_rel: String,
    pub file_name: String,
    pub exists: bool,
    pub size: Option<u64>,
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
    pub items: Vec<LibraryItem>,
    pub total: u32,
    pub limit: u32,
    pub offset: u32,
    pub uploaders: Vec<LibraryFacet>,
    pub extractors: Vec<LibraryFacet>,
    pub categories: Vec<LibraryCategoryFacet>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub max_concurrent_downloads: u32,
    pub default_download_dir: String,
    pub remote_roots: Vec<SharedRootInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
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
