import { getRuntime } from './runtime';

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

export type QueryValue = string | number | boolean | null | undefined;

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

let pinnedWorkspace: string | undefined;

export function pinWorkspace(workspaceId: string | undefined): void {
  pinnedWorkspace = workspaceId;
}

export function getPinnedWorkspace(): string | undefined {
  return pinnedWorkspace;
}

export function workspaceChanged(): never {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('meridian:workspace-changed'));
  }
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

export async function readResponse<T>(response: Response): Promise<T> {
  if (response.status === 401 && typeof window !== 'undefined') {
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

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '发生了未知错误';
}
