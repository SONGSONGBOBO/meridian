import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams, useOutletContext } from 'react-router-dom';
import {
  ChevronRight,
  Clock3,
  ExternalLink,
  Globe2,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import { Input } from '../../components/ui/input';
import { Button } from '../../components/ui/button';
import { errorMessage } from '../../lib/http';
import type { Book } from './api';
import {
  resolveSiteHit,
  sourceApi,
  type CatalogItem,
  type Choice,
  type Hit,
  type Site,
} from './sources';
import type { DeviceCopy } from './deviceStore';
import { useSourceExamples } from './sourceExamples';
import {
  combine,
  adultSite,
  eligible,
  linkTerm,
  matchesInLists,
  normalize,
  sourceGroups,
  updateHistory,
  websiteSearch,
  searchBatch,
  type SearchMode,
  type SearchResult,
} from './sourcePolicy';
import {
  buildCatalogQuery,
  appendUniqueLiveResult,
  catalogMetaMap,
  catalogPageState,
  catalogWorks,
  CATALOG_MAX_RESULTS,
  CATALOG_PAGE_SIZE,
  filterCatalogAgainstKeys,
  filterCatalogItems,
  filterLocalBooks,
  filterSeedResultsAgainstLive,
  filterValidResults,
  LOCAL_DISPLAY_MAX,
  LOCAL_PAGE_SIZE,
  localBookSiteId,
  mergeCatalogIntoOnline,
  mergeLocalCopies,
  planOnlineSearch,
  resultHitKeys,
  runSiteBatch,
  sanitizeDirectQuery,
  type LocalCopy,
} from './catalogSearch';
import {
  collectListSeeds,
  fetchCatalogPage,
  fetchLocalShelf,
  loadAuthorizedDeviceCopies,
} from './catalogSearchLocal';
import { readStorage, writeStorage } from './reading';
import type { PickBook } from './BookTiles';
import { CatalogResults } from './catalogSearchResults';
import type { SystemInfo } from '../../lib/types';
import { systemBrowser, canIsolate, SiteLink } from './SiteAccess';
import { OriginSearch, readBookSelection, PickerStatus, useSitePicker } from './OriginSearch';
import { useSiteLinks } from './localLibrary';
import { lookupAddress, originalSite, pastedAddresses } from './originPolicy';
import { toast } from 'sonner';
import './catalogSearch.css';

type Job = { query: string; group: string; site: string; page: number; seen: number };
type ReturnState = {
  selected: string;
  term: string;
  group: string;
  mode: SearchMode;
  split: boolean;
  job: Job;
  results: SearchResult[];
  local: Book[];
  shelf: boolean;
  limit: number;
  scroll: number;
  at: number;
  localSeeds?: SearchResult[];
  localDevice?: DeviceCopy[];
  catalog?: CatalogItem[];
  catalogOffset?: number;
  catalogHasMore?: boolean;
  localOnly?: boolean;
  localLimit?: number;
  localShelfOffset?: number;
  localShelfHasMore?: boolean;
};
type LocalContext = {
  query: string;
  site: string;
  group: string;
  page: number;
  mode: SearchMode;
  queryToken: number;
  localToken: number;
};

export function BookSearch({ sites, choose }: { sites: Site[]; choose: PickBook }) {
  const examples = useSourceExamples();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const { workspaceId } = useOutletContext<SystemInfo>();
  const selected = sites.find((s) => s.id === params.get('site'));
  const privateSite = !!selected?.capabilities.private;
  const restoreKey = ['book-search-return', workspaceId];
  const [restore] = useState(() => {
    if (!params.has('return') || selected?.capabilities.private) return;
    const saved = client.getQueryData<ReturnState>(restoreKey);
    if (!saved || saved.selected !== (selected?.id || '') || Date.now() - saved.at > 300_000) return;
    const available = new Map(sites.filter((s) => !s.capabilities.private).map((s) => [s.id, s.revision]));
    if (saved.results.some((r) => available.get(r.site.id) !== r.site.revision)) return;
    return saved;
  });
  const [term, setTerm] = useState(restore?.term ?? params.get('term') ?? '');
  const [handoff, setHandoff] = useState('');
  const [group, setGroup] = useState(restore?.group ?? '');
  const saved = useSiteLinks();
  const picker = useSitePicker([workspaceId, selected?.id, selected?.revision, group].join('/'));
  const { waiting, cancel: cancelPicker } = picker;
  const [mode, setMode] = useState<SearchMode>(restore?.mode ?? 'all');
  const [split, setSplit] = useState(restore?.split ?? false);
  const [job, setJob] = useState<Job | undefined>(restore?.job);
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult[]>(() =>
    (restore?.results ?? []).filter((result) => !result.local),
  );
  const [localSeeds, setLocalSeeds] = useState<SearchResult[]>(() =>
    filterValidResults(
      restore?.localSeeds ?? (restore?.results ?? []).filter((result) => result.local),
      sites,
      selected?.id || '',
    ),
  );
  const [local, setLocal] = useState<Book[]>(restore?.local ?? []);
  const [localDevice, setLocalDevice] = useState<DeviceCopy[]>(restore?.localDevice ?? []);
  const [catalog, setCatalog] = useState<CatalogItem[]>(restore?.catalog ?? []);
  const [catalogOffset, setCatalogOffset] = useState(restore?.catalogOffset ?? 0);
  const [catalogHasMore, setCatalogHasMore] = useState(restore?.catalogHasMore ?? false);
  const [catalogError, setCatalogError] = useState('');
  const [shelf, setShelf] = useState(restore?.shelf ?? true);
  const [localOnly, setLocalOnly] = useState(restore?.localOnly ?? false);
  const [localError, setLocalError] = useState('');
  const [localLoading, setLocalLoading] = useState(false);
  const [localLimit, setLocalLimit] = useState(restore?.localLimit ?? LOCAL_PAGE_SIZE);
  const [localShelfOffset, setLocalShelfOffset] = useState(restore?.localShelfOffset ?? 0);
  const [localShelfHasMore, setLocalShelfHasMore] = useState(restore?.localShelfHasMore ?? false);
  const [limit, setLimit] = useState(restore?.limit ?? 24);
  const pageRoot = useRef<HTMLElement>(null);
  const active = searching || picker.resolving;

  const queryTokenRef = useRef(0);
  const batchTokenRef = useRef(0);
  const localTokenRef = useRef(0);
  const onlineController = useRef<AbortController | null>(null);
  const localController = useRef<AbortController | null>(null);
  const activeRef = useRef(false);
  const localOnlyRef = useRef(localOnly);
  localOnlyRef.current = localOnly;
  const sitesRef = useRef(sites);
  sitesRef.current = sites;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const catalogOffsetRef = useRef(catalogOffset);
  catalogOffsetRef.current = catalogOffset;
  const catalogHasMoreRef = useRef(catalogHasMore);
  catalogHasMoreRef.current = catalogHasMore;
  const localShelfOffsetRef = useRef(localShelfOffset);
  localShelfOffsetRef.current = localShelfOffset;
  const localShelfHasMoreRef = useRef(localShelfHasMore);
  localShelfHasMoreRef.current = localShelfHasMore;
  const localLimitRef = useRef(localLimit);
  localLimitRef.current = localLimit;
  const localLoadingRef = useRef(false);

  useLayoutEffect(() => {
    const container = pageRoot.current?.closest('main');
    if (restore && container) container.scrollTop = restore.scroll;
  }, [restore]);
  const historyKey =
    'search.' + (selected?.id || sites.find((x) => !x.capabilities.private)?.id || 'local');
  const [history, setHistory] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState('');
  useEffect(() => {
    setHistory(privateSite ? [] : readStorage<string[]>(historyKey, []));
  }, [historyKey, privateSite]);
  useEffect(
    () => () => {
      queryTokenRef.current += 1;
      batchTokenRef.current += 1;
      localTokenRef.current += 1;
      onlineController.current?.abort();
      localController.current?.abort();
    },
    [],
  );

  function markActive(value: boolean) {
    activeRef.current = value;
    setSearching(value);
  }

  function remember() {
    // A single short-lived UI entry, bounded independently from network caches.
    const owned = results.filter((result) => !result.local);
    if (
      !job ||
      selected?.capabilities.private ||
      linkTerm(term) ||
      owned.length + localSeeds.length + catalog.length > 90 ||
      local.length + localDevice.length > 120
    ) {
      client.removeQueries({ queryKey: restoreKey });
      return;
    }
    client.setQueryData<ReturnState>(restoreKey, {
      term,
      selected: selected?.id || '',
      group,
      mode,
      split,
      job,
      results: owned,
      localSeeds,
      local,
      localDevice,
      catalog,
      catalogOffset,
      catalogHasMore,
      localOnly: localOnlyRef.current,
      localLimit,
      localShelfOffset,
      localShelfHasMore,
      shelf,
      limit,
      scroll: pageRoot.current?.closest('main')?.scrollTop || 0,
      at: Date.now(),
    });
  }

  const groups = useMemo(
    () =>
      Array.from(
        new Set(
          sites
            .filter(
              (s) =>
                !s.capabilities.private &&
                (s.capabilities.aggregate ||
                  (!s.searchable && s.capabilities.channels > 0)),
            )
            .flatMap(sourceGroups),
        ),
      ),
    [sites],
  );
  const aggregate = eligible(sites, selected?.id || '', term, group);
  const direct = linkTerm(term);
  const sourceCount =
    job && !localOnly
      ? eligible(sites, job.site, job.query, job.group).filter(
          (s) => job.page === 1 || s.capabilities.paged,
        ).length
      : 0;
  const jobDirect = linkTerm(job?.query || '');
  const validResults = useMemo(
    () => filterValidResults(results, sites, selected?.id || ''),
    [results, sites, selected?.id],
  );
  const liveResults = useMemo(() => validResults.filter((result) => !result.local), [validResults]);
  const liveKeys = useMemo(() => resultHitKeys(liveResults), [liveResults]);
  const validSeeds = useMemo(
    () => filterValidResults(localSeeds, sites, selected?.id || ''),
    [localSeeds, sites, selected?.id],
  );
  const seedsWithoutLive = useMemo(
    () => filterSeedResultsAgainstLive(validSeeds, liveResults),
    [validSeeds, liveResults],
  );
  const seedKeys = useMemo(() => resultHitKeys(validSeeds), [validSeeds]);
  const works = useMemo(
    () => combine(liveResults, job?.query || '', mode, split),
    [liveResults, job?.query, mode, split],
  );
  const seedWorks = useMemo(
    () => combine(seedsWithoutLive, job?.query || '', mode, split),
    [seedsWithoutLive, job?.query, mode, split],
  );
  const visibleCatalog = useMemo(() => {
    if (!job) return [] as CatalogItem[];
    const filtered = filterCatalogItems(catalog, sites, {
      term: job.query,
      selectedId: job.site || undefined,
      group: job.group || undefined,
      mode,
    });
    return filterCatalogAgainstKeys(filtered, new Set([...liveKeys, ...seedKeys]));
  }, [catalog, sites, job, mode, liveKeys, seedKeys]);
  const { works: onlineWorks, indexed: standaloneCatalog } = useMemo(
    () => mergeCatalogIntoOnline(works, visibleCatalog, sites, split),
    [works, visibleCatalog, sites, split],
  );
  const indexMeta = useMemo(() => catalogMetaMap(standaloneCatalog), [standaloneCatalog]);
  const indexWorks = useMemo(
    () => (job ? catalogWorks(standaloneCatalog, sites, job.query, mode, split) : []),
    [standaloneCatalog, sites, job, mode, split],
  );
  const localCopies = useMemo(() => {
    if (!job || !shelf || jobDirect || job.page !== 1) return [] as LocalCopy[];
    const privateAllowed = new Set(
      localDevice.filter((copy) => copy.privateCopy).map((copy) => copy.id),
    );
    const scope = {
      term: job.query,
      selectedId: job.site || undefined,
      group: job.group || undefined,
      mode,
      privateAllowed,
    };
    const shelfBooks = filterLocalBooks(local, sites, scope);
    const deviceBooks = filterLocalBooks(localDevice, sites, scope);
    return mergeLocalCopies([], [
      ...shelfBooks.map((book) => ({
        kind: 'shelf' as const,
        book,
        siteId: localBookSiteId(book),
      })),
      ...deviceBooks.map((book) => ({
        kind: 'device' as const,
        book,
        siteId: localBookSiteId(book),
      })),
    ]);
  }, [job, shelf, jobDirect, local, localDevice, sites, mode]);
  const localHasMore =
    !!job &&
    localLimit < LOCAL_DISPLAY_MAX &&
    (localCopies.length > localLimit ||
      indexWorks.length > localLimit ||
      seedWorks.length > localLimit ||
      (job.page === 1 && !jobDirect && localShelfHasMore) ||
      (job.page === 1 && !jobDirect && catalogHasMore));
  const errors = liveResults.filter((result) => result.error);
  const cachedOnly = [...new Set(seedsWithoutLive.map((result) => result.site.name))];
  const canPage =
    !!job &&
    !localOnly &&
    !jobDirect &&
    eligible(sites, job.site, job.query, job.group).some((s) => s.capabilities.paged);
  const canSearch =
    !!term.trim() &&
    (!privateSite || confirmed === selected?.id) &&
    (localOnly
      ? !direct
      : (!selected || selected.searchable || selected.capabilities.channels > 0 || direct) &&
        (!direct || aggregate.length > 0));

  function stop() {
    cancelPicker();
    batchTokenRef.current += 1;
    localTokenRef.current += 1;
    onlineController.current?.abort();
    onlineController.current = null;
    localController.current?.abort();
    localController.current = null;
    localLoadingRef.current = false;
    setLocalLoading(false);
    markActive(false);
  }

  function reset() {
    stop();
    queryTokenRef.current += 1;
    setJob(undefined);
    setResults([]);
    setLocal([]);
    setLocalDevice([]);
    setLocalSeeds([]);
    setCatalog([]);
    catalogRef.current = [];
    setCatalogOffset(0);
    catalogOffsetRef.current = 0;
    setCatalogHasMore(false);
    catalogHasMoreRef.current = false;
    setCatalogError('');
    setLocalError('');
    setLocalLimit(LOCAL_PAGE_SIZE);
    localLimitRef.current = LOCAL_PAGE_SIZE;
    setLocalShelfOffset(0);
    localShelfOffsetRef.current = 0;
    setLocalShelfHasMore(false);
    localShelfHasMoreRef.current = false;
    setLimit(24);
  }

  function select(id: string) {
    reset();
    setHandoff('');
    setGroup('');
    setMode('all');
    setTerm('');
    setConfirmed('');
    setParams(id ? { view: 'search', site: id } : { view: 'search' }, { replace: true });
  }

  function fromLists(query: string, siteId: string): SearchResult[] {
    return collectListSeeds(client, sites, saved, { query, siteId, group, shelf });
  }

  function isLocalCurrent(ctx: LocalContext, signal: AbortSignal) {
    return (
      !signal.aborted &&
      queryTokenRef.current === ctx.queryToken &&
      localTokenRef.current === ctx.localToken
    );
  }

  async function loadShelfPage(
    ctx: LocalContext,
    offset: number,
    signal: AbortSignal,
    append: boolean,
  ) {
    try {
      const page = await fetchLocalShelf(ctx.query, offset, signal);
      if (!isLocalCurrent(ctx, signal)) return;
      setLocal((previous) => {
        if (!append) return page.books;
        const seen = new Set(previous.map((book) => book.id));
        return [...previous, ...page.books.filter((book) => !seen.has(book.id))];
      });
      const next = offset + page.books.length;
      localShelfOffsetRef.current = next;
      setLocalShelfOffset(next);
      const more = next < page.total && page.books.length > 0;
      localShelfHasMoreRef.current = more;
      setLocalShelfHasMore(more);
    } catch (e) {
      if (isLocalCurrent(ctx, signal)) setLocalError(errorMessage(e));
    }
  }

  async function loadDeviceInitial(ctx: LocalContext, signal: AbortSignal) {
    const copies = await loadAuthorizedDeviceCopies({
      query: ctx.query,
      mode: ctx.mode,
      selectedId: ctx.site,
      group: ctx.group,
      sites: sitesRef.current,
      signal,
      isCurrent: () => isLocalCurrent(ctx, signal),
    });
    if (isLocalCurrent(ctx, signal)) setLocalDevice(copies);
  }

  async function loadCatalogPage(ctx: LocalContext, offset: number, signal: AbortSignal) {
    try {
      const selectedSite = ctx.site
        ? sitesRef.current.find((site) => site.id === ctx.site)
        : null;
      const page = await fetchCatalogPage(
        {
          query: ctx.query,
          mode: ctx.mode,
          offset,
          group: ctx.group,
          selectedSite: selectedSite || null,
          siteId: ctx.site,
        },
        signal,
      );
      if (!page || !isLocalCurrent(ctx, signal)) return;
      const state = catalogPageState(catalogRef.current, page, sitesRef.current, {
        term: ctx.query,
        selectedId: ctx.site || undefined,
        group: ctx.group || undefined,
        mode: ctx.mode,
        offset,
        max: CATALOG_MAX_RESULTS,
      });
      catalogRef.current = state.items;
      setCatalog(state.items);
      catalogOffsetRef.current = state.nextOffset;
      setCatalogOffset(state.nextOffset);
      catalogHasMoreRef.current = state.hasMore;
      setCatalogHasMore(state.hasMore);
    } catch (e) {
      if (isLocalCurrent(ctx, signal)) setCatalogError(errorMessage(e));
    }
  }

  function localTasksFor(ctx: LocalContext, signal: AbortSignal, site: Site | undefined) {
    if (ctx.page !== 1 || linkTerm(ctx.query)) return [] as Promise<void>[];
    const tasks: Promise<void>[] = [];
    if (shelf) {
      tasks.push(loadShelfPage(ctx, 0, signal, false));
      tasks.push(loadDeviceInitial(ctx, signal));
    }
    const catalogAllowed = ctx.site ? !!site && !site.capabilities.private && site.enabled : true;
    if (
      catalogAllowed &&
      buildCatalogQuery(ctx.query, {
        selected: site && !site.capabilities.private ? site : null,
        group: ctx.group,
        mode: ctx.mode,
        offset: 0,
        limit: CATALOG_PAGE_SIZE,
      })
    )
      tasks.push(loadCatalogPage(ctx, 0, signal));
    return tasks;
  }

  async function executeOnlineBatch(
    targets: Site[],
    query: string,
    page: number,
    directQuery: boolean,
    abort: AbortController,
    batchToken: number,
    queryToken: number,
  ) {
    if (!targets.length) return;
    await runSiteBatch(targets, {
      concurrency: 4,
      signal: abort.signal,
      isCurrent: () =>
        queryTokenRef.current === queryToken && batchTokenRef.current === batchToken,
      search: async (site) => {
        if (directQuery && originalSite(site) && site.capabilities.catalog)
          return [await resolveSiteHit(site, query, abort.signal)];
        return sourceApi.search(site.id, query, page, abort.signal);
      },
      onResult: (result) => {
        if (
          abort.signal.aborted ||
          queryTokenRef.current !== queryToken ||
          batchTokenRef.current !== batchToken
        )
          return;
        setResults((previous) => appendUniqueLiveResult(previous, result));
      },
    });
  }

  async function search(
    input = term,
    page = 1,
    start = 0,
    override = selected?.id || '',
    localOnlyOverride?: boolean,
  ) {
    const raw = input.trim();
    if (!raw) return;
    const onlyLocal = localOnlyOverride ?? localOnlyRef.current;
    if (activeRef.current) return;
    if (onlyLocal && linkTerm(raw)) {
      toast.info('仅搜本地模式不会解析或访问网址链接');
      return;
    }
    const query = onlyLocal ? raw : sanitizeDirectQuery(raw, sites);
    if (!query) {
      toast.error('网址无效或包含登录凭据');
      return;
    }
    const directQuery = linkTerm(query);
    const siteOverride = override;
    const siteObj = sites.find((site) => site.id === siteOverride);
    const isMore = start > 0;
    if (localOnlyOverride !== undefined) {
      localOnlyRef.current = localOnlyOverride;
      setLocalOnly(localOnlyOverride);
    }
    cancelPicker();
    if (isMore) {
      if (!job || job.query !== query || job.page !== page || job.site !== siteOverride) return;
      const plan = planOnlineSearch(sites, {
        selectedId: siteOverride,
        term: query,
        group: job.group,
        localOnly: onlyLocal,
        page,
        start,
        batch: searchBatch,
      });
      onlineController.current?.abort();
      batchTokenRef.current += 1;
      const batchToken = batchTokenRef.current;
      const abort = new AbortController();
      onlineController.current = abort;
      markActive(true);
      setJob({ ...job, seen: plan.seen });
      try {
        await executeOnlineBatch(
          plan.targets,
          query,
          page,
          directQuery,
          abort,
          batchToken,
          queryTokenRef.current,
        );
      } finally {
        if (batchTokenRef.current === batchToken) markActive(false);
      }
      return;
    }
    onlineController.current?.abort();
    localController.current?.abort();
    queryTokenRef.current += 1;
    batchTokenRef.current += 1;
    localTokenRef.current += 1;
    const queryToken = queryTokenRef.current;
    const batchToken = batchTokenRef.current;
    const ctx: LocalContext = {
      query,
      site: siteOverride,
      group,
      page,
      mode,
      queryToken,
      localToken: localTokenRef.current,
    };
    const onlineAbort = new AbortController();
    const localAbort = new AbortController();
    onlineController.current = onlineAbort;
    localController.current = localAbort;
    const plan = planOnlineSearch(sites, {
      selectedId: siteOverride,
      term: query,
      group,
      localOnly: onlyLocal,
      page,
      start: 0,
      batch: searchBatch,
    });
    markActive(true);
    setTerm(input);
    setJob({ query, group, site: siteOverride, page, seen: plan.seen });
    setResults([]);
    setLocal([]);
    setLocalDevice([]);
    setCatalog([]);
    catalogRef.current = [];
    setCatalogOffset(0);
    catalogOffsetRef.current = 0;
    setCatalogHasMore(false);
    catalogHasMoreRef.current = false;
    setCatalogError('');
    setLocalError('');
    setLocalLimit(LOCAL_PAGE_SIZE);
    localLimitRef.current = LOCAL_PAGE_SIZE;
    setLocalShelfOffset(0);
    localShelfOffsetRef.current = 0;
    setLocalShelfHasMore(false);
    localShelfHasMoreRef.current = false;
    setLimit(24);
    setLocalSeeds(!directQuery && page === 1 ? fromLists(query, siteOverride) : []);
    if (!onlyLocal && !privateSite && !siteObj?.capabilities.private && page === 1) {
      const next = updateHistory(history, query);
      if (next !== history) {
        writeStorage(historyKey, next);
        setHistory(next);
      }
    }

    let localWork: Promise<void> = Promise.resolve();
    const tasks = localTasksFor(ctx, localAbort.signal, siteObj);
    if (tasks.length) {
      localLoadingRef.current = true;
      setLocalLoading(true);
      localWork = Promise.allSettled(tasks).then(() => {
        if (isLocalCurrent(ctx, localAbort.signal)) {
          localLoadingRef.current = false;
          setLocalLoading(false);
        }
      });
    }

    let onlineWork: Promise<void> = Promise.resolve();
    const stationSpecial =
      !onlyLocal &&
      !directQuery &&
      !!siteObj &&
      !siteObj.searchable &&
      siteObj.capabilities.channels > 0;
    if (stationSpecial && siteObj) {
      onlineWork = (async () => {
        try {
          const menu = await sourceApi.menu(siteObj.id, onlineAbort.signal);
          if (
            onlineAbort.signal.aborted ||
            queryTokenRef.current !== queryToken ||
            batchTokenRef.current !== batchToken
          )
            return;
          const home = menu.channels.find((channel) => !channel.external);
          if (!home) return;
          const feed = await sourceApi.explore(siteObj, home.id, 1, false, onlineAbort.signal);
          if (
            onlineAbort.signal.aborted ||
            queryTokenRef.current !== queryToken ||
            batchTokenRef.current !== batchToken
          )
            return;
          const found = fromLists(query, siteObj.id).flatMap((result) => result.hits);
          const hits = matchesInLists([...feed.sections, { books: found }], query);
          setResults([{ site: siteObj, hits }]);
          if (!siteObj.capabilities.private)
            client.setQueryData(['book-feed', siteObj.id, siteObj.revision, home.id, 1], feed);
        } catch (e) {
          if (
            !onlineAbort.signal.aborted &&
            queryTokenRef.current === queryToken &&
            batchTokenRef.current === batchToken
          )
            setResults([{ site: siteObj, hits: [], error: errorMessage(e) }]);
        }
      })();
    } else if (plan.targets.length) {
      onlineWork = executeOnlineBatch(
        plan.targets,
        query,
        page,
        directQuery,
        onlineAbort,
        batchToken,
        queryToken,
      );
    }
    await Promise.allSettled([localWork, onlineWork]);
    if (queryTokenRef.current === queryToken && batchTokenRef.current === batchToken)
      markActive(false);
  }

  async function loadMoreLocal() {
    if (!job || localLoadingRef.current) return;
    const target = Math.min(localLimitRef.current + LOCAL_PAGE_SIZE, LOCAL_DISPLAY_MAX);
    if (target === localLimitRef.current) return;
    localLimitRef.current = target;
    setLocalLimit(target);
    if (jobDirect || job.page !== 1) return;
    const needShelf = localShelfHasMoreRef.current;
    const needCatalog = catalogHasMoreRef.current;
    if (!needShelf && !needCatalog) return;
    localController.current?.abort();
    localTokenRef.current += 1;
    const abort = new AbortController();
    localController.current = abort;
    const ctx: LocalContext = {
      query: job.query,
      site: job.site,
      group: job.group,
      page: job.page,
      mode,
      queryToken: queryTokenRef.current,
      localToken: localTokenRef.current,
    };
    const tasks: Promise<void>[] = [];
    if (needShelf)
      tasks.push(loadShelfPage(ctx, localShelfOffsetRef.current, abort.signal, true));
    if (needCatalog) tasks.push(loadCatalogPage(ctx, catalogOffsetRef.current, abort.signal));
    if (!tasks.length) return;
    localLoadingRef.current = true;
    setLocalLoading(true);
    try {
      await Promise.allSettled(tasks);
    } finally {
      if (isLocalCurrent(ctx, abort.signal)) {
        localLoadingRef.current = false;
        setLocalLoading(false);
      }
    }
  }

  function changeLocalOnly(next: boolean) {
    if (next === localOnlyRef.current) return;
    if (!next) {
      localOnlyRef.current = false;
      setLocalOnly(false);
      // Leaving local-only must not send the keyword or record history until
      // the reader explicitly searches again.
      setResults([]);
      return;
    }
    const previousJob = job;
    const previousTerm = term;
    localOnlyRef.current = true;
    setLocalOnly(true);
    reset();
    if (previousJob && previousTerm.trim() && !linkTerm(previousTerm)) {
      const page = previousJob.page;
      const site = previousJob.site;
      void search(previousTerm, page, 0, site, true);
    }
  }

  function changeSearchMode(next: SearchMode) {
    if (next === mode) return;
    setMode(next);
    setLimit(24);
    if (!job || job.page !== 1 || linkTerm(job.query)) return;
    localController.current?.abort();
    localTokenRef.current += 1;
    const abort = new AbortController();
    localController.current = abort;
    const ctx: LocalContext = {
      query: job.query,
      site: job.site,
      group: job.group,
      page: job.page,
      mode: next,
      queryToken: queryTokenRef.current,
      localToken: localTokenRef.current,
    };
    setLocal([]);
    setLocalDevice([]);
    setCatalog([]);
    catalogRef.current = [];
    setCatalogOffset(0);
    catalogOffsetRef.current = 0;
    setCatalogHasMore(false);
    catalogHasMoreRef.current = false;
    setCatalogError('');
    setLocalError('');
    setLocalLimit(LOCAL_PAGE_SIZE);
    localLimitRef.current = LOCAL_PAGE_SIZE;
    setLocalShelfOffset(0);
    localShelfOffsetRef.current = 0;
    setLocalShelfHasMore(false);
    localShelfHasMoreRef.current = false;
    const taskSite = sitesRef.current.find((row) => row.id === job.site);
    const tasks = localTasksFor(ctx, abort.signal, taskSite);
    if (!tasks.length) {
      localLoadingRef.current = false;
      setLocalLoading(false);
      return;
    }
    localLoadingRef.current = true;
    setLocalLoading(true);
    void Promise.allSettled(tasks).then(() => {
      if (isLocalCurrent(ctx, abort.signal)) {
        localLoadingRef.current = false;
        setLocalLoading(false);
      }
    });
  }

  function edit(v: string) {
    if (waiting) stop();
    if (job) reset();
    setTerm(v);
  }

  const station = selected && originalSite(selected) ? selected : undefined;
  const pickup = localOnly
    ? undefined
    : station ||
      (!selected && !group
        ? sites.find((site) => site.id === handoff && !site.capabilities.private)
        : undefined);
  const website = !localOnly && station && !direct ? websiteSearch(station, term) : '';

  function sendToSite(query: string, site = station) {
    if (!site || localOnlyRef.current) return;
    const url = websiteSearch(site, query);
    if (!url) return;
    if (query.trim() && !site.capabilities.private) {
      const next = updateHistory(history, query);
      writeStorage(historyKey, next);
      setHistory(next);
    }
    if (!selected) setHandoff(site.id);
    picker.begin(
      site,
      url,
      (hit) => {
        acceptSelection(site, [hit], query);
        choose({ site, hit });
      },
      (items) => acceptSelection(site, items, query),
    );
  }

  function acceptSelection(site: Site, hits: Hit[], value = term) {
    if (!hits.length) return;
    stop();
    setLimit(24);
    const query = value.trim();
    const carry = job && job.query === query && !linkTerm(query);
    if (!carry) {
      queryTokenRef.current += 1;
      setMode('all');
      setLocal([]);
      setLocalDevice([]);
      setCatalog([]);
      catalogRef.current = [];
      setCatalogOffset(0);
      catalogOffsetRef.current = 0;
      setCatalogHasMore(false);
      catalogHasMoreRef.current = false;
      setLocalShelfHasMore(false);
      localShelfHasMoreRef.current = false;
      setLocalShelfOffset(0);
      localShelfOffsetRef.current = 0;
      setCatalogError('');
      setLocalError('');
      setLocalLimit(LOCAL_PAGE_SIZE);
      localLimitRef.current = LOCAL_PAGE_SIZE;
      const jobSite = selected?.id || '';
      setJob({ query, group, site: jobSite, seen: 0, page: 1 });
      const directQuery = linkTerm(query);
      setLocalSeeds(!directQuery ? fromLists(query, jobSite) : []);
      if (!directQuery) {
        localTokenRef.current += 1;
        const localAbort = new AbortController();
        localController.current = localAbort;
        const ctx: LocalContext = {
          query,
          site: jobSite,
          group,
          page: 1,
          mode: 'all',
          queryToken: queryTokenRef.current,
          localToken: localTokenRef.current,
        };
        const taskSite = sitesRef.current.find((row) => row.id === jobSite);
        const tasks = localTasksFor(ctx, localAbort.signal, taskSite);
        if (tasks.length) {
          localLoadingRef.current = true;
          setLocalLoading(true);
          void Promise.allSettled(tasks).then(() => {
            if (isLocalCurrent(ctx, localAbort.signal)) {
              localLoadingRef.current = false;
              setLocalLoading(false);
            }
          });
        }
      } else {
        setMode('all');
      }
    } else {
      setMode('all');
    }
    setResults((previous) => {
      const merged = new Map(hits.map((hit) => [hit.url, hit]));
      if (carry) {
        for (const result of previous) {
          if (result.site.id !== site.id || !result.brought) continue;
          for (const hit of result.hits)
            if (merged.size < 180 && !merged.has(hit.url)) merged.set(hit.url, hit);
        }
      }
      return [
        ...(carry ? previous.filter((result) => result.site.id !== site.id) : []),
        { site, hits: [...merged.values()], brought: true },
      ];
    });
    toast.success('已带回 ' + hits.length + ' 本作品');
  }

  function openMetadata(choice: Choice, copies?: Choice[]) {
    if (localOnlyRef.current) {
      localOnlyRef.current = false;
      setLocalOnly(false);
    }
    remember();
    choose(choice, copies);
  }

  const siteLinks = localOnly
    ? []
    : sites.filter(
        (site) =>
          (selected ? site.id === selected.id : !site.capabilities.private && !group) &&
          !!websiteSearch(site, term),
      );
  if (privateSite && confirmed !== selected.id)
    return (
      <section className="shelf-empty">
        <p className="mb-4">
          {adultSite(selected)
            ? '此书源含成人向内容，须单独确认后使用。'
            : '此书源仅在本机使用，不加入聚合搜索。'}
        </p>
        <Button onClick={() => setConfirmed(selected.id)}>
          {adultSite(selected) ? '我已年满 18 岁，继续' : '继续浏览'}
        </Button>
        <Button variant="ghost" onClick={() => select('')}>
          返回聚合搜索
        </Button>
      </section>
    );
  return (
    <section ref={pageRoot} className="book-search-page">
      <form
        className="book-discover"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSearch || active) return;
          if (!localOnly && station && !direct) sendToSite(term);
          else void search();
        }}
      >
        <select
          className="source-select"
          aria-label="选择搜索书源"
          value={selected?.id || ''}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">聚合搜索</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
              {s.capabilities.private ? (adultSite(s) ? ' · 18+' : ' · 私密') : ''}
            </option>
          ))}
        </select>
        <div className="relative min-w-0">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            className="h-10 pl-9"
            placeholder="输入书名、作者或粘贴作品网址"
            aria-label="搜索书名、作者或链接"
            maxLength={600}
            onPaste={(e) => {
              if (!localOnly && station) {
                const selectedHits = readBookSelection(station, e.clipboardData);
                if (selectedHits.length > 1) {
                  e.preventDefault();
                  acceptSelection(station, selectedHits);
                  return;
                }
                if (selectedHits.length === 1) {
                  e.preventDefault();
                  edit(selectedHits[0].url);
                  return;
                }
              }
              const links = pastedAddresses(
                selected ? [selected] : sites.filter((s) => !s.capabilities.private),
                e.clipboardData.getData('text/plain'),
              );
              if (links.length === 1) {
                e.preventDefault();
                edit(lookupAddress(links[0]));
              }
            }}
            value={term}
            onChange={(e) => edit(e.target.value)}
          />
        </div>
        {active ? (
          <Button
            key="stop"
            type="button"
            onClick={(event) => {
              event.preventDefault();
              stop();
            }}
          >
            <Square size={13} />
            停止
          </Button>
        ) : (
          <Button
            key="submit"
            type="submit"
            variant="primary"
            disabled={!canSearch || (!localOnly && !!(station && !direct && !website))}
          >
            {localOnly
              ? '搜本地'
              : station && !direct
                ? '站内搜索'
                : selected && !selected.searchable && !direct
                  ? '搜推荐'
                  : direct
                    ? '识别链接'
                    : '搜索'}
          </Button>
        )}
      </form>
      <div className="book-search-options">
        {!selected && groups.length > 0 && (
          <select
            className="mini-select"
            aria-label="书源分组"
            value={group}
            onChange={(e) => {
              reset();
              setGroup(e.target.value);
            }}
          >
            <option value="">所有分组</option>
            {groups.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        )}
        {!direct && (
          <select
            className="mini-select"
            aria-label="匹配方式"
            value={mode}
            onChange={(e) => changeSearchMode(e.target.value as SearchMode)}
          >
            <option value="all">综合匹配</option>
            <option value="title">精确书名</option>
            <option value="author">作者匹配</option>
          </select>
        )}
        <label
          className={'catalog-local-toggle' + (localOnly ? ' is-on' : '')}
          title="开启后只查本机，不会联网搜索；关闭后需再次点击搜索"
        >
          <input
            type="checkbox"
            checked={localOnly}
            onChange={(e) => changeLocalOnly(e.target.checked)}
          />
          仅搜本地
        </label>
        {!selected && !direct && (
          <>
            {!group && (
              <label>
                <input
                  type="checkbox"
                  checked={shelf}
                  onChange={() => {
                    reset();
                    setShelf(!shelf);
                  }}
                />
                同时查书架
              </label>
            )}
            <label>
              <input
                type="checkbox"
                checked={split}
                onChange={() => {
                  setSplit(!split);
                  setLimit(24);
                }}
              />
              按来源展示
            </label>
          </>
        )}
        {selected && (
          <Link className="text-accent" to={'/books?view=discover&site=' + selected.id}>
            浏览书源
          </Link>
        )}
        {!selected && !localOnly && (
          <span className="ml-auto">
            {direct ? '匹配' : '可查询'} {aggregate.length} 个书源
          </span>
        )}
      </div>
      {localOnly && (
        <details className="source-note catalog-local-note">
          <summary>仅查当前设备和工作区，不访问书站</summary>
          <p>
            查询书架和已收录书目时，关键词会发给当前工作区的主机。设备上的收藏和可读副本在本机匹配。搜索不会请求第三方站点、加载在线封面或触发网站登录。
          </p>
        </details>
      )}
      {!localOnly && station && canIsolate(station) && !!website && !!term.trim() && !direct && (
        <button
          type="button"
          className="text-accent text-sm inline-flex items-center gap-1"
          disabled={active}
          onClick={() => {
            cancelPicker();
            void systemBrowser(station, website)
              .then(() => toast.info('已交给系统浏览器，选好作品后可粘贴链接'))
              .catch((e) => toast.error(String(e)));
          }}
        >
          <ExternalLink size={14} />
          用系统浏览器搜索
        </button>
      )}
      {!localOnly && waiting === pickup?.id && (
        <PickerStatus
          picker={picker}
          alternative={
            station && !station.searchable && term.trim() && !direct && station.capabilities.channels > 0
              ? { label: '搜本站推荐', run: () => void search(term, 1, 0, station.id) }
              : undefined
          }
        />
      )}
      {!localOnly && pickup && (
        <OriginSearch
          key={pickup.id}
          site={pickup}
          busy={active}
          bring={(hits) => acceptSelection(pickup, hits)}
          lookup={(url) => {
            cancelPicker();
            void search(url, 1, 0, pickup.id);
          }}
        />
      )}
      {!localOnly && station && !direct && (
        <div className="book-local-search">
          <Button size="sm" variant="soft" disabled={!canSearch || active} onClick={() => search()}>
            搜推荐
          </Button>
          <span>在首页、已浏览栏目和本站收藏里查找。</span>
        </div>
      )}
      {selected && !station && !selected.searchable && !direct && (
        <p className="source-note">
          {localOnly ? (
            '仅搜本地模式只在书架、收藏、已载入栏目和公开索引中查找。'
          ) : (
            <>
              {selected.capabilities.channels
                ? '在首页推荐和已浏览栏目内搜索，或粘贴作品网址。'
                : '这个书源支持粘贴作品网址。'}
              {siteLinks.length ? '全站检索请在原站进行。' : ''}
            </>
          )}
        </p>
      )}
      {localOnly && direct ? (
          <p className="source-note">如需识别作品链接，请先关闭「仅搜本地」。</p>
      ) : (
        direct && !aggregate.length && <p className="source-note">没有匹配该网站的已启用书源。</p>
      )}
      {!station && !!siteLinks.length && (
        <div className="website-searches">
          <span>去原站查找</span>
          {siteLinks.slice(0, 8).map((s) =>
            originalSite(s) ? (
              <button
                type="button"
                className="origin-search-website"
                key={s.id}
                disabled={active}
                onClick={() => sendToSite(term, s)}
              >
                {s.name}
                <ExternalLink size={12} />
              </button>
            ) : (
              <SiteLink site={s} key={s.id} url={websiteSearch(s, term)}>
                {s.name}
                <ExternalLink size={12} />
              </SiteLink>
            ),
          )}
        </div>
      )}
      {!job && (
        <div className="book-search-start">
          {history.length > 0 && (
            <>
              <div className="part-heading">
                <Clock3 size={16} />
                <h3>最近搜索</h3>
                <button
                  className="ml-auto"
                  onClick={() => {
                    setHistory([]);
                    writeStorage(historyKey, []);
                  }}
                >
                  <Trash2 size={13} />
                  清空
                </button>
              </div>
              <div className="history-words">
                {history
                  .filter((h) => normalize(h).includes(normalize(term)))
                  .map((h) => (
                    <button
                      key={h}
                      onClick={() => {
                        edit(h);
                        if (!localOnly && station) sendToSite(h);
                        else void search(h);
                      }}
                    >
                      {h}
                    </button>
                  ))}
              </div>
            </>
          )}
          <div className="part-heading">
            <Globe2 size={16} />
            <h3>{selected ? selected.name : '已启用的书源'}</h3>
          </div>
          {sites
            .filter((s) => (selected ? s.id === selected.id : !s.capabilities.private))
            .slice(0, 18)
            .map((s) => {
              const sample = examples.find(
                (e) =>
                  e.address === (s.address || s.capabilities.home.replace(/\/$/, '')) ||
                  e.address === s.capabilities.home,
              );
              return (
                <div key={s.id} className="search-source-row">
                  <button onClick={() => select(s.id)}>
                    <strong>{s.name}</strong>
                    <small>
                      {originalSite(s)
                        ? '原站搜索与链接导入'
                        : s.searchable
                          ? '支持站内搜索'
                          : s.capabilities.channels
                            ? '推荐与作品链接'
                            : '作品链接'}
                    </small>
                  </button>
                  {sample && (
                    <button
                      className="text-accent"
                      disabled={localOnly && linkTerm(sample.sample)}
                      onClick={() => search(sample.sample, 1, 0, s.id)}
                    >
                      {sample.action}
                      <ChevronRight size={14} />
                    </button>
                  )}
                </div>
              );
            })}
          {!sites.length && (
            <p className="source-note">
              尚未启用书源，可先搜索书架或
              <Link className="text-accent" to="/books?view=sources">
                管理书源
              </Link>
              。
            </p>
          )}
        </div>
      )}
      {job && (
        <CatalogResults
          active={active}
          localOnly={localOnly}
          localLoading={localLoading}
          localCopies={localCopies}
          indexWorks={indexWorks}
          seedWorks={seedWorks}
          works={onlineWorks}
          indexMeta={indexMeta}
          errors={errors}
          cachedOnly={cachedOnly}
          localError={localError}
          catalogError={catalogError}
          localHasMore={localHasMore}
          localLimit={localLimit}
          limit={limit}
          jobSeen={job.seen}
          sourceCount={sourceCount}
          page={job.page}
          canPage={canPage}
          liveResults={liveResults}
          selectedSiteId={selected?.id || ''}
          onMoreLocal={() => void loadMoreLocal()}
          onRemember={remember}
          onChooseOnline={(choice, copies) => {
            remember();
            choose(choice, copies);
          }}
          onOpenMetadata={openMetadata}
          onShowMore={() => setLimit(limit + 24)}
          onSearchMore={() => void search(job.query, job.page, job.seen, job.site)}
          onPage={(next) => void search(job.query, next, 0, job.site)}
        />
      )}
    </section>
  );
}
