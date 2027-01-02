import type { Book } from './api.ts';
import type { CatalogItem, CatalogMode, CatalogPage, CatalogQuery, Hit, Site } from './sources.ts';
import {
  combine,
  eligible,
  linkTerm,
  normalize,
  safeSiteUrl,
  sourceGroups,
  type SearchResult,
  type Work,
} from './sourcePolicy.ts';

export const CATALOG_PAGE_SIZE = 30;
export const CATALOG_MAX_LIMIT = 60;
export const CATALOG_MAX_RESULTS = 120;
export const CATALOG_QUERY_MAX_CHARS = 128;
export const LOCAL_PAGE_SIZE = 12;
export const LOCAL_SHELF_FETCH_LIMIT = 60;
export const LOCAL_DISPLAY_MAX = 120;
export const MAX_LOCAL_COPIES = 120;
export const ONLINE_BATCH_SIZE = 10;
export const ONLINE_CONCURRENCY = 4;

const BAD_QUERY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const BAD_FILTER_CONTROL = /[\u0000-\u001f\u007f]/;

function charCount(value: string) {
  return Array.from(value).length;
}

function queryControl(value: string) {
  return BAD_QUERY_CONTROL.test(value);
}

function filterControl(value: string) {
  return BAD_FILTER_CONTROL.test(value);
}

/** Normalize and strictly validate the HTTP catalog query contract. */
export function normalizeCatalogQuery(input: Partial<CatalogQuery> & { q?: unknown }): CatalogQuery | null {
  if (typeof input.q !== 'string') return null;
  const q = input.q.trim();
  if (!q || charCount(q) > CATALOG_QUERY_MAX_CHARS || queryControl(q)) return null;
  const rawMode = (input as { mode?: unknown }).mode;
  const mode: CatalogMode = rawMode === undefined || rawMode === null ? 'all' : (rawMode as CatalogMode);
  if (mode !== 'all' && mode !== 'title' && mode !== 'author') return null;
  let sourceId: string | null = null;
  const rawSource = (input as { sourceId?: unknown }).sourceId;
  if (rawSource !== undefined && rawSource !== null) {
    if (typeof rawSource !== 'string') return null;
    sourceId = rawSource.trim();
    if (!sourceId || charCount(sourceId) > 128 || filterControl(sourceId)) return null;
  }
  let group: string | null = null;
  const rawGroup = (input as { group?: unknown }).group;
  if (rawGroup !== undefined && rawGroup !== null) {
    if (typeof rawGroup !== 'string') return null;
    group = rawGroup.trim();
    if (!group || charCount(group) > 128 || filterControl(group)) return null;
  }
  const rawOffset = (input as { offset?: unknown }).offset;
  const offset = rawOffset === undefined || rawOffset === null ? 0 : rawOffset;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) return null;
  const rawLimit = (input as { limit?: unknown }).limit;
  const limit = rawLimit === undefined || rawLimit === null ? CATALOG_PAGE_SIZE : rawLimit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > CATALOG_MAX_LIMIT)
    return null;
  return { q, sourceId, group, mode, offset, limit };
}

export function buildCatalogQuery(
  term: string,
  options: {
    selected?: Site | null;
    group?: string;
    mode?: CatalogMode;
    offset?: number;
    limit?: number;
  } = {},
): CatalogQuery | null {
  if (linkTerm(term.trim())) return null;
  const selected = options.selected;
  if (selected && (!selected.enabled || selected.capabilities.private)) return null;
  return normalizeCatalogQuery({
    q: term,
    sourceId: selected?.id ?? null,
    group: selected ? null : options.group || null,
    mode: options.mode ?? 'all',
    offset: options.offset ?? 0,
    limit: options.limit ?? CATALOG_PAGE_SIZE,
  });
}

export type CatalogScope = {
  term: string;
  selectedId?: string;
  group?: string;
};

/** Whether an indexed item's source may appear in this aggregate/site view. */
export function catalogSourceAllowed(site: Site, scope: CatalogScope) {
  if (!site.enabled || site.capabilities.private) return false;
  if (scope.selectedId) return site.id === scope.selectedId;
  if (scope.group && !sourceGroups(site).includes(scope.group)) return false;
  if (linkTerm(scope.term || '')) {
    try {
      const origin = new URL(scope.term.trim()).origin;
      const home = site.capabilities.home || site.address;
      return !!home && new URL(home).origin === origin;
    } catch {
      return false;
    }
  }
  // Backend index policy already excluded private/disabled sources and any
  // explicit meridian.aggregate=false. Native-search aggregation is a
  // different capability, so public list-only indexes remain visible here.
  return true;
}

export function hitKey(siteId: string, url: string) {
  return siteId + '\u0000' + url;
}

export function matchesHitMode(hit: Pick<Hit, 'title' | 'author'>, term: string, mode: CatalogMode) {
  const query = normalize(term);
  if (!query) return false;
  const title = normalize(hit.title || '');
  const author = normalize(hit.author || '').replace(/^作者\s*:\s*/u, '');
  if (mode === 'title') return title === query;
  if (mode === 'author') return author.includes(query.replace(/^作者\s*:\s*/u, ''));
  return title.includes(query) || author.includes(query.replace(/^作者\s*:\s*/u, ''));
}

export type CatalogFilterOptions = CatalogScope & {
  mode?: CatalogMode;
  max?: number;
};

/** Reject stale revisions, disabled/private sources and invalid/duplicate URLs. */
export function filterCatalogItems(
  items: readonly CatalogItem[],
  sites: readonly Site[],
  options: CatalogFilterOptions,
): CatalogItem[] {
  const byId = new Map(sites.map((site) => [site.id, site]));
  const scope: CatalogScope = {
    term: options.term,
    selectedId: options.selectedId || undefined,
    group: options.group || undefined,
  };
  const mode = options.mode ?? 'all';
  const direct = linkTerm(options.term.trim());
  const max = Math.max(0, options.max ?? CATALOG_MAX_RESULTS);
  const seen = new Set<string>();
  const accepted: CatalogItem[] = [];
  for (const item of items) {
    if (accepted.length >= max) break;
    const site = byId.get(item.sourceId);
    if (!site || !catalogSourceAllowed(site, scope)) continue;
    if (item.revision !== site.revision) continue;
    const hit = item.hit;
    if (!hit || typeof hit.url !== 'string' || typeof hit.title !== 'string') continue;
    if (!safeSiteUrl(site, hit.url)) continue;
    if (!direct && !matchesHitMode(hit, options.term, mode)) continue;
    const key = hitKey(item.sourceId, hit.url);
    if (seen.has(key)) continue;
    seen.add(key);
    accepted.push(item);
  }
  return accepted;
}

export function resultHitKeys(results: readonly Pick<SearchResult, 'site' | 'hits'>[]) {
  const keys = new Set<string>();
  for (const result of results)
    for (const hit of result.hits) keys.add(hitKey(result.site.id, hit.url));
  return keys;
}

export function filterCatalogAgainstKeys(items: readonly CatalogItem[], keys: ReadonlySet<string>) {
  return items.filter((item) => !keys.has(hitKey(item.sourceId, item.hit.url)));
}

export function filterCatalogAgainstLive(
  items: readonly CatalogItem[],
  results: readonly Pick<SearchResult, 'site' | 'hits'>[],
) {
  return filterCatalogAgainstKeys(items, resultHitKeys(results));
}

export function filterSeedResultsAgainstLive(
  seeds: readonly SearchResult[],
  live: readonly Pick<SearchResult, 'site' | 'hits'>[],
): SearchResult[] {
  const keys = resultHitKeys(live);
  return seeds.flatMap((seed) => {
    const hits = seed.hits.filter((hit) => !keys.has(hitKey(seed.site.id, hit.url)));
    return hits.length ? [{ ...seed, hits }] : [];
  });
}

export type SavedLinkLike = {
  siteId: string;
  title: string;
  url: string;
  author: string;
  category?: string;
};

/** Match locally saved site bookmarks without sending titles to any site. */
export function savedLinkResults(
  saved: readonly SavedLinkLike[],
  sites: readonly Site[],
  options: { term: string; selectedId?: string; group?: string; maxPerSite?: number },
): SearchResult[] {
  const query = normalize(options.term);
  if (!query) return [];
  const byId = new Map(sites.map((site) => [site.id, site]));
  const selectedId = options.selectedId || '';
  const maxPerSite = Math.max(1, options.maxPerSite ?? 80);
  const buckets = new Map<string, Map<string, Hit>>();
  for (const item of saved) {
    const site = byId.get(item.siteId);
    if (!site || !site.enabled) continue;
    if (selectedId) {
      if (site.id !== selectedId) continue;
    } else {
      if (site.capabilities.private) continue;
      if (options.group && !sourceGroups(site).includes(options.group)) continue;
    }
    if (
      !normalize(`${item.title || ''} ${item.author || ''} ${item.category || ''}`).includes(query)
    )
      continue;
    const raw = safeSiteUrl(site, item.url);
    if (!raw) continue;
    let url = raw;
    try {
      url = sitePublicAddress(site, raw) || cleanGenericUrl(new URL(raw));
    } catch {
      continue;
    }
    const bucket = buckets.get(site.id) ?? new Map<string, Hit>();
    if (!bucket.has(url) && bucket.size < maxPerSite)
      bucket.set(url, {
        title: item.title || '',
        author: item.author || '',
        category: item.category,
        url,
        latest: '',
        intro: '',
      });
    buckets.set(site.id, bucket);
  }
  return sites
    .filter((site) => buckets.get(site.id)?.size)
    .map((site) => ({
      site,
      hits: Array.from(buckets.get(site.id)!.values()),
      local: true,
    }));
}

export function filterValidResults(
  results: readonly SearchResult[],
  sites: readonly Site[],
  selectedId = '',
): SearchResult[] {
  const byId = new Map(sites.map((site) => [site.id, site]));
  return results.flatMap((result) => {
    const site = byId.get(result.site.id);
    if (!site || !site.enabled || site.revision !== result.site.revision) return [];
    if (site.capabilities.private && site.id !== selectedId) return [];
    return [{ ...result, site }];
  });
}

export function catalogSearchResults(
  items: readonly CatalogItem[],
  sites: readonly Site[],
): SearchResult[] {
  const byId = new Map(sites.map((site) => [site.id, site]));
  const grouped = new Map<string, SearchResult>();
  for (const item of items) {
    const site = byId.get(item.sourceId);
    if (!site) continue;
    const result = grouped.get(site.id) ?? { site, hits: [], local: true };
    result.hits.push(item.hit);
    grouped.set(site.id, result);
  }
  return [...grouped.values()];
}

export function catalogWorks(
  items: readonly CatalogItem[],
  sites: readonly Site[],
  term: string,
  mode: CatalogMode,
  split: boolean,
): Work[] {
  return combine(catalogSearchResults(items, sites), term, mode, split);
}

export function catalogMetaMap(items: readonly CatalogItem[]) {
  return new Map(items.map((item) => [hitKey(item.sourceId, item.hit.url), item]));
}

export function knownWorkKey(hit: Pick<Hit, 'title' | 'author'>): string | null {
  const name = normalize(hit.title || '');
  const writer = normalize((hit.author || '').replace(/^\s*作者\s*[:：]\s*/u, ''));
  if (!name || !writer || /^(佚名|无名氏|不详|未知|匿名|unknown)$/u.test(writer)) return null;
  return JSON.stringify([name, writer]);
}

/** In merged view, matching indexed works become selectable sources of online works. */
export function mergeCatalogIntoOnline(
  works: readonly Work[],
  catalog: readonly CatalogItem[],
  sites: readonly Site[],
  split: boolean,
): { works: Work[]; indexed: CatalogItem[] } {
  if (split) {
    return {
      works: works.map((work) => ({ ...work, copies: [...work.copies] })),
      indexed: [...catalog],
    };
  }
  const byId = new Map(sites.map((site) => [site.id, site]));
  const merged = works.map((work) => ({ ...work, copies: [...work.copies] }));
  const byKey = new Map<string, number>();
  merged.forEach((work, index) => {
    for (const copy of work.copies) {
      const key = knownWorkKey(copy.hit);
      if (key && !byKey.has(key)) byKey.set(key, index);
    }
  });
  const indexed: CatalogItem[] = [];
  for (const item of catalog) {
    const site = byId.get(item.sourceId);
    if (!site) {
      indexed.push(item);
      continue;
    }
    const key = knownWorkKey(item.hit);
    const target = key ? byKey.get(key) : undefined;
    if (target === undefined) {
      indexed.push(item);
      continue;
    }
    const work = merged[target];
    // Distinct editions on the same site keep the existing separate rule.
    if (work.copies.some((copy) => copy.site.id === site.id)) {
      indexed.push(item);
      continue;
    }
    work.copies.push({ site, hit: item.hit, indexed: true });
  }
  return { works: merged, indexed };
}

export function mergeCatalogEntries(
  existing: readonly CatalogItem[],
  incoming: readonly CatalogItem[],
  max = CATALOG_MAX_RESULTS,
) {
  const merged = [...existing];
  const seen = new Set(merged.map((item) => hitKey(item.sourceId, item.hit.url)));
  for (const item of incoming) {
    if (merged.length >= max) break;
    const key = hitKey(item.sourceId, item.hit.url);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

export function catalogPageState(
  previous: readonly CatalogItem[],
  page: CatalogPage,
  sites: readonly Site[],
  options: CatalogFilterOptions & { offset: number },
) {
  const max = options.max ?? CATALOG_MAX_RESULTS;
  const accepted = filterCatalogItems(page.items, sites, { ...options, max });
  const items = mergeCatalogEntries(previous, accepted, max);
  return {
    items,
    nextOffset: options.offset + page.items.length,
    hasMore: page.hasMore && page.items.length > 0 && items.length < max,
  };
}

export type LocalBook = Pick<Book, 'id' | 'title' | 'author'> & {
  originalName?: string;
  format?: string;
  online?: { sourceId?: string; source?: string } | null;
  privateCopy?: boolean;
  edition?: { siteId?: string } | null;
  originKey?: string;
};

export type LocalCopy = {
  kind: 'shelf' | 'device';
  book: LocalBook;
  siteId: string;
};

export type LocalScope = CatalogScope & {
  mode?: CatalogMode;
  privateAllowed?: ReadonlySet<string>;
  max?: number;
};

export function localBookSiteId(book: LocalBook) {
  return (
    book.online?.sourceId ||
    book.edition?.siteId ||
    (book.originKey && book.originKey.split('|')[0]) ||
    ''
  );
}

export function matchesLocalBook(book: LocalBook, term: string, mode: CatalogMode = 'all') {
  const query = normalize(term);
  if (!query) return false;
  const title = normalize(book.title || '');
  const author = normalize(book.author || '');
  if (mode === 'title') return title === query;
  if (mode === 'author') return author.includes(query);
  return (
    title.includes(query) ||
    author.includes(query) ||
    normalize(book.originalName || '').includes(query)
  );
}

/** Filter local shelf rows and device copies by source, group and privacy. */
export function filterLocalBooks(
  books: readonly LocalBook[],
  sites: readonly Site[],
  options: LocalScope,
): LocalBook[] {
  const byId = new Map(sites.map((site) => [site.id, site]));
  const selectedId = options.selectedId || '';
  const selected = selectedId ? byId.get(selectedId) : undefined;
  const selectedPrivate = !!selected?.capabilities.private;
  const mode = options.mode ?? 'all';
  const max = Math.max(0, options.max ?? MAX_LOCAL_COPIES);
  const out: LocalBook[] = [];
  for (const book of books) {
    if (out.length >= max) break;
    const siteId = localBookSiteId(book);
    const site = siteId ? byId.get(siteId) : undefined;
    if (book.privateCopy) {
      if (!selectedPrivate || siteId !== selectedId) continue;
      if (!options.privateAllowed?.has(book.id)) continue;
    }
    if (selectedId) {
      if (siteId !== selectedId) continue;
    } else if (options.group) {
      if (
        !site ||
        !site.enabled ||
        site.capabilities.private ||
        !sourceGroups(site).includes(options.group)
      )
        continue;
    } else if (site?.capabilities.private) {
      continue;
    }
    if (!matchesLocalBook(book, options.term, mode)) continue;
    out.push(book);
  }
  return out;
}

export function mergeLocalCopies(
  existing: readonly LocalCopy[],
  incoming: readonly LocalCopy[],
  max = MAX_LOCAL_COPIES,
) {
  const merged = [...existing];
  const seen = new Set(merged.map((copy) => copy.book.id));
  for (const copy of incoming) {
    if (merged.length >= max) break;
    if (seen.has(copy.book.id)) continue;
    seen.add(copy.book.id);
    merged.push(copy);
  }
  return merged;
}

export type OnlinePlan = {
  eligible: Site[];
  targets: Site[];
  seen: number;
  total: number;
};

/** Plan one progressive online batch, or none when local-only is active. */
export function planOnlineSearch(
  sites: Site[],
  options: {
    selectedId?: string;
    term: string;
    group?: string;
    localOnly: boolean;
    page?: number;
    start?: number;
    batch?: number;
  },
): OnlinePlan {
  if (options.localOnly) return { eligible: [], targets: [], seen: 0, total: 0 };
  const page = options.page ?? 1;
  const candidates = eligible(sites, options.selectedId || '', options.term, options.group || '').filter(
    (site) => page === 1 || site.capabilities.paged,
  );
  const start = Math.max(0, options.start ?? 0);
  const batch = Math.max(1, options.batch ?? ONLINE_BATCH_SIZE);
  return {
    eligible: candidates,
    targets: candidates.slice(start, start + batch),
    seen: Math.min(candidates.length, start + batch),
    total: candidates.length,
  };
}

export type SiteBatchOptions = {
  concurrency?: number;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  search: (site: Site, index: number) => Promise<Hit[]>;
  onResult: (result: SearchResult, site: Site, index: number) => void;
};

/** Run sites independently with bounded concurrency and stale/cancel guards. */
export async function runSiteBatch(targets: readonly Site[], options: SiteBatchOptions) {
  if (!targets.length) return;
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? ONLINE_CONCURRENCY, targets.length),
  );
  const cancelled = () => Boolean(options.signal?.aborted) || options.isCurrent?.() === false;
  let cursor = 0;
  async function worker() {
    while (!cancelled()) {
      const index = cursor++;
      if (index >= targets.length) return;
      const site = targets[index];
      let result: SearchResult;
      try {
        const hits = await options.search(site, index);
        if (cancelled()) return;
        result = { site, hits };
      } catch (error) {
        if (cancelled()) return;
        result = {
          site,
          hits: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
      options.onResult(result, site, index);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

export function appendUniqueLiveResult(
  previous: readonly SearchResult[],
  result: SearchResult,
): SearchResult[] {
  const existing = previous.find((entry) => !entry.local && entry.site.id === result.site.id);
  if (!existing) return [...previous, result];
  const others = previous.filter(
    (entry) => entry.local || entry.site.id !== result.site.id,
  );
  const brought = existing.brought ? existing.hits : [];
  const freshUrls = new Set(result.hits.map((hit) => hit.url));
  const hits = [...result.hits, ...brought.filter((hit) => !freshUrls.has(hit.url))].slice(0, 180);
  return [...others, { ...result, hits, brought: existing.brought }];
}

/** For online previews, strip URL credentials/fragments and never send private terms. */
export function sanitizeDirectQuery(term: string, sites: readonly Site[]) {
  const trimmed = term.trim();
  if (!linkTerm(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    const origin = url.origin;
    const match = sites.find((site) => {
      if (!site.enabled) return false;
      try {
        return new URL(site.capabilities.home || site.address).origin === origin;
      } catch {
        return false;
      }
    });
    if (match) {
      const publicPage = sitePublicAddress(match, url.href);
      if (publicPage) return publicPage;
    }
    return cleanGenericUrl(url);
  } catch {
    return '';
  }
}

const SENSITIVE_QUERY =
  /^(?:token|access_?token|auth|authorization|session|sessionid|cookie|password|passwd|pwd|secret|sign|signature|key|api_?key|ticket|code|login|invite|share|share_?token|from|source|ref|referrer|utm_.*)$/i;

function cleanGenericUrl(url: URL) {
  url.hash = '';
  for (const key of [...url.searchParams.keys()])
    if (SENSITIVE_QUERY.test(key)) url.searchParams.delete(key);
  return url.origin + url.pathname + url.search;
}

function sitePublicAddress(site: Site, href: string) {
  // Only known original-site paths are canonicalized here; generic sources
  // keep their same-origin query because it may select the work.
  try {
    const home = new URL(site.capabilities.home || site.address).origin;
    const url = new URL(href);
    if (url.origin !== home || url.username || url.password) return '';
    if (home === 'https://fanqienovel.com' || home === 'https://chun18.com') {
      return home + url.pathname.replace(/\/+$/, '');
    }
    return '';
  } catch {
    return '';
  }
}
