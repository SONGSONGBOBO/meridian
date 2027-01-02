import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  FilePlus2,
  FolderOpen,
  LibraryBig,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Square,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogDescription,
} from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { request } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import { usePersonal as useProfile } from '../groups/personal/usePersonal';
import { personalVod } from '../groups/personal/vod';
import type { SystemInfo } from '../../lib/types';
import { historyStorageKey, historyAccessIdentity } from '../videos/history';
import { createApi, problem, type VodApi } from './api';
import { type Directory, type Cluster, type Hit, type Saved, restore, sourceKey } from './model';
import { Collections } from './Collections';
import { PersonalPage, Resume, Tabs, usePersonal } from './Home';
import './home.css';
import { Editor, Manager, type Edit } from './Sources';
import { useSearch } from './useSearch';
import { Results, Choose } from './Results';
import { Detail, type Chosen } from './Detail';
import './online.css';

function Reel() {
  return (
    <svg width="188" height="122" viewBox="0 0 188 122" fill="none" aria-hidden className="cinema-reel">
      <ellipse cx="89" cy="105" rx="76" ry="8" fill="currentColor" opacity=".08" />
      <g transform="rotate(-9 74 64)">
        <rect x="21" y="27" width="121" height="72" rx="8" fill="currentColor" opacity=".21" />
        <path d="M27 38h110M27 88h110" stroke="var(--card)" strokeWidth="5" strokeDasharray="7 5" />
      </g>
      <g transform="rotate(5 110 66)">
        <rect
          x="44"
          y="19"
          width="119"
          height="77"
          rx="8"
          fill="var(--card)"
          stroke="currentColor"
          strokeWidth="1.7"
        />
        <path d="M45 35h117M45 80h117" stroke="currentColor" strokeWidth="1.3" opacity=".75" />
        <path
          d="M52 27h103M52 88h103"
          stroke="currentColor"
          strokeWidth="6"
          strokeDasharray="7 5"
          opacity=".43"
        />
        <path d="m49 76 36-29 25 20 20-13 29 22" fill="currentColor" opacity=".09" />
        <circle cx="104" cy="57" r="15" fill="currentColor" />
        <path
          d="M100 50.8a1 1 0 0 1 1.6-.8l9 6.2a1 1 0 0 1 0 1.6l-9 6.2a1 1 0 0 1-1.6-.8z"
          fill="var(--card)"
        />
      </g>
    </svg>
  );
}
function Empty({
  admin,
  disabled,
  add,
  manage,
}: {
  admin: boolean;
  disabled: boolean;
  add: (d: Edit) => void;
  manage: () => void;
}) {
  return (
    <div className="cinema-welcome">
      <Reel />
      <h2>{disabled ? '影视源已全部停用' : admin ? '添加你的第一个影视源' : '暂无共享影视源'}</h2>
      <p>
        {disabled
          ? '启用一个来源后，就可以搜索和播放了。'
          : admin
            ? '导入已有的片单，或连接 CMS 接口。一次搜索多个片库，选集后直接在 Meridian 播放。'
            : '请在主机的「在线影视 → 管理来源」中为此设备开放片源。'}
      </p>
      {admin && (
        <div className="cinema-controls">
          <Button variant="primary" onClick={() => (disabled ? manage() : add({}))}>
            {disabled ? <Settings2 size={16} /> : <Plus size={16} />}
            {disabled ? '管理来源' : '添加影视源'}
          </Button>
          {!disabled && (
            <Button onClick={() => add({ example: true })}>
              <FilePlus2 size={16} />
              使用 MDN 样片
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
function Library({
  directory,
  api,
  storageKey,
  personalBinding,
  personalVersion,
  refresh,
}: {
  directory: Directory;
  api: VodApi;
  storageKey: string | null;
  personalBinding?: string;
  personalVersion: number;
  refresh: () => Promise<void>;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const sources = useMemo(() => directory.sources.filter((s) => s.enabled), [directory]);
  const [scope, filter] = useState(() => {
    const id = new URLSearchParams(location.search).get('source');
    return sources.find(s => s.id === id)?.id ?? '';
  });
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('source');
    if (!id) return;
    if (!sources.some(s => s.id === id)) toast('此影视源未启用或当前设备无权访问。');
    navigate(location.pathname, { replace: true });
  }, [location.search, location.pathname, sources, navigate]);
  const [input, setInput] = useState('');
  const [edit, openEditor] = useState<Edit>();
  const [managing, manage] = useState(false);
  const [choosing, choose] = useState<Cluster>();
  const [detail, show] = useState<Chosen>();
  const [opening, setOpening] = useState(false);
  const [failure, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const openingController = useRef<AbortController | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const query = useSearch(api);
  const stage = location.state?.vod;
  // Back/forward history outlives the in-memory catalogue on reload. A watch
  // entry must not start playback using a different, newly opened book.
  const inDetail =
    (stage === 'detail' || stage === 'watch') && !!detail && location.state?.visit === detail.visit;
  useEffect(() => {
    if ((stage === 'watch' || stage === 'detail') && !inDetail) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [stage, inDetail, navigate, location.pathname]);
  const shelf = usePersonal(api, directory, storageKey, inDetail, refresh, personalVersion, personalBinding);
  const isHome = shelf.section === 'home';
  const saved = useMemo(
    () => new Map(restore(storageKey).map((p) => [p.uid, p.index])),
    [storageKey, inDetail, query.result],
  );
  const [round, runId] = useState(0);
  const search = (value: string, sourceId = scope) => {
    const set = sources.filter((s) => !sourceId || s.id === sourceId);
    if (!set.length) return;
    runId((n) => n + 1);
    setError('');
    query.run(set, value);
  };
  const auto = useRef(false);
  const revision = sourceKey(directory.sources);
  const lastRevision = useRef(revision);
  useLayoutEffect(() => {
    if (lastRevision.current === revision) return;
    lastRevision.current = revision;
    abortOpen();
    auto.current = false;
    query.reset();
    filter('');
    if (
      detail &&
      detail.hits.some(
        (hit) => !sources.some((s) => s.id === hit.source.id && s.version === hit.source.version),
      )
    ) {
      show(undefined);
      if (inDetail) {
        toast('来源已变更，请重新搜索。');
        navigate(location.pathname, { replace: true, state: null });
      }
    }
  }, [revision, detail, sources, query.reset, inDetail, navigate, location.pathname]);
  useEffect(() => {
    // Local snapshots can be browsed immediately. Remote CMS requests only
    // happen on explicit search or browse, not just because the tab is open.
    if (auto.current || !sources.length) return;
    const id = setTimeout(() => {
      auto.current = true;
      query.run(scope ? sources.filter(s => s.id === scope) : sources, '', true);
    }, 0);
    return () => clearTimeout(id);
  }, [sources, query.run, scope]);
  useEffect(() => () => openingController.current?.abort(), []);
  const changed = async (label: string) => {
    openEditor(undefined);
    if (!managing) {
      filter('');
      setInput('');
    }
    toast.success(label);
    await refresh();
  };
  function abortOpen() {
    openingController.current?.abort();
    setOpening(false);
    choose(undefined);
    setError('');
  }
  function enter({ book, hits }: Omit<Chosen, 'visit'>) {
    const visit = crypto.getRandomValues(new Uint32Array(3)).join('-');
    show({ book, hits, visit });
    navigate(location.pathname, { state: { vod: 'detail', visit } });
  }
  async function open(hits: Hit[]) {
    openingController.current?.abort();
    const c = (openingController.current = new AbortController());
    setError('');
    setOpening(true);
    try {
      const book = await api.open(hits, c.signal);
      if (c.signal.aborted) return;
      choose(undefined);
      enter({ book, hits });
      const main = searchRef.current?.closest('main');
      if (main) main.scrollTop = 0;
    } catch (e) {
      if (!c.signal.aborted) setError(problem(e));
    } finally {
      if (!c.signal.aborted) setOpening(false);
    }
  }
  function pick(group: Cluster) {
    if (group.versions.length === 1) void open(group.versions);
    else {
      setError('');
      choose(group);
    }
  }
  async function reopen(row: Saved) {
    openingController.current?.abort();
    const c = (openingController.current = new AbortController());
    setError('');
    setOpening(true);
    try {
      const book = await api.revisit(row.uid, c.signal);
      if (c.signal.aborted) return;
      if (!book.info || !book.sourceIds?.length) throw Error();
      const hits: Hit[] = book.sourceIds.map((id) => {
        const source = sources.find((s) => s.id === id);
        if (!source) throw Error();
        return {
          ...book.info!,
          index: 0,
          uid: book.uid,
          source,
          batch: book.poster || '',
          hasPoster: !!book.poster,
        };
      });
      enter({ book, hits });
    } catch (e) {
      if (!c.signal.aborted) setError(problem(e));
    } finally {
      if (!c.signal.aborted) setOpening(false);
    }
  }
  function home() {
    abortOpen();
    setInput('');
    filter('');
    runId((n) => n + 1);
    if (sources.length) query.run(sources, '', true);
    else query.reset();
  }
  const busy = query.busy || opening;
  return (
    <div className="online-films">
      <div hidden={inDetail}>
        <header className="cinema-heading">
          <Button size="icon" asChild variant="ghost">
            <Link to="/videos" title="返回视频库" aria-label="返回视频库">
              <ArrowLeft size={18} />
            </Link>
          </Button>
          <h1>在线影视</h1>
          <span className="cinema-count">{sources.length} 个可用来源</span>
          <span className="cinema-fill" />
          {directory.admin && <Collections directory={directory} api={api} refresh={refresh} />}
          <Button
            variant="ghost"
            size="icon"
            aria-label="刷新来源"
            title="刷新来源"
            disabled={busy || refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await refresh();
              } finally {
                setRefreshing(false);
              }
            }}
          >
            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
          </Button>
          {directory.admin && (
            <Button
              onClick={() => {
                query.stop();
                abortOpen();
                manage(!managing);
              }}
              className="cinema-manager-link"
            >
              {managing ? (
                <>
                  <LibraryBig size={15} />
                  返回片库
                </>
              ) : (
                <>
                  <Settings2 size={15} />
                  管理来源
                </>
              )}
            </Button>
          )}
        </header>
        {managing && directory.admin ? (
          <Manager
            api={api}
            directory={directory}
            open={openEditor}
            changed={changed}
            refresh={refresh}
          />
        ) : !sources.length ? (
          <Empty
            admin={directory.admin}
            disabled={directory.sources.length > 0}
            add={openEditor}
            manage={() => manage(true)}
          />
        ) : (
          <>
            <Tabs shelf={shelf} returnHome={home} />
            {shelf.error && <p className="cinema-error">个人片单暂不可用。{shelf.error}</p>}
            {!isHome && (
              <PersonalPage
                shelf={shelf}
                directory={directory}
                reopen={(row) => void reopen(row)}
                disabled={opening || !!shelf.loading}
              />
            )}
            {isHome && (
              <>
                <form
                  className="cinema-query"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!opening) search(input);
                  }}
                >
                  <label className="cinema-query-field">
                    <Search size={17} />
                    <Input
                      ref={searchRef}
                      autoComplete="off"
                      spellCheck={false}
                      value={input}
                      maxLength={96}
                      placeholder="搜索片名、演员或关键词"
                      aria-label="搜索在线影视"
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && input) setInput('');
                      }}
                    />
                    {!!input && (
                      <button
                        type="button"
                        title="清空关键词"
                        aria-label="清空关键词"
                        onClick={() => {
                          setInput('');
                          searchRef.current?.focus();
                        }}
                      >
                        <X size={15} />
                      </button>
                    )}
                  </label>
                  <Button variant="primary" type="submit" disabled={opening}>
                    {input.trim() ? '搜索' : '浏览片库'}
                  </Button>
                  {query.busy && (
                    <Button onClick={query.stop}>
                      <Square size={12} />
                      停止
                    </Button>
                  )}
                </form>
                <div className="cinema-targets" role="group" aria-label="搜索范围">
                  {[{ id: '', name: '全部片源' }, ...sources].map((s) => (
                    <button
                      key={s.id}
                      aria-pressed={scope === s.id}
                      onClick={() => {
                        filter(s.id);
                        search(input, s.id);
                      }}
                      disabled={opening}
                      title={s.name}
                    >
                      {scope === s.id && <Check size={13} />}
                      <span>{s.name}</span>
                    </button>
                  ))}
                  {directory.admin && (
                    <button className="cinema-add" onClick={() => openEditor({})}>
                      <Plus size={14} />
                      添加影视源
                    </button>
                  )}
                </div>
              </>
            )}
            {failure && !choosing && (
              <p role="alert" className="cinema-error">
                {failure}
              </p>
            )}
            {opening && !choosing && (
              <div className="cinema-loading" role="status">
                <LoaderCircle size={15} className="animate-spin" />
                正在读取分集…
                <Button size="sm" onClick={abortOpen}>
                  取消
                </Button>
              </div>
            )}
            {isHome && !query.result?.keyword && !scope && (
              <Resume
                shelf={shelf}
                reopen={(row) => void reopen(row)}
                disabled={opening || !!shelf.loading}
              />
            )}
            {isHome &&
              (query.result ? (
                <Results
                  key={round}
                  api={api}
                  rows={query.result.rows}
                  keyword={query.result.keyword}
                  busy={query.busy}
                  more={query.more}
                  opening={opening || !!shelf.loading}
                  open={pick}
                  progress={saved}
                  review={
                    directory.admin
                      ? (row) => openEditor({ id: row.source.id, suggestedHosts: row.suggestedHosts })
                      : undefined
                  }
                />
              ) : (
                <div className="cinema-welcome">
                  <FolderOpen size={36} />
                  <h2>在片库中找作品</h2>
                  <p>输入片名后搜索，或选择「浏览片库」查看首页。搜索词只发送给所选片库。</p>
                  <Button onClick={() => searchRef.current?.focus()}>
                    <Search size={15} />
                    输入片名
                  </Button>
                </div>
              ))}
          </>
        )}
      </div>
      {edit && directory.admin && (
        <Editor
          api={api}
          directory={directory}
          edit={edit}
          changed={changed}
          close={() => openEditor(undefined)}
        />
      )}
      {choosing && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) abortOpen();
          }}
        >
          <DialogContent size="lg" className="cinema-dialog">
            <DialogHeader>
              <div>
                <DialogTitle>选择来源与版本</DialogTitle>
                <DialogDescription>单独打开一个版本，或手动组合多条线路。</DialogDescription>
              </div>
            </DialogHeader>
            <DialogBody>
              <Choose
                group={choosing}
                select={(hits) => void open(hits)}
                close={abortOpen}
                api={api}
                busy={opening}
                error={failure}
              />
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
      {inDetail && (
        <Detail
          key={detail.book.id}
          {...detail}
          personal={shelf.enabled}
          api={api}
          storageKey={storageKey}
          back={() => navigate(-1)}
        />
      )}
    </div>
  );
}

export default function OnlineVideos({ system }: { system: SystemInfo }) {
  const { data, me, client, local, waiting, message, version } = useProfile();
  const { token, desktop } = getRuntime();
  const access = useMemo(
    () => ({ token, desktop, localAccess: system.localAccess === true }),
    [token, desktop, system.localAccess],
  );
  const ident = useMemo(() => historyAccessIdentity(access), [access]);
  const bindingId = me?.bindingId;
  const scope = system.workspaceId + ':' + ident.surface + ':' + ident.auth + ':' + (bindingId ?? '');
  const api = useMemo(() => {
    const direct = createApi(system.workspaceId, bindingId);
    return data ? personalVod(direct, client, data, token.startsWith('mg1.')) : direct;
  }, [system.workspaceId, scope, bindingId, data, client, token]);
  const capabilities = useQuery({
    queryKey: ['media-capabilities', system.workspaceId, ident.surface, ident.auth],
    queryFn: ({ signal }) =>
      request<{ rootId?: string; serverId?: string }>('/api/capabilities', { signal }),
    retry: false,
    staleTime: 60000,
  });
  const q = useQuery({
    queryKey: ['online-films', scope],
    queryFn: ({ signal }) => api.list(signal),
    retry: false,
    gcTime: 0,
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
  });
  const base = historyStorageKey(capabilities.data, access, ident);
  const refresh = useCallback(async () => {
    await q.refetch();
  }, [q.refetch]);
  if (waiting) return (
    <section className="online-films cinema-welcome" role="status">
      <p>{message || '正在核对个人同步身份…'}</p>
      <Link className="text-accent" to="/groups/sync?view=personal">查看个人同步</Link>
    </section>
  );
  if (q.isError)
    return (
      <section className="online-films cinema-welcome">
        <h1>在线影视暂不可用</h1>
        <p role="alert">{problem(q.error)}</p>
        <Button onClick={() => void refresh()}>重试</Button>
      </section>
    );
  if (!q.data)
    return (
      <section className="online-films cinema-loading" role="status">
        <LoaderCircle className="animate-spin" size={18} />
        正在读取影视源…
      </section>
    );
  return (
    <Library
      key={scope}
      directory={q.data}
      api={api}
      storageKey={local && base ? base + ':vod-v1' : null}
      personalBinding={bindingId}
      personalVersion={version}
      refresh={refresh}
    />
  );
}
