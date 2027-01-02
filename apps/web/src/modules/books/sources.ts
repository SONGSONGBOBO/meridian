import { request } from '../../lib/http';
import type { Book } from './api';
import { publicAddress, lookupAddress } from './originPolicy';

export interface Capabilities {
  reader: boolean;
  contentMode: 'text' | 'file' | 'website';
  searchMode: 'native' | 'website' | 'none';
  embeddedReader: boolean;
  publicArticle: boolean;
  articleTxt?: boolean;
  exportTxt: boolean;
  exportEpub: boolean;
  deviceCopy: boolean;
  catalog: boolean;
  download: boolean;
  private: boolean;
  aggregate: boolean;
  channels: number;
  paged: boolean;
  home: string;
  exploreIssue?: string | null;
  loginUrl?: string | null;
  searchPage?: string | null;
}
export interface Channel {
  id: number;
  title: string;
  kind: 'pick' | 'category' | 'rank' | 'new' | 'update';
  paged: boolean;
  external: string | null;
}
export interface SourceMenu {
  revision: number;
  channels: Channel[];
  health: { action: string; checkedAt: number; elapsedMs: number; failures: number; issue: string | null }[];
  catalog?: {
    indexable: boolean;
    reason: string | null;
    groups: { key: number; channel: number; channels: number[] }[];
  };
}
export interface Feed {
  sections: { channel: Channel; books: Hit[]; issue: string | null }[];
  cached: boolean;
  fetchedAt: number;
  warning: string | null;
  catalogUpdated?: boolean;
}
export interface Edition {
  id: string;
  title: string;
  author: string;
  source: string;
  sections: number;
  linked: boolean;
  enabled: boolean;
  saved: number;
  current: string;
}
export interface ReadingVersion {
  book: Book;
  confirmed: boolean;
  authorMatches: boolean;
  chapterMatches: number;
  compared: number;
  suggested: number | null;
  score: number;
}
export interface TransferPlan {
  targetId: string;
  section: number;
  title: string;
  fromSection: number;
  fromReadAt: number | null;
  toReadAt: number | null;
  suggested: number | null;
  targetSections: number;
  targetCurrent: number;
  currentTitle: string;
}
export type Choice = { site: Site; hit: Hit; resumeId?: string; indexed?: boolean };
export interface Definition {
  name: string;
  address: string;
  kind: number;
  group: string;
  issue: string | null;
  searchable: boolean;
  capabilities: Capabilities;
}
export interface Site extends Definition {
  id: string;
  enabled: boolean;
  revision: number;
  books: number;
  priority: number;
  errors: number;
  canRevert: boolean;
}
export interface Hit {
  startUrl?: string;
  title: string;
  author: string;
  latest: string;
  category?: string;
  cover?: string;
  words?: string;
  score?: string;
  intro: string;
  url: string;
}
export type CatalogMode = 'all' | 'title' | 'author';
export interface CatalogQuery {
  q: string;
  sourceId?: string | null;
  group?: string | null;
  mode?: CatalogMode;
  offset?: number;
  limit?: number;
}
export interface CatalogItem {
  sourceId: string;
  revision: number;
  hit: Hit;
  seenAt: number;
  channelId: number;
  channelTitle: string;
}
export interface CatalogPage {
  items: CatalogItem[];
  hasMore: boolean;
}
export interface CatalogSourceStatus {
  sourceId: string;
  revision: number;
  books: number;
  channels: number;
  updatedAt: number;
}
export interface CatalogStatus {
  sources: CatalogSourceStatus[];
}
export interface OriginChapter {
  title: string;
  url: string;
  locked: boolean;
  page?: number;
}
export interface OriginCatalog {
  ticket: string;
  pages: number;
  pageSize: number;
  startPage: number;
  total: number;
}
export interface Preview {
  siteCatalog?: OriginCatalog | null;
  token: string;
  book: Hit;
  chapters: number;
  sample: string[];
  firstLocked: boolean;
  locked: number;
  siteLinks: OriginChapter[];
  siteMore: string | null;
  files: string[];
  existing: string | null;
}
// A pasted work/reader link already needs the full metadata response. Reuse
// it for the first open without serializing the private ticket into a hit.
const preparedPreviews = new WeakMap<Hit, { data: Preview; at: number }>();
export function preparedPreview(hit: Hit) {
  const entry = preparedPreviews.get(hit);
  return entry && Date.now() - entry.at < 120_000 ? entry : undefined;
}
export async function resolveSiteHit(site: Site, url: string, signal: AbortSignal) {
  const target = publicAddress(site, url);
  if (!target) throw new Error('请使用本站的作品、章节或目录网址');
  const details = await sourceApi.preview(
    site.id,
    { url: lookupAddress(target), title: '', author: '', latest: '', intro: '' },
    signal,
  );
  const hit = { ...details.book };
  preparedPreviews.set(hit, { data: details, at: Date.now() });
  return hit;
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
  menu: (id: string, signal?: AbortSignal) => request<SourceMenu>(base + '/' + id + '/menu', { signal }),
  explore: (site: Site, channel: number, page: number, refresh: boolean, signal?: AbortSignal) =>
    request<Feed>(base + '/' + site.id + '/explore', {
      method: 'POST',
      body: { channel, page, revision: site.revision, refresh },
      signal,
    }),
  priority: (site: Site, priority: number) =>
    request<void>(base + '/' + site.id + '/priority', {
      method: 'PATCH',
      body: { revision: site.revision, priority },
    }),
  editions: (id: string, signal: AbortSignal) =>
    request<Edition[]>('/api/books/' + id + '/editions', { signal }),
  plan: (id: string, target: string, signal: AbortSignal) =>
    request<TransferPlan>('/api/books/' + id + '/editions/' + target, { signal }),
  switchEdition: (id: string, plan: TransferPlan) =>
    request<void>('/api/books/' + id + '/editions', { method: 'POST', body: plan }),
  range: (id: string, first: number, last: number) =>
    request<void>('/api/books/' + id + '/range', { method: 'POST', body: { first, last } }),
  autoDownload: (id: string, on: boolean) =>
    request<void>('/api/books/' + id + '/auto-download', { method: 'POST', body: on }),
  versions: (site: Site, ticket: string, signal: AbortSignal, chapter?: string) =>
    request<ReadingVersion[]>(base + '/' + site.id + '/versions', {
      method: 'POST',
      body: { ticket, chapter },
      signal,
    }),
  associate: (id: string, source: string, ticket: string, remove = false) =>
    request<void>('/api/books/' + id + '/association', { method: 'PUT', body: { source, ticket, remove } }),
  publicArticle: (id: string, input: import('./siteEdition').ArticleRequest, signal: AbortSignal) =>
    request<import('./siteEdition').PublicArticle>(base + '/' + id + '/article', {
      method: 'POST',
      body: input,
      signal,
    }),
  catalog: (id: string, ticket: string, page: number, signal: AbortSignal) =>
    request<{ page: number; chapters: OriginChapter[] }>(base + '/' + id + '/catalog', {
      method: 'POST',
      body: { ticket, page },
      signal,
    }),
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

export const catalogApi = {
  search: (query: CatalogQuery, signal: AbortSignal) =>
    request<CatalogPage>('/api/books/catalog/search', { method: 'POST', body: query, signal }),
  status: (signal?: AbortSignal) =>
    request<CatalogStatus>('/api/books/catalog/status', { signal }),
  clear: (sourceId?: string) =>
    request<{ removed: number }>(
      '/api/books/catalog' + (sourceId === undefined ? '' : '?sourceId=' + encodeURIComponent(sourceId)),
      { method: 'DELETE' },
    ),
};
