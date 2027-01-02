import { apiUrl, request, toQuery } from '../../lib/api';
import { getRuntime } from '../../lib/runtime';
import { deviceStore, isDevice } from './deviceStore';
import { exportBook } from './bookFiles';

export interface Position {
  section: number;
  sections: number;
  fraction: number;
}
export interface Mark {
  section: number;
  fraction: number;
  label: string;
}
export interface Heading {
  availability?: 'locked' | 'local' | 'saved' | 'cached' | 'online' | 'unavailable';
  canSave?: boolean;
  locked?: boolean;
  url?: string;
  section: number;
  title: string;
}
export interface Chapter extends Heading {
  sheets?: import('./siteEdition').PrintSheet[];
  originalNumber?: number;
  fingerprint?: string;
  text: string;
}
export interface Book extends Position {
  online?: {
    url: string;
    source: string;
    sourceId: string;
    downloadAllowed: boolean;
    exportTxt: boolean;
    exportEpub: boolean;
    deviceCopy: boolean;
    sourceRevision: number;
    downloadStatus: 'running' | 'paused' | 'failed' | 'retry' | null;
    retryAt: number | null;
    locked: number;
    autoDownload: boolean;
    firstOrdinal: number | null;
    lastOrdinal: number | null;
    enabled: boolean;
    cached: number;
    saved: number;
    following: boolean;
    additions: number | null;
    followError: string | null;
    job: string | null;
    owner: string | null;
    failure: string | null;
    checkedAt: number;
  } | null;
  id: string;
  title: string;
  author: string;
  originalName: string;
  format: string;
  size: number;
  groupId: number | null;
  encoding: string | null;
  addedAt: number;
  readAt: number | null;
  currentTitle: string | null;
}
export interface Group {
  id: number;
  name: string;
  count: number;
}
export interface Shelf {
  groups: Group[];
  all: number;
  ungrouped: number;
  total: number;
  books: Book[];
  resume: Book | null;
}
export type Source = File | { path: string; name: string };
const root = '/api/books';
const path = (id: string) => root + '/' + encodeURIComponent(id);

export const books = {
  list: (
    params: { q: string; sort: string; groupId: number | null; offset: number; limit: number; scope?: string },
    signal: AbortSignal,
  ) => request<Shelf>(root + toQuery(params), { signal }),
  import(source: Source, groupId: number | null) {
    type Imported = { id: string; duplicate: boolean };
    return source instanceof File
      ? request<Imported>(root + toQuery({ name: source.name, groupId }), { method: 'POST', rawBody: source })
      : request<Imported>(root + '/from-file', { method: 'POST', body: { path: source.path, groupId } });
  },
  group: (name: string, id?: number) =>
    request<number>(root + '/groups' + (id ? '/' + id : ''), {
      method: id ? 'PATCH' : 'POST',
      body: { name },
    }),
  deleteGroup: (id: number) => request<void>(root + '/groups/' + id, { method: 'DELETE' }),
  move: (ids: string[], groupId: number | null) =>
    request<void>(root + '/move', { method: 'POST', body: { ids, groupId } }),
  edit: (id: string, body: Pick<Book, 'title' | 'author' | 'groupId'>) =>
    request<void>(path(id), { method: 'PATCH', body }),
  remove: (id: string) => request<void>(path(id), { method: 'DELETE' }),
  get: (id: string, signal: AbortSignal): Promise<Book> =>
    isDevice(id)
      ? deviceStore.get(id).then((copy) => {
          if (copy.complete) return copy;
          if (!copy.edition || copy.received < 1) throw new Error('本机副本尚未完成');
          return { ...copy, sections: copy.received, section: Math.min(copy.section, copy.received - 1) };
        })
      : request<Book>(path(id), { signal }),
  contents: (id: string, start: number, q: string, signal: AbortSignal) =>
    isDevice(id)
      ? deviceStore.contents(id, start, q)
      : request<Heading[]>(path(id) + '/contents' + toQuery({ start, q }), { signal }),
  chapter: (id: string, section: number, signal: AbortSignal) =>
    isDevice(id)
      ? deviceStore.chapter(id, section)
      : request<Chapter>(path(id) + '/chapters/' + section, { signal }),
  position: (id: string, body: Position) =>
    isDevice(id)
      ? deviceStore.position(id, body).then(() => {})
      : request<void>(path(id) + '/position', { method: 'PUT', body, keepalive: true }),
  marks: (id: string) => (isDevice(id) ? deviceStore.marks(id) : request<Mark[]>(path(id) + '/marks')),
  mark: (id: string, body: Position & { label: string }, remove = false) =>
    isDevice(id)
      ? deviceStore.mark(id, body, remove)
      : request<void>(path(id) + '/marks', { method: remove ? 'DELETE' : 'POST', body }),
  original(id: string) {
    const { token } = getRuntime();
    const httpHeaders: Record<string, string> = {};
    if (token) httpHeaders.Authorization = 'Bearer ' + token;
    return { url: new URL(apiUrl(path(id) + '/original'), location.href).href, httpHeaders };
  },
  async download(book: Book) {
    if (isDevice(book.id)) throw new Error('请在本机副本中导出');
    if (book.online) return exportBook(book, 'txt');
    const { url, httpHeaders } = books.original(book.id);
    const res = await fetch(url, { headers: httpHeaders });
    if (!res.ok) throw new Error('无法下载原文件，请刷新后重试');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await res.blob());
    link.download = book.originalName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  },
};
