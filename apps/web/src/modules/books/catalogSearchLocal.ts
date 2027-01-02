import type { QueryClient } from '@tanstack/react-query';
import { books } from './api';
import { deviceStore, type DeviceCopy } from './deviceStore';
import { catalogApi, type CatalogPage, type Feed, type Hit, type Site } from './sources';
import {
  buildCatalogQuery,
  CATALOG_PAGE_SIZE,
  LOCAL_SHELF_FETCH_LIMIT,
  localBookSiteId,
  matchesLocalBook,
  MAX_LOCAL_COPIES,
  savedLinkResults,
  type SavedLinkLike,
} from './catalogSearch';
import {
  matchesInLists,
  sourceGroups,
  type SearchMode,
  type SearchResult,
} from './sourcePolicy';

export async function fetchLocalShelf(query: string, offset: number, signal: AbortSignal) {
  return books.list(
    {
      groupId: null,
      q: query,
      offset,
      limit: LOCAL_SHELF_FETCH_LIMIT,
      sort: 'recent',
    },
    signal,
  );
}

export async function fetchCatalogPage(
  input: {
    query: string;
    mode: SearchMode;
    offset: number;
    group: string;
    selectedSite: Site | null;
    siteId: string;
  },
  signal: AbortSignal,
): Promise<CatalogPage | null> {
  if (input.siteId && !input.selectedSite) return null;
  const query = buildCatalogQuery(input.query, {
    selected: input.selectedSite,
    group: input.group,
    mode: input.mode,
    offset: input.offset,
    limit: CATALOG_PAGE_SIZE,
  });
  if (!query) return null;
  return catalogApi.search(query, signal);
}

export async function loadAuthorizedDeviceCopies(input: {
  query: string;
  mode: SearchMode;
  selectedId: string;
  group: string;
  sites: readonly Site[];
  signal: AbortSignal;
  isCurrent: () => boolean;
}): Promise<DeviceCopy[]> {
  try {
    const copies = await deviceStore.list();
    if (!input.isCurrent()) return [];
    if (!copies.length) return [];
    const byId = new Map(input.sites.map((site) => [site.id, site]));
    const selectedSite = byId.get(input.selectedId);
    const scoped = copies.filter((copy) => {
      const siteId = localBookSiteId(copy);
      if (copy.privateCopy && !selectedSite?.capabilities.private) return false;
      if (input.selectedId) return siteId === input.selectedId;
      const site = siteId ? byId.get(siteId) : undefined;
      if (input.group)
        return (
          !!site &&
          site.enabled &&
          !site.capabilities.private &&
          sourceGroups(site).includes(input.group)
        );
      if (site?.capabilities.private) return false;
      return true;
    });
    const matching = scoped
      .filter((copy) => matchesLocalBook(copy, input.query, input.mode))
      .slice(0, MAX_LOCAL_COPIES * 2);
    const authorized: DeviceCopy[] = [];
    for (const copy of matching) {
      if (!input.isCurrent()) return [];
      if (authorized.length === MAX_LOCAL_COPIES) break;
      if (!copy.privateCopy) {
        authorized.push(copy);
        continue;
      }
      if (!selectedSite?.capabilities.private || localBookSiteId(copy) !== selectedSite.id) continue;
      try {
        await deviceStore.get(copy.id);
        if (input.isCurrent()) authorized.push(copy);
      } catch {
        // A locked private copy stays out of search until confirmed in its shelf.
      }
    }
    return authorized;
  } catch {
    // IndexedDB may be unavailable; host shelf and index results remain usable.
    return [];
  }
}

export function collectListSeeds(
  client: QueryClient,
  sites: readonly Site[],
  saved: readonly SavedLinkLike[],
  input: { query: string; siteId: string; group: string; shelf: boolean },
): SearchResult[] {
  const { query, siteId, group, shelf } = input;
  const hits = new Map<string, Map<string, Hit>>();
  const scanned = new Set<Feed>();
  const sitePool = siteId
    ? sites
    : group
      ? sites.filter((site) => !site.capabilities.private && sourceGroups(site).includes(group))
      : sites;
  const scopedIds = new Set(sitePool.map((site) => site.id));
  const allowed = new Set(
    sitePool
      .filter(
        (site) =>
          site.enabled &&
          !site.searchable &&
          !site.capabilities.private &&
          (siteId ? site.id === siteId : true),
      )
      .map((site) => site.id + ':' + site.revision),
  );
  if (siteId || shelf) {
    const localMatches = savedLinkResults(saved, sitePool, {
      term: query,
      selectedId: siteId,
      group: siteId ? '' : group,
    });
    for (const { site, hits: matched } of localMatches) {
      const bucket = hits.get(site.id) ?? new Map<string, Hit>();
      for (const hit of matched) bucket.set(hit.url, hit);
      hits.set(site.id, bucket);
    }
  }
  for (const [key, feed] of client.getQueriesData<Feed>({ queryKey: ['book-feed'] })) {
    const id = String(key[1]);
    if (!scopedIds.has(id) || !feed || scanned.has(feed) || !allowed.has(id + ':' + key[2])) continue;
    scanned.add(feed);
    const bucket = hits.get(id) ?? new Map<string, Hit>();
    for (const hit of matchesInLists(feed.sections, query)) bucket.set(hit.url, hit);
    hits.set(id, bucket);
  }
  return sites
    .filter((site) => hits.get(site.id)?.size)
    .map((site) => ({
      site,
      hits: Array.from(hits.get(site.id)!.values()).slice(0, 80),
      local: true,
    }));
}
