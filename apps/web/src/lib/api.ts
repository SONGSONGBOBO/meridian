import { getRuntime } from './runtime';
import type {
  CheckDuplicatesRequest,
  DirListing,
  DownloadHistoryPage,
  DownloadList,
  DownloadTask,
  DuplicateReport,
  FileFacets,
  FileListing,
  FileSort,
  FileTagsResponse,
  LibraryResponse,
  Overview,
  ParseHistoryPage,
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

function toQuery(params?: Record<string, QueryValue>): string {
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
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const runtime = getRuntime();
  const headers = new Headers({ Accept: 'application/json' });
  if (runtime.token) headers.set('Authorization', `Bearer ${runtime.token}`);
  let body: string | undefined;
  if (options.body !== undefined) {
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
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接 Meridian Core，请确认服务正在运行', 0, 'network_error');
  }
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

export const api = {
  system: () => request<SystemInfo>('/api/system'),
  systemDirs: (path?: string) => request<DirListing>(`/api/system/dirs${toQuery({ path })}`),
  overview: () => request<Overview>('/api/overview'),
  eventsUrl(): string {
    const base = apiUrl('/api/events');
    const token = getRuntime().token;
    if (!token) return base;
    return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  },
  files: {
    list(params: { path?: string; sort?: FileSort | string; tag?: string; author?: string } = {}) {
      return request<FileListing>(`/api/files${toQuery(params)}`);
    },
    search(params: { path?: string; q: string; limit?: number }) {
      return request<SearchResponse>(`/api/files/search${toQuery(params)}`);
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
    /** Absolute URL usable from other devices on the same network / copied to clipboard. */
    absoluteRawUrl(path: string, options: { download?: boolean } = {}): string {
      const raw = api.files.rawUrl(path, options);
      try {
        return new URL(raw, window.location.origin).toString();
      } catch {
        return raw;
      }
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
  },
  videos: {
    thumbUrl(videoId: number): string {
      const token = getRuntime().token;
      const suffix = token ? `?token=${encodeURIComponent(token)}` : '';
      return `${getRuntime().apiBase}/api/videos/${videoId}/thumb${suffix}`;
    },
  },
  parse: {
    list: () => request<ParseList>('/api/parse-items'),
    enqueue: (urls: string[]) =>
      request<ParseItem[]>('/api/parse-items', { method: 'POST', body: { urls } }),
    retry: (id: string) => request<ParseItem>(`/api/parse-items/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
    cancel: (id: string) => request<ParseItem>(`/api/parse-items/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
    remove: (id: string) =>
      request<void>(`/api/parse-items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    clearFinished: () =>
      request<{ removed: number }>('/api/parse-items/clear-finished', { method: 'POST' }),
  },
  downloads: {
    list: () => request<DownloadList>('/api/downloads'),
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
  },
  history: {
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
  },
  library: {
    list(params: {
      q?: string;
      uploader?: string;
      extractor?: string;
      category?: string;
      limit?: number;
      offset?: number;
    }) {
      return request<LibraryResponse>(`/api/library${toQuery(params)}`);
    },
  },
  tools: {
    detect: () => request<ToolsInfo>('/api/tools/detect', { method: 'POST' }),
    install: (tool: 'yt-dlp' | 'ffmpeg') =>
      request<ToolsInfo>('/api/tools/install', { method: 'POST', body: { tool } }),
  },
  settings: {
    update: (patch: SettingsPatch) =>
      request<Settings>('/api/settings', { method: 'PATCH', body: patch }),
  },
};
