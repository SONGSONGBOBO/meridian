import { request } from '../../lib/http';
import type { Book } from './api';

export interface Definition {
  name: string;
  address: string;
  kind: number;
  group: string;
  issue: string | null;
  searchable: boolean;
}
export interface Site extends Definition {
  id: string;
  enabled: boolean;
  revision: number;
  books: number;
  canRevert: boolean;
}
export interface Hit {
  title: string;
  author: string;
  latest: string;
  intro: string;
  url: string;
}
export interface Preview {
  token: string;
  book: Hit;
  chapters: number;
  sample: string[];
  files: string[];
  existing: string | null;
}
interface Report {
  entries: Definition[];
  saved: number;
  unchanged: number;
  skipped: number;
}
const base = '/api/books/sources';
export const sourceApi = {
  list: () => request<Site[]>(base),
  import: (file: Blob, commit = false, compatibleOnly = false) =>
    request<Report>(base + '/import?commit=' + commit + (compatibleOnly ? '&compatibleOnly=true' : ''), {
      method: 'POST',
      rawBody: file,
    }),
  remote: (path: string) => request<unknown[]>(base + '/remote', { method: 'POST', body: { path } }),
  suggest: (path: string) => request<unknown>(base + '/suggest', { method: 'POST', body: { path } }),
  raw: (id: string, previous = false) =>
    request<Record<string, unknown>>(base + '/' + id + '?previous=' + previous),
  toggle: (site: Site) =>
    request<void>(base + '/' + site.id, {
      method: 'PATCH',
      body: { enabled: !site.enabled, revision: site.revision },
    }),
  remove: (id: string) => request<void>(base + '/' + id, { method: 'DELETE' }),
  search: (id: string, q: string, page: number, signal: AbortSignal) =>
    request<Hit[]>(base + '/' + id + '/search', { method: 'POST', body: { q, page }, signal }),
  preview: (id: string, entry: Hit, signal: AbortSignal) =>
    request<Preview>(base + '/' + id + '/preview', { method: 'POST', body: entry, signal }),
  sample: (token: string, signal: AbortSignal) =>
    request<string>('/api/books/excerpt/' + token, { method: 'POST', signal }),
  collect: (token: string, groupId: number | null, file?: number) =>
    request<{ id: string; duplicate: boolean }>('/api/books/collect', {
      method: 'POST',
      body: { token, groupId, file },
    }),
  follow: (book: Book) =>
    request<void>('/api/books/' + book.id + '/follow', { method: 'POST', body: !book.online?.following }),
  manage: (book: Book, action: 'refresh' | 'cache' | 'pause' | 'clear') =>
    request<number | null>('/api/books/' + book.id + '/' + (action === 'clear' ? 'cache' : action), {
      method: action === 'clear' ? 'DELETE' : 'POST',
    }),
};
