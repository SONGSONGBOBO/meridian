export type ThemeMode = 'system' | 'light' | 'dark';
export type FileSort =
  | 'name-asc'
  | 'name-desc'
  | 'mtime-desc'
  | 'mtime-asc'
  | 'size-desc'
  | 'size-asc'
  | 'type-asc'
  | 'type-desc';

export interface ToolInfo {
  probe?: string;
  name: string;
  available: boolean;
  path: string | null;
  version: string | null;
}

export interface PluginInfo {
  dir: string;
  dirs: string[];
  plugins: string[];
}

export interface ToolsInfo {
  ytDlp: ToolInfo;
  ffmpeg: ToolInfo;
  ffprobe: ToolInfo;
  lux: ToolInfo;
  youGet: ToolInfo;
  phantomJs: ToolInfo;
  plugins: PluginInfo;
}

export interface ServerMeta {
  host: string;
  port: number;
  lanUrls: string[];
  tokenRequired: boolean;
}

export interface ParseSettings {
  parseConcurrency: number;
  parseSiteConcurrency: number;
  parseSocketTimeoutSecs: number;
  parseTimeoutSecs: number;
  parseRetries: number;
  parseRetryDelaysSecs: [number, number, number];
  parseHistoryLimit: number;
}

export interface SystemInfo extends ParseSettings {
  directoryOnly?: boolean;
  maxUploadBytes?: number;
  resumableUploadBytes?: number;
  imageThumbnails?: boolean;
  workspaceId: string;
  permissions?: DevicePermissions | null;
  version: string;
  os: string;
  arch: string;
  shareRootName: string;
  shareRoot: string;
  dataDir: string;
  maxConcurrentDownloads: number;
  defaultDownloadDir: string;
  tools: ToolsInfo;
  remoteRoots: SharedRootInfo[];
  localAccess: boolean;
  visionEnabled?: boolean;
  server?: ServerMeta;
}

export interface SharedRootInfo {
  id: string;
  name: string;
  path: string;
}

export interface SharedRootInput {
  id?: string | null;
  name?: string | null;
  path: string;
}

export interface TagRef {
  name: string;
  color: string;
}

export interface VideoBrief {
  videoId: number;
  sourceId: string;
  extractor: string;
  title: string;
  uploader: string | null;
  durationSecs: number | null;
}

export type FileKind = 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'archive' | 'other';

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modifiedAt: number;
  kind: FileKind | string;
  extension: string | null;
  tags: TagRef[];
  video: VideoBrief | null;
}

export interface Breadcrumb {
  name: string;
  path: string;
}

export interface FileListing {
  matched: number;
  previewPaths?: string[];
  previewIndex?: number;
  previewTotal?: number;
  path: string;
  parent: string | null;
  breadcrumbs: Breadcrumb[];
  entries: FileEntry[];
  total: number;
  filtered: boolean;
  sort: string;
  rootName: string;
  writable: boolean;
}

export interface FileWriteResponse {
  path: string;
  size: number;
  modifiedAt: number;
}

export interface FileTextContent {
  version: string;
  path: string;
  content: string;
  size: number;
  modifiedAt: number;
}

export interface FileDeleteResponse {
  path: string;
  removed: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  modifiedAt: number;
}

export interface DirListing {
  path: string;
  parent: string | null;
  breadcrumbs: Breadcrumb[];
  entries: DirEntry[];
  total: number;
  rootName: string;
}

export type FileSearchEngine = 'auto' | 'directory' | 'index' | 'everything';
export type FileSearchResultEngine = 'directory' | 'index' | 'everything' | 'none';
export type FileSearchKind = '' | 'video' | 'audio' | 'image' | 'folder' | 'file';

export interface SearchResponse {
  query: string;
  path: string;
  items: FileEntry[];
  total: number;
  truncated: boolean;
  engine: FileSearchResultEngine;
  notice?: string | null;
}

export type FileIndexAction = 'build' | 'pause' | 'resume' | 'cancel' | 'clear';
export type FileIndexKind = 'video' | 'audio' | 'image' | 'document';

export interface FileIndexCommand {
  action: FileIndexAction;
  path: string;
  persistent: boolean;
  watch: boolean;
  confirmVolume: boolean;
  kinds: FileIndexKind[];
}

export interface FileIndexStatus {
  ready: boolean;
  path: string;
  persistent: boolean;
  running: boolean;
  paused: boolean;
  playbackPaused: boolean;
  visited: number;
  files: number;
  directories: number;
  memoryBytes: number;
  diskBytes: number;
  builtAt: number | null;
  dirty: boolean;
  watching: boolean;
  watchSupported: boolean;
  skipped: number;
  error: string | null;
  everythingCompiled: boolean;
  everythingAvailable: boolean;
  kinds: FileIndexKind[];
}

export interface FileIndexCoverCache {
  bytes: number;
  files: number;
}

export interface TagFacet {
  name: string;
  color: string;
  count: number;
}

export interface AuthorFacet {
  name: string;
  count: number;
}

export interface FileFacets {
  tags: TagFacet[];
  authors: AuthorFacet[];
}

export interface FileTagsResponse {
  path: string;
  tags: TagRef[];
}

export interface FormatOption {
  key: string;
  label: string;
  detail: string;
  selector: string;
  mergeExt: string | null;
  ext: string | null;
  kind: 'video' | 'audio' | string;
  height: number | null;
  fps: number | null;
  filesize: number | null;
  needsMerge: boolean;
}

export interface ParsedInfo {
  title: string;
  uploader: string | null;
  extractor: string;
  sourceId: string;
  thumbnailUrl: string | null;
  durationSecs: number | null;
  uploadDate: string | null;
  viewCount: number | null;
  description: string | null;
  isLive: boolean;
  webpageUrl: string;
  formats: FormatOption[];
  suggestedStem: string;
  engine?: string;
}

export interface ParseAttempt {
  id: number;
  queueSeq: number;
  attempt: number;
  engine: string;
  version: string | null;
  status: string;
  errorKind: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface ParseItem {
  site: string;
  attempt: number;
  retryAt: number | null;
  deadlineAt: number | null;
  sitePausedUntil: number | null;
  parseEngine: string | null;
  errorKind: string | null;
  id: string;
  url: string;
  status: 'queued' | 'parsing' | 'retry_wait' | 'ready' | 'error' | 'canceled' | string;
  error: string | null;
  videoId: number | null;
  queueSeq: number;
  position: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  info: ParsedInfo | null;
}

export interface ParseCounts {
  retryWait: number;
  failed: number;
  parsing: number;
  queued: number;
  ready: number;
  ended: number;
}

export interface ParseList {
  items: ParseItem[];
  counts: ParseCounts;
}

export interface ParseHistoryItem {
  id: string;
  url: string;
  videoId: number | null;
  queueSeq: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  archivedAt: number;
  downloadJobId: string | null;
  downloadStatus: string | null;
  downloadError: string | null;
  info: ParsedInfo | null;
}

export interface ParseHistoryPage {
  items: ParseHistoryItem[];
  total: number;
}

export type DownloadAction = 'pause' | 'resume' | 'restart' | 'remove';
export interface DownloadPolicy {
  resumeEnabled: boolean;
  restoreOnLaunch: boolean;
  keepOnExit: boolean;
  maxRetries: number;
  retryDelays: number[];
  fragmentRetries: number;
  socketTimeoutSecs: number;
  refreshExpired: boolean;
  verifyIntegrity: boolean;
  restartInvalid: boolean;
  orphanDays: number;
}
export interface TransferStorage {
  activeBytes: number;
  orphanBytes: number;
  orphanCount: number;
  removedBytes: number;
}

export interface DownloadTask {
  replacePath?: string | null;
  replacementNote?: string | null;
  retryCount: number;
  retryAt: number | null;
  id: string;
  parseId: string | null;
  videoId: number | null;
  url: string;
  title: string;
  uploader: string | null;
  extractor: string;
  sourceId: string;
  thumbnailUrl: string | null;
  durationSecs: number | null;
  formatKey: string;
  formatLabel: string;
  formatSelector: string;
  mergeExt: string | null;
  engine?: string;
  downloadDir: string;
  status: 'queued' | 'downloading' | 'processing' | 'verifying' | 'done' | 'error' | 'canceled' | string;
  error: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  speedBps: number | null;
  etaSecs: number | null;
  fragmentThreads: number;
  outputStem: string;
  pageUrl: string | null;
  fileName: string | null;
  fileRel: string | null;
  fileSize: number | null;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
  archivedAt: number | null;
}

export interface DownloadList {
  items: DownloadTask[];
}

export interface DownloadHistoryPage {
  items: DownloadTask[];
  total: number;
}

export interface DuplicateItem {
  kind: 'file' | 'queue' | string;
  confidence: 'high' | 'medium' | 'low' | string;
  reasonCode: string;
  reason: string;
  fileName: string | null;
  path: string | null;
  jobId: string | null;
  title: string;
  sizeBytes: number | null;
  durationSecs: number | null;
  expectedDurationSecs: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  modifiedAt: number | null;
}

export interface DuplicateReport {
  items: DuplicateItem[];
  token: string;
  highestConfidence: string | null;
  checkedFiles: number;
  probeAvailable: boolean;
}

export type DuplicateFileRequest = {
  path: string;
  downloadDir: string;
  duplicateToken: string;
  fragmentThreads: number;
} & ({ parseId: string; formatKey: string } | { historyId: string });

export interface StartDownloadRequest {
  parseId: string;
  formatKey?: string;
  downloadDir: string;
  fragmentThreads?: number;
  duplicateToken?: string;
}

export interface RetryDownloadRequest {
  downloadDir?: string;
  fragmentThreads?: number;
  duplicateToken?: string;
}

export interface CheckDuplicatesRequest {
  parseId: string;
  formatKey?: string;
  downloadDir: string;
}

export interface LibraryItem {
  id: number;
  extractor: string;
  sourceId: string;
  title: string;
  uploader: string | null;
  durationSecs: number | null;
  uploadDate: string | null;
  viewCount: number | null;
  description: string | null;
  webpageUrl: string;
  thumbnailUrl: string | null;
  isLive: boolean;
  formatsCount: number;
  parsedCount: number;
  firstSeenAt: number;
  lastParsedAt: number;
  localFiles: LibraryLocalFile[];
  category: string;
  origin: 'archive' | 'file' | string;
  fileRel: string | null;
  fileSize: number | null;
  fileModifiedAt: number | null;
}

export interface LibraryLocalFile {
  fileRel: string;
  fileName: string;
  exists: boolean;
  size: number | null;
  modifiedAt?: number | null;
}

export interface LibraryCategoryFacet {
  key: string;
  label: string;
  count: number;
}

export interface LibraryFacet {
  name: string;
  count: number;
}

export interface LibraryResponse {
  scan: LibraryScanProgress;
  truncated: boolean;
  items: LibraryItem[];
  total: number;
  totalIsExact?: boolean;
  limit: number;
  offset: number;
  uploaders: LibraryFacet[];
  extractors: LibraryFacet[];
  categories: LibraryCategoryFacet[];
  scannedFiles: number;
  lastScannedAt: number | null;
}

export interface LibraryScanProgress {
  runId: number;
  revision: number;
  contentRevision: number;
  running: boolean;
  visited: number;
  discovered: number;
  indexed: number;
  mediaFiles: number;
  totalFiles: number | null;
  lastResult: LibraryScanResult | null;
  error: string | null;
}

export interface LibraryScanResult {
  roots: number;
  files: number;
  mediaFiles: number;
  truncated: boolean;
  scannedAt: number;
}

export type MediaSourceMode = 'manual' | 'watch';
export type MediaCategory = 'video' | 'audio' | 'image';

export interface MediaSourceConfig {
  paths: string[];
  mode: MediaSourceMode;
  mediaOnly: boolean;
  recursive: boolean;
  categories?: string[];
}

export interface MediaSourceStatus {
  configured: boolean;
  config: MediaSourceConfig;
  dirty: boolean;
  watching: boolean;
  watchError: string | null;
  paused: boolean;
  playbackPaused: boolean;
  scan: LibraryScanProgress;
  indexedFiles: number;
  reclaimableBytes: number;
}

export type MediaIndexAction =
  | 'scan'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'clear'
  | 'compact'
  | 'playing'
  | 'stopped';

export interface MediaIndexRequest {
  action: MediaIndexAction;
  session?: string | null;
}

export interface DevicePermissions {
  write: boolean;
  delete: boolean;
  downloads: boolean;
  clipboard: boolean;
}

export type DeviceAccess =
  | { mode: 'shared' }
  | { mode: 'host' }
  | { mode: 'directories'; groups: string[] };

export interface DirectoryGroup {
  id: string;
  name: string;
  paths: string[];
}

export interface ShareDevice {
  access: DeviceAccess;
  permissions: DevicePermissions;
  id: string;
  name: string;
  token: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface NetworkShareState {
  error?: string | null;
  enabled: boolean;
  port: number;
  urls: string[];
  localUrl: string | null;
}

export interface Settings extends ParseSettings {
  maxConcurrentDownloads: number;
  defaultDownloadDir: string;
  remoteRoots: SharedRootInfo[];
}

export interface SettingsPatch extends Partial<ParseSettings> {
  expectedDefaults?: [number, string];
  maxConcurrentDownloads?: number;
  defaultDownloadDir?: string;
  remoteRoots?: SharedRootInput[];
}

export interface ClipboardItem {
  id: string;
  kind: 'text' | 'link' | string;
  text: string;
  contentHash: string;
  sourceDeviceId: string | null;
  sourceName: string;
  shared: boolean;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ClipboardSettings {
  shareCaptures: boolean;
  sharingEnabled: boolean;
  autoCapture: boolean;
  maxItems: number;
  retentionDays: number;
}

export interface ClipboardList {
  limit: number;
  offset: number;
  items: ClipboardItem[];
  total: number;
  settings: ClipboardSettings;
  localAccess: boolean;
}

export interface ClipboardState {
  settings: ClipboardSettings;
  localAccess: boolean;
}

export interface ClipboardSettingsPatch {
  shareCaptures?: boolean;
  sharingEnabled?: boolean;
  autoCapture?: boolean;
  maxItems?: number;
  retentionDays?: number;
}

export interface OverviewCounts {
  parsing: number;
  queuedParse: number;
  readyParse: number;
  activeDownloads: number;
  queuedDownloads: number;
  videos: number;
  tags: number;
  historyParses: number;
  historyDownloads: number;
}

export interface ShareSummary {
  rootName: string;
  topLevelFiles: number;
  topLevelDirs: number;
}

export interface ActivityDay {
  date: string;
  done: number;
  failed: number;
  canceled: number;
}

export interface Overview {
  share: ShareSummary;
  counts: OverviewCounts;
  completedDownloads: number;
  completedBytes: number;
  recentDownloads: DownloadTask[];
  recentReady: ParseItem[];
  weekly: ActivityDay[];
}
