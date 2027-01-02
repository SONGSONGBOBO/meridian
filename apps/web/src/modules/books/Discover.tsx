import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient, useIsFetching } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  ExternalLink,
  Globe2,
  Library,
  RefreshCw,
  Search,
  Star,
  UserRound,
  X,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { ErrorState } from '../../components/ui/error-state';
import { errorMessage } from '../../lib/http';
import { sourceApi, type Feed, type Site, type Channel } from './sources';
import { Tile, ResultRow, type PickBook } from './BookTiles';
import { adultSite, reusableFeed, safeSiteUrl, websiteSearch, normalize, localPicks } from './sourcePolicy';
import { useSiteLinks } from './localLibrary';
import { SiteLink, AccountSettings } from './SiteAccess';
import { originalSite } from './originPolicy';
import { PickerStatus, useSitePicker } from './OriginSearch';
import { useSourceExamples } from './sourceExamples';
import {
  CHANNEL_GROUP_MIN,
  channelLookupValue,
  groupChannels,
  shouldGroupChannels,
  type ChannelGroupKey,
  type ChannelLookup,
} from './channelGroups';
import type { Book } from './api';

type OpenSite = (site: string, channel?: number, page?: number) => void;
export function useMenu(site: Site) {
  return useQuery({
    queryKey: ['book-menu', site.id, site.revision],
    queryFn: ({ signal }) => sourceApi.menu(site.id, signal),
    retry: false,
    staleTime: 60000,
    gcTime: site.capabilities.private ? 0 : 300000,
  });
}

export function useFeed(site: Site, channel: number | undefined, page: number) {
  const client = useQueryClient();
  const force = useRef(false);
  // A private shelf lives only in this keyed site view. Switching channels
  // on the same page should not re-fetch it or seed the aggregate cache.
  const currentPage = useRef<{ data: Feed; page: number; at: number } | undefined>(undefined);
  const key = (n: number) => ['book-feed', site.id, site.revision, n, page] as const;
  const query = useQuery({
    queryKey: key(channel ?? -1),
    enabled: channel !== undefined,
    retry: false,
    gcTime: site.capabilities.private ? 0 : 15 * 60_000,
    staleTime: site.capabilities.private ? 60_000 : 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const refresh = force.current;
      force.current = false;
      const held = currentPage.current;
      if (site.capabilities.private && !refresh && held && reusableFeed(held, channel!, page, Date.now()))
        return held.data;
      const data = await sourceApi.explore(site, channel!, page, refresh, signal);
      if (!signal.aborted && site.capabilities.private) currentPage.current = { data, page, at: Date.now() };
      // The server has already extracted every shelf on this physical page.
      if (!signal.aborted && !site.capabilities.private) {
        for (const section of data.sections)
          if (section.channel.id !== channel) client.setQueryData(key(section.channel.id), data);
        if (data.catalogUpdated === true) {
          void client.invalidateQueries({ queryKey: ['book-catalog-status'] });
          client.removeQueries({ queryKey: ['book-search-return'] });
        }
      }
      return data;
    },
  });
  return {
    ...query,
    refresh: () => {
      if (!query.isFetching) {
        force.current = true;
        void query.refetch();
      }
    },
  };
}

function Stream({
  site,
  section,
  choose,
  compact = false,
  query = '',
}: {
  site: Site;
  section: Feed['sections'][number];
  choose: PickBook;
  compact?: boolean;
  query?: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [end, setEnd] = useState(false);
  const [start, setStart] = useState(true);
  const kind = section.channel.kind;
  const list = section.books.filter(
    (b) => !query || normalize(b.title + ' ' + b.author + ' ' + (b.category || '')).includes(query),
  );
  const ordered = kind === 'rank' || kind === 'update';
  const scroll = (dir: number) => {
    const el = strip.current;
    if (el)
      el.scrollBy({
        left: dir * el.clientWidth * 0.85,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
  };
  if (!list.length && query) return null;
  return (
    <section className={'feed-part ' + (ordered ? 'is-ordered' : '')}>
      <div className="part-heading">
        <h3>{section.channel.title}</h3>
        {list.length > 0 && <small>{list.length} 本</small>}
        {ordered && list.length > 6 && !compact && (
          <button className="ml-auto" onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : '全部'} <ChevronDown size={14} className={expanded ? 'rotate-180' : ''} />
          </button>
        )}
        {!ordered && !compact && list.length > 6 && kind !== 'category' && (
          <div className="feed-scroll-buttons">
            <button aria-label={'向前浏览' + section.channel.title} disabled={start} onClick={() => scroll(-1)}>
              <ChevronLeft size={17} />
            </button>
            <button aria-label={'向后浏览' + section.channel.title} disabled={end} onClick={() => scroll(1)}>
              <ChevronRight size={17} />
            </button>
          </div>
        )}
      </div>
      {section.issue && <p className="text-xs text-muted-foreground">{section.issue}</p>}
      {ordered ? (
        <ol className="feed-ranking">
          {list.slice(0, expanded ? 60 : 6).map((hit, i) => (
            <li key={hit.url}>
              <button onClick={() => choose({ site, hit })}>
                <span className="list-place">{i + 1}</span>
                <span className="min-w-0">
                  <strong>{hit.title}</strong>
                  {(hit.latest || hit.author) && <small>{hit.latest || hit.author}</small>}
                </span>
                <ChevronRight className="ml-auto shrink-0" size={14} />
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <div
          ref={strip}
          className={'feed-strip ' + (kind === 'category' ? 'is-grid' : '')}
          onScroll={(e) => {
            const el = e.currentTarget;
            setStart(el.scrollLeft <= 1);
            setEnd(el.scrollWidth - el.scrollLeft - el.clientWidth <= 1);
          }}
        >
          {list.map((hit) => (
            <Tile key={hit.url} site={site} hit={hit} choose={choose} />
          ))}
        </div>
      )}
    </section>
  );
}

function ChannelNavigator({
  site,
  channels,
  channel,
  active,
  enter,
  home,
}: {
  site: Site;
  channels: Channel[];
  channel?: number;
  active?: Channel;
  enter: (channel: Channel) => void;
  home: () => void;
}) {
  const id = useId();
  const bar = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupChannels(channels), [channels]);
  const grouped = shouldGroupChannels(channels, groups);
  const [pickedGroup, setPickedGroup] = useState<ChannelGroupKey | null>(null);
  const [lookup, setLookup] = useState<ChannelLookup>();

  useEffect(() => {
    setPickedGroup(null);
    setLookup(undefined);
  }, [site.id, site.revision]);
  useEffect(() => {
    setPickedGroup(null);
  }, [channel]);

  const activeGroup =
    groups.find((group) => group.key === pickedGroup) ??
    groups.find((group) =>
      channel !== undefined
        ? group.items.some((item) => item.id === channel)
        : group.items.some((item) => item.id === active?.id),
    ) ??
    groups[0];
  const query = channelLookupValue(activeGroup, lookup);
  const term = normalize(query);
  const visible = activeGroup?.items.filter((item) => !term || normalize(item.title).includes(term)) ?? [];

  useLayoutEffect(() => {
    const el = bar.current;
    const button = el?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!el || !button) return;
    const delta = button.getBoundingClientRect().left - el.getBoundingClientRect().left;
    if (delta < 0 || delta + button.offsetWidth > el.clientWidth) el.scrollLeft += delta - 25;
  }, [active?.id, activeGroup?.key, channels, grouped]);

  const renderChannel = (item: Channel) =>
    item.external ? (
      <SiteLink key={item.id} site={site} url={item.external} className="origin-channel">
        {item.title}
        <ExternalLink size={12} />
      </SiteLink>
    ) : (
      <button key={item.id} type="button" aria-pressed={item.id === channel} onClick={() => enter(item)}>
        {item.title}
      </button>
    );

  if (!grouped)
    return (
      <div className="channel-bar" ref={bar}>
        <button type="button" aria-pressed={channel === undefined} onClick={home}>
          首页
        </button>
        {channels.map(renderChannel)}
      </div>
    );

  return (
    <div className="channel-directory">
      <div className="channel-directory-tabs" role="group" aria-label={`${site.name}栏目分类`}>
        <button
          type="button"
          className="channel-home"
          aria-pressed={channel === undefined}
          onClick={home}
        >
          首页
        </button>
        {groups.map((group) => (
          <button
            key={group.key}
            type="button"
            className="channel-group-tab"
            aria-pressed={group.key === activeGroup?.key}
            onClick={() => setPickedGroup(group.key)}
          >
            {group.label}
            <small>{group.count}</small>
          </button>
        ))}
      </div>
      <div
        className="channel-directory-panel"
        id={`${id}-panel`}
      >
        <div className="channel-panel-head">
          <span className="channel-panel-label">
            {activeGroup?.label ?? '栏目'}
            <small>
              {activeGroup?.items.length ?? 0} 个栏目
              {term ? ` · 匹配 ${visible.length}` : ''}
            </small>
          </span>
          {!!activeGroup && activeGroup.items.length > CHANNEL_GROUP_MIN && (
            <div className="channel-lookup">
              <Search size={14} aria-hidden="true" />
              <Input
                inputMode="search"
                aria-label={`在${activeGroup.label}中查找栏目`}
                placeholder={`查找${activeGroup.label}栏目`}
                maxLength={48}
                value={query}
                onChange={(event) => setLookup({ group: activeGroup.key, value: event.target.value })}
              />
              {query && (
                <button type="button" aria-label="清除栏目查找" onClick={() => setLookup(undefined)}>
                  <X size={13} />
                </button>
              )}
            </div>
          )}
        </div>
        <div
          ref={bar}
          className="channel-bar channel-list"
          role="group"
          aria-label={`${activeGroup?.label ?? ''}栏目`}
        >
          {visible.map(renderChannel)}
          {!visible.length && <span className="channel-empty">没有匹配的栏目</span>}
        </div>
      </div>
    </div>
  );
}

function SiteFeed({
  site,
  channel,
  page,
  choose,
  open,
  overview,
}: {
  site: Site;
  channel?: number;
  page: number;
  choose: PickBook;
  open: OpenSite;
  overview?: boolean;
}) {
  const menu = useMenu(site);
  const [accounts, setAccounts] = useState(false);
  const [filter, setFilter] = useState('');
  const channels = menu.data?.channels ?? [];
  const active = channels.find((c) => c.id === channel && !c.external) ?? channels.find((c) => !c.external);
  const current = active?.paged ? page : 1;
  const feed = useFeed(site, active?.external ? undefined : active?.id, current);
  const data = feed.data;
  const term = normalize(filter);
  const sections = data?.sections ?? [];
  const selected =
    channel === undefined || active?.id !== channel
      ? sections
      : sections.filter((s) => s.channel.id === channel);
  const show = overview ? sections.filter((s) => s.books.length).slice(0, 1) : selected;
  const pending = menu.isPending || (!!active && !active.external && feed.isPending);
  const error = menu.error || feed.error;
  const searchPage = websiteSearch(site, filter);
  const picker = useSitePicker([site.id, site.revision, channel, page].join('/'));
  const enter = (c: Channel) => {
    open(site.id, c.id);
  };
  const home = () => {
    open(site.id);
  };
  const refresh = () => {
    if (menu.error) void menu.refetch();
    else feed.refresh();
  };
  return (
    <section className={'site-feed ' + (overview ? 'overview-feed' : '')}>
      <div className="site-feed-head">
        <h2>{site.name}</h2>
        {!overview && data && (
          <span className="date-note">
            {data.cached ? '缓存于' : '更新于'}{' '}
            {new Date(data.fetchedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {overview ? (
            <button className="visit-source" onClick={() => open(site.id)}>
              进入书源
              <ArrowRight size={15} />
            </button>
          ) : (
            <>
              {site.capabilities.loginUrl && (
                <Button size="sm" variant="ghost" onClick={() => setAccounts(true)}>
                  <UserRound size={15} />
                  原站账号
                </Button>
              )}
              {active && !active.external && (
                <Button
                  size="icon"
                  aria-label={'刷新' + site.name}
                  disabled={feed.isFetching}
                  variant="ghost"
                  onClick={refresh}
                >
                  <RefreshCw size={16} className={feed.isFetching ? 'animate-spin' : ''} />
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      {!overview && (
        <ChannelNavigator
          key={site.id + ':' + site.revision}
          site={site}
          channels={channels}
          channel={channel}
          active={active}
          enter={enter}
          home={home}
        />
      )}
      {!overview && (
        <div className="site-find">
          <div className="relative min-w-0 flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              className="pl-9"
              placeholder="筛选当前栏目中的书名、作者"
              aria-label="筛选当前栏目"
              value={filter}
              maxLength={128}
              onChange={(e) => {
                if (picker.waiting) picker.cancel();
                setFilter(e.target.value);
              }}
            />
          </div>
          {site.searchable && (
            <Button asChild size="sm">
              <Link to={'/books?view=search&site=' + site.id + '&term=' + encodeURIComponent(filter)}>
                搜全站
              </Link>
            </Button>
          )}
          {originalSite(site) && (
            <Link className="source-page-action" to={'/books?view=search&site=' + site.id}>
              带回作品
            </Link>
          )}
          {searchPage && originalSite(site) ? (
            <button
              type="button"
              className="source-page-action"
              disabled={picker.resolving}
              onClick={() => picker.begin(site, searchPage, (hit) => choose({ site, hit }))}
            >
              {filter.trim() ? '站内搜索' : '原站找书'}
              <ExternalLink size={14} />
            </button>
          ) : (
            searchPage && (
              <SiteLink site={site} url={searchPage} className="source-page-action">
                {new URL(searchPage).pathname === '/' ? '原站找书' : '原站搜索'}
                <ExternalLink size={14} />
              </SiteLink>
            )
          )}
        </div>
      )}
      <PickerStatus picker={picker} />
      {pending && (
        <div className="shelf-skeleton" role="status" aria-label={'加载' + site.name}>
          {[0, 1, 2, 3, 4, 5].map((n) => (
            <span key={n} />
          ))}
        </div>
      )}
      {error && <ErrorState compact message={errorMessage(error)} onRetry={refresh} />}
      {data?.warning && <p className="py-2 text-xs text-warning">{data.warning}。正在显示上次保存的列表。</p>}
      {!pending && !error && !active && (
        <p className="my-6 text-sm text-muted-foreground">
          可从上方入口打开原站，或
          <Link className="text-accent" to={'/books?view=search&site=' + site.id}>
            搜索书名或粘贴作品链接
          </Link>
          。
        </p>
      )}
      {term &&
        !pending &&
        !show.some((s) =>
          s.books.some((b) => normalize(b.title + ' ' + b.author + ' ' + (b.category || '')).includes(term)),
        ) && <p className="py-5 text-sm text-muted-foreground">当前栏目没有找到，试试原站或切换栏目。</p>}
      <div className={'feed-rows ' + (show.length === 1 ? 'single' : '')}>
        {show.map((s) => (
          <Stream key={s.channel.id} site={site} section={s} choose={choose} query={term} compact={overview} />
        ))}
      </div>
      {active?.paged && !overview && (
        <div className="reader-pager">
          <Button disabled={current === 1 || pending} onClick={() => open(site.id, active.id, current - 1)}>
            上一页
          </Button>
          <span>{current}</span>
          <Button
            disabled={current >= 1000 || pending || !show.some((s) => s.books.length)}
            onClick={() => open(site.id, active.id, current + 1)}
          >
            下一页
          </Button>
        </div>
      )}
      {accounts && <AccountSettings site={site} close={() => setAccounts(false)} />}
    </section>
  );
}

function LocalLinks({ sites, site, choose }: { sites: Site[]; site?: Site; choose: PickBook }) {
  const entries = useSiteLinks();
  const byId = useMemo(
    () => new Map((site ? [site] : sites.filter((s) => !s.capabilities.private)).map((s) => [s.id, s])),
    [sites, site],
  );
  const [group, setGroup] = useState('');
  const [limit, setLimit] = useState(24);
  const items = entries.filter(
    (link) => byId.has(link.siteId) && safeSiteUrl(byId.get(link.siteId)!, link.url),
  );
  if (site && !items.length) return null;
  const filtered = items.filter((x) => !group || x.group === group);
  return (
    <section className="site-feed saved-feed">
      <div className="site-feed-head">
        <h2>{site ? '本机已收藏' : '原站收藏'}</h2>
        {items.some((x) => x.group) && (
          <select
            className="ml-auto max-w-40 rounded-md border bg-background p-1.5 text-xs"
            value={group}
            aria-label="按收藏分组筛选"
            onChange={(e) => {
              setGroup(e.target.value);
              setLimit(24);
            }}
          >
            <option value="">全部分组</option>
            {Array.from(new Set(items.map((x) => x.group).filter(Boolean))).map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        )}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        原站书签只保存在这台设备。需要登录的作品由原站核对阅读权限。
      </p>
      {!filtered.length && (
        <p className="py-10 text-center text-sm text-muted-foreground">还没有收藏的原站作品</p>
      )}
      <ul className="book-hits">
        {filtered.slice(0, limit).map((x) => (
          <li className="min-w-0" key={x.siteId + x.url}>
            <ResultRow
              copies={[{ site: byId.get(x.siteId)!, hit: { ...x, intro: '', latest: x.chapter?.title || '' } }]}
              choose={choose}
            />
          </li>
        ))}
      </ul>
      {limit < filtered.length && (
        <Button className="my-3" onClick={() => setLimit(limit + 24)}>
          显示更多
        </Button>
      )}
    </section>
  );
}

function Related({ sites, recent, choose }: { sites: Site[]; recent: Book[]; choose: PickBook }) {
  const active = useIsFetching({ queryKey: ['book-feed'] });
  const client = useQueryClient(),
    links = useSiteLinks();
  const suggested = useMemo(() => {
    const publicSites = new Map(sites.filter((s) => !s.capabilities.private).map((s) => [s.id, s]));
    const data = new Set<Feed>();
    const matches = [];
    for (const [key, page] of client.getQueriesData<Feed>({ queryKey: ['book-feed'] })) {
      const source = publicSites.get(String(key[1]));
      if (!page || !source || source.revision !== key[2] || data.has(page)) continue;
      data.add(page);
      for (const part of page.sections) for (const hit of part.books) matches.push({ site: source, hit });
      if (matches.length > 1200) break;
    }
    return localPicks(
      matches,
      links.filter((l) => publicSites.has(l.siteId)),
      recent,
    );
  }, [active, sites, links, recent, client]);
  if (!suggested.length) return null;
  return (
    <section className="site-feed">
      <div className="site-feed-head">
        <h2>也许你喜欢</h2>
        <small className="date-note">来自已收藏的作者和分类</small>
      </div>
      <div className="feed-strip">
        {suggested.map((c) => (
          <Tile key={c.site.id + c.hit.url} {...c} choose={choose} />
        ))}
      </div>
    </section>
  );
}

export function Discover({
  sites,
  choose,
  local,
  recent,
}: {
  sites: Site[];
  choose: PickBook;
  local: boolean;
  recent: Book[];
}) {
  const examples = useSourceExamples(local);
  const [params, setParams] = useSearchParams();
  const id = params.get('site') || '';
  const resumeOffset = useRef(Math.max(0, Math.min(100000, Number(params.get('offset')) || 0)));
  useLayoutEffect(() => {
    const main = document.querySelector('main');
    if (main && resumeOffset.current > 0) {
      main.scrollTop = resumeOffset.current;
      resumeOffset.current = 0;
    }
  }, []);
  const channel = params.has('channel') ? Number(params.get('channel')) : undefined;
  const page = Math.min(1000, Math.max(1, Number(params.get('p')) || 1));
  const [siteFilter, setSiteFilter] = useState('');
  const [more, setMore] = useState(3);
  const [confirmed, setConfirmed] = useState('');
  const selected = sites.find((s) => s.id === id);
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = strip.current;
    const button = list?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (list && button) {
      const delta = button.getBoundingClientRect().left - list.getBoundingClientRect().left;
      if (delta < 0 || delta + button.offsetWidth > list.clientWidth) list.scrollLeft += delta - 25;
    }
  }, [id]);
  const collections = sites.filter((s) => !s.capabilities.private && s.capabilities.channels > 0);
  const filtered = sites.filter((s) => normalize(s.name + ' ' + s.group).includes(normalize(siteFilter)));
  const open: OpenSite = (site, channel, p) => {
    const params = new URLSearchParams({ view: 'discover' });
    if (site) params.set('site', site);
    if (channel !== undefined) params.set('channel', String(channel));
    if (p && p !== 1) params.set('p', String(p));
    setParams(params, { replace: true });
  };
  const initial = !selected && id !== 'saved';
  return (
    <div className="discovery-layout">
      <aside className="discovery-sidebar">
        <div className="site-strip" ref={strip}>
          <button aria-pressed={initial} onClick={() => open('')}>
            <Compass size={16} />
            综合推荐
          </button>
          <button aria-pressed={id === 'saved'} onClick={() => open('saved')}>
            <Bookmark size={16} />
            原站收藏
          </button>
          {sites.length > 10 && (
            <Input
              type="search"
              aria-label="筛选站点"
              placeholder="筛选站点"
              value={siteFilter}
              onChange={(e) => setSiteFilter(e.target.value)}
            />
          )}
          {filtered.slice(0, 24).map((s) => (
            <button key={s.id} aria-pressed={s.id === id} onClick={() => open(s.id)} title={s.name}>
              {s.priority > 0 ? <Star size={14} /> : <Globe2 size={14} />}
              <span>{s.name}</span>
              {s.capabilities.private && <small>{adultSite(s) ? '18+' : '私密'}</small>}
            </button>
          ))}
        </div>
        {filtered.length > 24 && (
          <select
            aria-label="更多站点"
            className="source-select"
            value=""
            onChange={(e) => open(e.target.value)}
          >
            <option value="">更多站点</option>
            {filtered.slice(24).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        {local && (
          <Link className="source-add-link" to="/books?view=sources">
            管理书源
            <ChevronRight size={14} />
          </Link>
        )}
      </aside>
      <div className="min-w-0">
        {selected ? (
          selected.capabilities.private && confirmed !== id ? (
            <section className="shelf-empty">
              <h2>{adultSite(selected) ? '此书源仅限成年人单独浏览' : '仅在本机浏览私密书源'}</h2>
              <p className="my-4 max-w-md text-sm text-muted-foreground">
                继续将访问该网站。内容不会出现在综合推荐，也不会分享给其他设备。
              </p>
              <Button onClick={() => setConfirmed(id)}>
                {adultSite(selected) ? '我已年满 18 岁，继续' : '继续浏览'}
              </Button>
            </section>
          ) : (
            <>
              <SiteFeed
                key={id + ':' + selected.revision}
                site={selected}
                open={open}
                page={page}
                channel={channel}
                choose={choose}
              />
              <LocalLinks key={id} choose={choose} site={selected} sites={sites} />
            </>
          )
        ) : id === 'saved' ? (
          <LocalLinks sites={sites} choose={choose} />
        ) : (
          <>
            <Related sites={collections} choose={choose} recent={recent} />
            {collections.slice(0, more).map((site) => (
              <SiteFeed key={site.id} page={1} site={site} overview open={open} choose={choose} />
            ))}
            {collections.length > more && (
              <Button className="my-5" onClick={() => setMore(more + 3)}>
                加载更多书源
              </Button>
            )}
            {!collections.length && (
              <section className="discover-empty">
                <Library size={32} className="text-accent" />
                <h2>{sites.length ? '发现新的书目' : '添加第一个书源'}</h2>
                <p>
                  {local
                    ? '从示例中选择书源，确认规则并启用。也可以导入自己的阅读 3.0 配置。'
                    : '请在主机上启用带推荐栏目的书源。'}
                </p>
                {local && (
                  <div className="source-starters">
                    {examples
                      .filter((x) => !x.private)
                      .slice(0, 4)
                      .map((example) => (
                        <Link
                          key={example.title}
                          to={'/books?view=sources&example=' + encodeURIComponent(example.address)}
                        >
                          <strong>{example.title}</strong>
                          <small>{example.hint}</small>
                          <ChevronRight size={16} />
                        </Link>
                      ))}
                  </div>
                )}
                {!!sites.length && (
                  <Button asChild className="mt-4">
                    <Link to="/books?view=search">搜索书名或链接</Link>
                  </Button>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
