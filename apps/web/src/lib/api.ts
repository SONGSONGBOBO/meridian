import { getRuntime } from './runtime';
import { fileSearchQuery, type FileSearchParams } from './fileSearch';
import type {
  CheckDuplicatesRequest,
  ClipboardItem,
  ClipboardList,
  ClipboardSettingsPatch,
  ClipboardState,
  DirListing,
  DownloadHistoryPage,
  DownloadList,
  DownloadTask, DownloadPolicy, DownloadAction, TransferStorage,
  DuplicateFileRequest,
  DuplicateReport,
  FileIndexCoverCache,
  FileIndexCommand,
  FileIndexStatus,
  FileFacets,
  FileDeleteResponse,
  FileListing,
  FileSort,
  FileTextContent,
  FileTagsResponse,
  FileWriteResponse,
  LibraryItem,
  LibraryResponse,
  LibraryScanProgress,
  MediaIndexRequest,
  MediaSourceConfig,
  MediaSourceStatus,
  Overview,
  ParseHistoryPage,
  ParseAttempt,
  ParseItem,
  ParseList,
  RetryDownloadRequest,
  SearchResponse,
  Settings,
  SettingsPatch,
  StartDownloadRequest,
  SystemInfo,
  ToolsInfo,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(message: string, status: number, code = 'http_error', details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type QueryValue = string | number | boolean | null | undefined;

export function toQuery(params?: Record<string, QueryValue>): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function apiUrl(path: string, params?: Record<string, QueryValue>): string {
  return `${getRuntime().apiBase}${path}${toQuery(params)}`;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  rawBody?: Blob | ArrayBuffer;
  signal?: AbortSignal;
  keepalive?: boolean;
}

// Never silently rebind pending callbacks or a multi-file upload to a new root.
let imageThumbnails = false;
let pinnedWorkspace: string | undefined;
function workspaceChanged(): never {
  window.dispatchEvent(new Event('meridian:workspace-changed'));
  throw new ApiError('工作区已变更，请刷新后重新确认操作', 409, 'workspace_changed');
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const runtime = getRuntime();
  const headers = new Headers({ Accept: 'application/json' });
  if (runtime.token) headers.set('Authorization', `Bearer ${runtime.token}`);
  if (pinnedWorkspace && options.method && options.method !== 'GET') {
    headers.set('X-Meridian-Workspace', pinnedWorkspace);
  }
  let body: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(`${runtime.apiBase}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
      signal: options.signal,
      keepalive: options.keepalive,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接 Meridian Core，请确认服务正在运行', 0, 'network_error');
  }
  return readResponse<T>(response);
}

async function readResponse<T>(response: Response): Promise<T> {
  if (response.status === 401) {
    window.dispatchEvent(new CustomEvent('meridian:unauthorized'));
  }
  if (!response.ok) {
    let payload: { code?: string; message?: string; details?: unknown } | null = null;
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      payload = await response.json().catch(() => null);
    } else {
      const text = await response.text().catch(() => '');
      payload = text ? { message: text } : null;
    }
    if (payload?.code === 'workspace_changed') workspaceChanged();
    throw new ApiError(
      payload?.message ?? `请求失败（${response.status}）`,
      response.status,
      payload?.code ?? 'http_error',
      payload?.details,
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function duplicateReportFromError(error: unknown): DuplicateReport | null {
  if (
    error instanceof ApiError &&
    error.code === 'duplicate_detected' &&
    error.details &&
    typeof error.details === 'object' &&
    Array.isArray((error.details as DuplicateReport).items)
  ) {
    return error.details as DuplicateReport;
  }
  return null;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '发生了未知错误';
}

const videosApi = __LIBRARY__ || __DOWNLOADS__ ? {
  thumbUrl(videoId: number): string {
    const token = getRuntime().token;
    const suffix = token ? `?token=${encodeURIComponent(token)}` : '';
    return `${getRuntime().apiBase}/api/videos/${videoId}/thumb${suffix}`;
  },
} : undefined;

const parseApi = __DOWNLOADS__ ? {
  attempts: (id: string) => request<ParseAttempt[]>('/api/parse-items/' + encodeURIComponent(id) + '/attempts'),
  list: () => request<ParseList>('/api/parse-items'),
  enqueue: (urls: string[]) =>
    request<ParseItem[]>('/api/parse-items', { method: 'POST', body: { urls } }),
  retry: (id: string) => request<ParseItem>(`/api/parse-items/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  cancel: (id: string) => request<ParseItem>(`/api/parse-items/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  remove: (id: string) =>
    request<void>(`/api/parse-items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearFinished: () =>
    request<{ removed: number }>('/api/parse-items/clear-finished', { method: 'POST' }),
} : undefined;

const downloadsApi = __DOWNLOADS__ ? {
  policy: () => request<DownloadPolicy>('/api/downloads/policy'),
  savePolicy: (body: DownloadPolicy) => request<DownloadPolicy>('/api/downloads/policy', {method: 'PUT', body}),
  storage: () => request<TransferStorage>('/api/downloads/storage'),
  clean: () => request<TransferStorage>('/api/downloads/storage', {method:'DELETE'}),
  control: (id: string, action: DownloadAction) =>
    request<DownloadTask>(`/api/downloads/${encodeURIComponent(id)}/control/${action}`, {method: 'POST'}),
  list: () => request<DownloadList>('/api/downloads'),
  refreshDuplicate: (body: DuplicateFileRequest) =>
    request<{ videoId: number }>('/api/downloads/duplicates/refresh', { method: 'POST', body }),
  replaceDuplicate: (body: DuplicateFileRequest) =>
    request<DownloadTask>('/api/downloads/duplicates/replace', { method: 'POST', body }),
  check: (body: CheckDuplicatesRequest) =>
    request<DuplicateReport>('/api/downloads/check', { method: 'POST', body }),
  start: (body: StartDownloadRequest) =>
    request<DownloadTask>('/api/downloads/start', { method: 'POST', body }),
  cancel: (id: string) =>
    request<DownloadTask>(`/api/downloads/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  retry: (id: string, body: RetryDownloadRequest = {}) =>
    request<DownloadTask>(`/api/downloads/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body,
    }),
} : undefined;

const historyApi = __DOWNLOADS__ ? {
  parse: (params: number | { limit?: number; offset?: number } = {}) => {
    const options = typeof params === 'number' ? { limit: params } : params;
    return request<ParseHistoryPage>(`/api/history/parse${toQuery(options)}`);
  },
  downloads: (params: number | { limit?: number; offset?: number } = {}) => {
    const options = typeof params === 'number' ? { limit: params } : params;
    return request<DownloadHistoryPage>(`/api/history/downloads${toQuery(options)}`);
  },
  removeParse: (id: string) =>
    request<void>(`/api/history/parse/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearParse: () => request<{ removed: number }>('/api/history/parse', { method: 'DELETE' }),
  removeDownload: (id: string) =>
    request<void>(`/api/history/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearDownloads: () =>
    request<{ removed: number }>('/api/history/downloads', { method: 'DELETE' }),
} : undefined;

const libraryApi = __LIBRARY__ ? {
  list(params: {
    q?: string;
    overview?: boolean;
    uploader?: string;
    extractor?: string;
    category?: string;
    limit?: number;
    offset?: number;
  }) {
    return request<LibraryResponse>(`/api/library${toQuery({ ...params, background: true })}`);
  },
  get(id: number) {
    return request<LibraryItem>(`/api/library/${id}`);
  },
  scanStatus: () => request<LibraryScanProgress>('/api/library/scan'),
  scan() {
    return request<LibraryScanProgress>('/api/library/scan?background=true', { method: 'POST' });
  },
} : undefined;

const mediaSourcesApi = __VIDEOS__ || __LIBRARY__ ? {
  status: () => request<MediaSourceStatus>('/api/media/sources'),
  save: (config: MediaSourceConfig) =>
    request<MediaSourceStatus>('/api/media/sources', { method: 'PUT', body: config }),
  index: (body: MediaIndexRequest) =>
    request<MediaSourceStatus>('/api/media/index', { method: 'POST', body, keepalive: true }),
} : undefined;

const toolsApi = __DOWNLOADS__ ? {
  detect: () => request<ToolsInfo>('/api/tools/detect', { method: 'POST' }),
  install: (tool: 'yt-dlp' | 'ffmpeg') =>
    request<ToolsInfo>('/api/tools/install', { method: 'POST', body: { tool } }),
} : undefined;

const clipboardApi = __CLIPBOARD__ ? {
  list(params: { q?: string; limit?: number; offset?: number } = {}) {
    return request<ClipboardList>(`/api/clipboard${toQuery(params)}`);
  },
  create(body: { text: string; shared?: boolean }) {
    return request<ClipboardItem>('/api/clipboard', { method: 'POST', body });
  },
  update(id: string, body: { pinned?: boolean; shared?: boolean }) {
    return request<ClipboardItem>(`/api/clipboard/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body,
    });
  },
  remove(id: string) {
    return request<void>(`/api/clipboard/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  clear() {
    return request<{ removed: number }>('/api/clipboard', { method: 'DELETE' });
  },
  state() {
    return request<ClipboardState>('/api/clipboard/settings');
  },
  updateSettings(patch: ClipboardSettingsPatch) {
    return request<ClipboardState>('/api/clipboard/settings', {
      method: 'PATCH',
      body: patch,
    });
  },
} : undefined;

const fileIndexApi = {
  status: (signal?: AbortSignal) =>
    request<FileIndexStatus>('/api/search/index', { signal }),
  command: (command: FileIndexCommand) =>
    request<FileIndexStatus>('/api/search/index', { method: 'POST', body: command }),
  coverCache: (signal?: AbortSignal) =>
    request<FileIndexCoverCache>('/api/search/index/cover-cache', { signal }),
};

// Fail fast if a new cross-page action bypasses its feature guard.
function requireFeature<T>(api: T | undefined): T {
  if (api === undefined) throw new Error("当前版本未包含此功能");
  return api;
}

export const api = {
  system: async () => {
    const system = await request<SystemInfo>('/api/system');
    if (pinnedWorkspace && pinnedWorkspace !== system.workspaceId) workspaceChanged();
    imageThumbnails = system.imageThumbnails === true;
    pinnedWorkspace = system.workspaceId;
    return system;
  },
  systemDirs: (path?: string, signal?: AbortSignal) =>
    request<DirListing>(`/api/system/dirs${toQuery({ path })}`, { signal }),
  overview: () => request<Overview>('/api/overview'),
  eventsUrl(): string {
    const base = apiUrl('/api/events');
    const token = getRuntime().token;
    if (!token) return base;
    return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  },
  files: {
    list(params: { limit?: number; offset?: number; navigation?: boolean; around?: string; refresh?: boolean; path?: string; sort?: FileSort | string; tag?: string; author?: string; signal?: AbortSignal } = {}) {
      const { signal, ...query } = params;
      return request<FileListing>(`/api/files${toQuery(query)}`, { signal });
    },
    search(params: FileSearchParams, signal?: AbortSignal) {
      return request<SearchResponse>(`/api/files/search${fileSearchQuery(params)}`, { signal });
    },
    facets() {
      return request<FileFacets>('/api/files/facets');
    },
    rawUrl(path: string, options: { download?: boolean } = {}): string {
      const query = new URLSearchParams({ path });
      if (options.download) query.set('download', '1');
      const token = getRuntime().token;
      if (token) query.set('token', token);
      return `${getRuntime().apiBase}/api/files/raw?${query.toString()}`;
    },
    thumbUrl(path: string): string {
      const query = new URLSearchParams({ path });
      const token = getRuntime().token;
      if (token) query.set('token', token);
      return `${getRuntime().apiBase}/api/files/thumb?${query.toString()}`;
    },
    imageUrl(path: string, size: 192 | 480 | 1600, version?: number) {
      if (!imageThumbnails) return api.files.rawUrl(path);
      const url = api.files.thumbUrl(path);
      return url + '&size=' + size + (version ? '&v=' + version : '');
    },
    addTag(path: string, name: string) {
      return request<FileTagsResponse>('/api/files/tags/add', {
        method: 'POST',
        body: { path, name },
      });
    },
    removeTag(path: string, name: string) {
      return request<FileTagsResponse>('/api/files/tags/remove', {
        method: 'POST',
        body: { path, name },
      });
    },
    mkdir(path: string, name: string) {
      return request<FileWriteResponse>('/api/files/mkdir', {
        method: 'POST',
        body: { path, name },
      });
    },
    upload(path: string, file: File, signal: AbortSignal, report: (percent: number) => void) {
      const { apiBase, token } = getRuntime();
      return new Promise<FileWriteResponse>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const xhr = new XMLHttpRequest();
        xhr.open('POST', apiBase + '/api/files/upload' + toQuery({path, name: file.name}));
        if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
        if (pinnedWorkspace) xhr.setRequestHeader('X-Meridian-Workspace', pinnedWorkspace);
        const abort = () => xhr.abort();
        let previous = -1;
        xhr.upload.onprogress = e => {
          const percent = e.lengthComputable && e.total ? Math.floor(e.loaded * 100 / e.total) : 0;
          if (percent !== previous) report(previous = percent);
        };
        xhr.onload = () => {
          const response = new Response(xhr.responseText, {
            status: xhr.status, headers: { 'content-type': xhr.getResponseHeader('content-type') || '' },
          });
          resolve(readResponse<FileWriteResponse>(response));
        };
        xhr.onerror = () => reject(new ApiError('连接已断开，请检查网络', 0, 'network_error'));
        xhr.onabort = () => reject(new DOMException('已取消', 'AbortError'));
        xhr.onloadend = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        xhr.send(file);
      });
    },
    rename(path: string, newName: string) {
      return request<FileWriteResponse>('/api/files/rename', {
        method: 'POST',
        body: { path, newName },
      });
    },
    remove(path: string) {
      return request<FileDeleteResponse>(`/api/files${toQuery({ path })}`, {
        method: 'DELETE',
      });
    },
    readText(path: string) {
      return request<FileTextContent>(`/api/files/text${toQuery({ path })}`);
    },
    writeText(path: string, content: string, expectedVersion?: string) {
      return request<FileWriteResponse>('/api/files/text', {
        method: 'POST',
        body: { path, content, overwrite: expectedVersion !== undefined, expectedVersion },
      });
    },
  },
  get videos() { return requireFeature(videosApi); },
  get parse() { return requireFeature(parseApi); },
  get downloads() { return requireFeature(downloadsApi); },
  get history() { return requireFeature(historyApi); },
  get library() { return requireFeature(libraryApi); },
  get mediaSources() { return requireFeature(mediaSourcesApi); },
  get tools() { return requireFeature(toolsApi); },
  fileIndex: fileIndexApi,
  settings: {
    update: (patch: SettingsPatch) =>
      request<Settings>('/api/settings', { method: 'PATCH', body: patch }),
  },
  get clipboard() { return requireFeature(clipboardApi); },
};
