import { ApiError, apiUrl, getPinnedWorkspace, readResponse, workspaceChanged } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import type { Book, Check, Directory, Draft, Hit, Page, Summary, Shelf, Saved, Mark } from './model';
import type { Media, Ticket } from './playerModel';

export function problem(e: unknown) {
  if (e instanceof ApiError) {
    if (e.code === 'workspace_changed') return '工作区已切换，请刷新后重新操作。';
    if (e.status === 413) return '来源内容过大，请拆分片单。';
    if (e.status === 401) return '连接已失效，请重新连接主机。';
    if (e.status === 403) return '此设备无权使用这项功能。';
    if (e.status === 404) return '片源已变化、授权被撤销或搜索结果已过期，请重新搜索。';
    if (e.status === 409) return e.code === 'conflict' ? e.message : '片源已变化，请刷新后重试。';
    if (
      e.status === 400 &&
      e.code === 'bad_request' &&
      !/https?:\/\/\S|token=|cookie|^[{[]/i.test(e.message)
    )
      return e.message.slice(0, 168);
    if (e.status === 422) return '条目格式或版本号有误。';
  }
  return '连接或加载失败，请检查主机和片源后重试。';
}
export function createApi(workspace: string, binding?: string) {
  function pin() {
    if (!workspace || (getPinnedWorkspace() && getPinnedWorkspace() !== workspace)) workspaceChanged();
  }
  async function call(
    path: string,
    method: string,
    body?: unknown,
    signal?: AbortSignal,
    keepalive = false,
  ) {
    pin();
    const { token } = getRuntime();
    const headers = new Headers({ 'X-Meridian-Workspace': workspace });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (binding && ['shelf', 'mark', 'revisit', 'forget'].includes(path)) {
      headers.set('X-Meridian-Personal', binding);
    }
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const r = await fetch(apiUrl('/api/vod/' + path), {
      method,
      headers,
      signal,
      keepalive,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    pin();
    return r;
  }
  async function send<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
    method = 'POST',
  ): Promise<T> {
    const value = await readResponse<T>(await call(path, method, body, signal));
    pin();
    return value;
  }
  // Serialize progress, ended and explicit follow operations in arrival order.
  // Network completions may otherwise undo the viewer's most recent action.
  let writing: Promise<unknown> = Promise.resolve();
  const queue = <T>(op: () => Promise<T>) => {
    const item = writing.then(op, op);
    writing = item.catch(() => {});
    return item;
  };
  const api = {
    index: (id: string, reset: boolean) =>
      queue(() => send<{ item: Saved }>('mark', { id, action: 'index', value: reset })),
    shelf: async (signal?: AbortSignal) => {
      await writing;
      return send<Shelf>('shelf', undefined, signal, 'GET');
    },
    mark: (id: string, patch: Mark) =>
      queue(async () => {
        const body = { id, ...patch };
        if (patch.action === 'progress') {
          const res = await call('mark', 'POST', body, undefined, true);
          pin();
          return readResponse<{ item: Saved | null }>(res);
        }
        return send<{ item: Saved | null }>('mark', body);
      }),
    forget: (uid: string) => queue(() => send('forget', { uid })),
    revisit: (uid: string, signal?: AbortSignal) => send<Book>('revisit', { uid }, signal),
    updates: (uid: string, signal?: AbortSignal) =>
      send<{ item: Saved }>('revisit', { uid, checkOnly: true }, signal),
    list: async (signal?: AbortSignal) => {
      const data = await send<Directory>('sources', undefined, signal, 'GET');
      if (data.workspaceId !== workspace) workspaceChanged();
      return data;
    },
    edit: (id: string, signal: AbortSignal) => send<Draft>('sources/' + id, undefined, signal, 'GET'),
    check: (draft: Draft, signal: AbortSignal) => send<Check>('sources/check', draft, signal),
    save: (draft: Draft, id?: string) =>
      send<{ id: string; version: string; count: number; skipped?: number }>(
        'sources' + (id ? '/' + id : ''),
        draft,
        undefined,
        id ? 'PUT' : 'POST',
      ),
    remove: (s: Summary) => send('sources/' + s.id, { version: s.version }, undefined, 'DELETE'),
    refresh: (s: Summary) => send('sources/' + s.id + '/refresh', { version: s.version }),
    search: (s: Summary, keyword: string, page: number, signal: AbortSignal, cached = false) =>
      send<Page>(
        'search',
        { sourceId: s.id, version: s.version, keyword, page, ...(cached ? { cached: true } : {}) },
        signal,
      ),
    open: (hits: Hit[], signal: AbortSignal) =>
      send<Book>(
        'open',
        {
          confirmSameEdition: hits.length > 1,
          items: hits.map(({ batch, index }) => ({ batch, index })),
        },
        signal,
      ),
    probe: (id: string, index: number, line: number, signal: AbortSignal) =>
      send<Media>('probe', { id, index, line }, signal),
    poster: async (hit: Hit, signal: AbortSignal) => {
      const res = await call('poster/' + hit.batch + '/' + hit.index, 'GET', undefined, signal);
      if (!res.ok) return null;
      const blob = await res.blob();
      return blob.size <= 2097152 && ['image/png', 'image/webp', 'image/jpeg'].includes(blob.type)
        ? blob
        : null;
    },
    play: async (id: string, index: number, line: number, height: number) => {
      const ticket = await send<Ticket>('play', { id, index, line, height });
      if (
        !/^[a-f0-9]{32}$/.test(ticket.ticket) ||
        !['mp4', 'hls', 'webm'].includes(ticket.format) ||
        ticket.url !==
          '/api/vod/stream/' + ticket.ticket + '/0.' + (ticket.format === 'hls' ? 'm3u8' : ticket.format)
      )
        throw new Error('Invalid playback session');
      return { ...ticket, url: apiUrl(ticket.url) };
    },
    release: (ticket: string) => {
      void call('stop', 'POST', { ticket }, undefined, true).catch(() => {});
    },
    feedback: (
      ticket: string,
      firstFrameMs: number,
      width: number,
      height: number,
      success: boolean,
    ) => {
      void call(
        'feedback',
        'POST',
        { ticket, firstFrameMs: Math.min(Math.round(firstFrameMs), 180000), width, height, success },
        undefined,
        true,
      ).catch(() => {});
    },
    message: problem,
  };
  return api;
}
export type VodApi = ReturnType<typeof createApi>;
