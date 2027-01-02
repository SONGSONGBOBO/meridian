import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Clock3,
  Database,
  Layers3,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { ErrorState } from '../../components/ui/error-state';
import { Input } from '../../components/ui/input';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { errorMessage } from '../../lib/http';
import {
  catalogApi,
  sourceApi,
  type CatalogStatus,
  type Site,
} from './sources';
import {
  CATALOG_BATCH_SIZES,
  CATALOG_SOURCE_PAGE_SIZE,
  DEFAULT_CATALOG_BATCH,
  catalogClearTargetAllowed,
  catalogEligibility,
  catalogSourceStop,
  classifyCatalogStop,
  coveredChannelCount,
  createCatalogBatch,
  currentCatalogEntries,
  filterCatalogSites,
  initialCatalogRunState,
  planCatalogBatch,
  type CatalogBatchController,
  type CatalogGroup,
  type CatalogRunState,
  type CatalogSourceIdentity,
} from './catalogRefresh';
import './catalogManager.css';

type ClearTarget = { all: true } | { all: false; site: Site; revision: number };
type Scope = 'batch' | 'single';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function updatedText(value: number | null | undefined) {
  if (!value || !Number.isFinite(value) || value <= 0) return '从未更新';
  return dateFormat.format(new Date(value));
}

function permissionChangedError() {
  const error = new Error('书源或权限已变化，已中止更新。');
  error.name = 'CatalogPermissionChanged';
  (error as Error & { code?: string }).code = 'permission_changed';
  return error;
}

export default function CatalogManager({
  sites,
  manage,
  close,
}: {
  sites: Site[];
  manage: boolean;
  close: () => void;
}) {
  const client = useQueryClient();
  const manageableSites = useMemo(
    () => sites.filter((site) => site.enabled && !site.issue && !site.capabilities?.private),
    [sites],
  );
  const [selectedId, setSelectedId] = useState('');
  const selectedSite = manageableSites.find((site) => site.id === selectedId);
  const [sourceFilter, setSourceFilter] = useState('');
  const [sourceLimit, setSourceLimit] = useState(CATALOG_SOURCE_PAGE_SIZE);
  const [scope, setScope] = useState<Scope>('batch');
  const [limit, setLimit] = useState<number>(DEFAULT_CATALOG_BATCH);
  const [groupKey, setGroupKey] = useState(0);
  const [batch, setBatch] = useState<CatalogRunState>(() => initialCatalogRunState());
  const [notice, setNotice] = useState('');
  const [clearTarget, setClearTarget] = useState<ClearTarget | null>(null);
  const [clearing, setClearing] = useState(false);
  const runRef = useRef<CatalogBatchController | null>(null);
  const runToken = useRef(0);
  const pendingStatusRefresh = useRef(false);
  const observedWritten = useRef(0);
  const mounted = useRef(true);
  const panelRef = useRef<HTMLElement>(null);
  const sitesRef = useRef(sites);
  sitesRef.current = sites;
  const manageRef = useRef(manage);
  manageRef.current = manage;
  const lifecycleRef = useRef<CatalogSourceIdentity | null>(null);

  const status = useQuery({
    queryKey: ['book-catalog-status'],
    queryFn: ({ signal }) => catalogApi.status(signal),
    enabled: manage,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  const catalogMap = useMemo(
    () => currentCatalogEntries(manageableSites, status.data?.sources ?? []),
    [manageableSites, status.data],
  );

  const filteredSites = useMemo(
    () => filterCatalogSites(manageableSites, sourceFilter),
    [manageableSites, sourceFilter],
  );
  const shownSites = filteredSites.slice(0, sourceLimit);

  const totals = useMemo(() => {
    let books = 0;
    let channels = 0;
    let updatedAt = 0;
    for (const entry of catalogMap.values()) {
      books += entry.books;
      channels += entry.channels;
      updatedAt = Math.max(updatedAt, entry.updatedAt);
    }
    return { books, channels, updatedAt };
  }, [catalogMap]);

  const menu = useQuery({
    queryKey: ['book-menu', selectedSite?.id ?? '', selectedSite?.revision ?? 0],
    queryFn: ({ signal }) => sourceApi.menu(selectedSite!.id, signal),
    enabled: manage && !!selectedSite && selectedSite.enabled && !selectedSite.issue,
    retry: false,
    staleTime: 0,
    gcTime: 60_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });

  const menuData = menu.data;
  const menuMatches = !!selectedSite && menuData?.revision === selectedSite.revision;
  const eligibility = useMemo(
    () => catalogEligibility(selectedSite, menuMatches ? menuData?.catalog : undefined),
    [selectedSite, menuMatches, menuData?.catalog],
  );
  const effectiveGroupKey = eligibility.groups.some((group) => group.key === groupKey)
    ? groupKey
    : (eligibility.groups[0]?.key ?? 0);
  const planned = useMemo(
    () =>
      planCatalogBatch(eligibility.groups, {
        key: scope === 'single' ? effectiveGroupKey : null,
        limit,
      }),
    [eligibility.groups, scope, effectiveGroupKey, limit],
  );

  function flushCatalogRefresh() {
    if (!pendingStatusRefresh.current) return;
    pendingStatusRefresh.current = false;
    void client.invalidateQueries({ queryKey: ['book-catalog-status'] });
    client.removeQueries({ queryKey: ['book-search-return'] });
  }

  function cancelRun(message = '', flush = true) {
    runToken.current++;
    const run = runRef.current;
    runRef.current = null;
    if (flush) flushCatalogRefresh();
    else pendingStatusRefresh.current = false;
    observedWritten.current = 0;
    run?.dispose();
    if (mounted.current) {
      setBatch(initialCatalogRunState());
      setNotice(message);
    }
  }

  function sourceStillAllowed(sourceId: string, revision: number) {
    if (!manageRef.current) return false;
    const site = sitesRef.current.find((item) => item.id === sourceId);
    return (
      !!site &&
      site.enabled &&
      site.revision === revision &&
      !site.capabilities?.private &&
      !site.issue
    );
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      runToken.current++;
      flushCatalogRefresh();
      runRef.current?.dispose();
      runRef.current = null;
    };
  }, [client]);

  useEffect(() => {
    if (!manage) {
      if (selectedId) cancelRun('本机管理权限已变化，已中止更新。');
      lifecycleRef.current = null;
      setSelectedId('');
      return;
    }
    if (!selectedId) {
      lifecycleRef.current = null;
      return;
    }
    const currentIdentity = selectedSite
      ? {
          id: selectedSite.id,
          revision: selectedSite.revision,
          enabled: selectedSite.enabled,
          issue: selectedSite.issue,
        }
      : null;
    const stopped = catalogSourceStop(lifecycleRef.current, currentIdentity);
    if (stopped) {
      cancelRun(stopped.message);
      lifecycleRef.current = null;
      if (stopped.kind !== 'changed') setSelectedId('');
      return;
    }
    lifecycleRef.current = currentIdentity;
  }, [
    manage,
    selectedId,
    selectedSite?.id,
    selectedSite?.revision,
    selectedSite?.enabled,
    selectedSite?.issue,
  ]);

  useEffect(() => {
    setScope('batch');
    setLimit(DEFAULT_CATALOG_BATCH);
    setGroupKey(0);
  }, [selectedId, selectedSite?.revision]);

  useEffect(() => {
    if (selectedId) panelRef.current?.scrollIntoView?.({ block: 'start' });
  }, [selectedId]);

  const batchActive = batch.status === 'running' || batch.status === 'pausing';
  const batchHeld = batch.status === 'paused' || batch.status === 'stopped';
  const controlsLocked = batchActive || batchHeld;
  const clearLocked = controlsLocked;
  const canStart =
    manage &&
    !!selectedSite &&
    eligibility.allowed &&
    planned.length > 0 &&
    !controlsLocked &&
    batch.status !== 'blocked';

  function channelTitle(channelId: number) {
    return (
      menuData?.channels.find((channel) => channel.id === channelId)?.title ??
      '未命名栏目'
    );
  }

  function groupLabel(group: Pick<CatalogGroup, 'channel' | 'channels'>) {
    const representative = channelTitle(group.channel);
    const coverage =
      group.channels.length > 1 ? `覆盖 ${group.channels.length} 个栏目` : '单个栏目';
    return `${representative}（${coverage}）`;
  }

  function chooseSource(sourceId: string) {
    if (!manage || sourceId === selectedId) return;
    cancelRun('');
    const site = sitesRef.current.find((item) => item.id === sourceId);
    lifecycleRef.current = site
      ? { id: site.id, revision: site.revision, enabled: site.enabled, issue: site.issue }
      : null;
    setSelectedId(sourceId);
    setNotice('');
    setScope('batch');
    setLimit(DEFAULT_CATALOG_BATCH);
    setGroupKey(0);
  }

  function beginRun() {
    if (!canStart || !selectedSite || !eligibility.allowed) return;
    const tasks = planCatalogBatch(eligibility.groups, {
      key: scope === 'single' ? effectiveGroupKey : null,
      limit,
    });
    if (!tasks.length) return;
    cancelRun('');
    const token = ++runToken.current;
    const sourceId = selectedSite.id;
    const revision = selectedSite.revision;
    observedWritten.current = 0;
    pendingStatusRefresh.current = false;
    const controller = createCatalogBatch(tasks, {
      request: async (task, signal) => {
        if (!sourceStillAllowed(sourceId, revision)) throw permissionChangedError();
        const feed = await sourceApi.explore(selectedSite, task.channel, 1, true, signal);
        if (!sourceStillAllowed(sourceId, revision)) throw permissionChangedError();
        return feed;
      },
      onChange: (next) => {
        if (!mounted.current || runToken.current !== token) return;
        setBatch(next);
        if (next.written > observedWritten.current) {
          observedWritten.current = next.written;
          pendingStatusRefresh.current = true;
        }
        if (['paused', 'stopped', 'blocked', 'done'].includes(next.status))
          flushCatalogRefresh();
      },
    });
    runRef.current = controller;
    setBatch(controller.getState());
    setNotice('');
    void controller.start();
  }

  function resumeRun() {
    const controller = runRef.current;
    if (!controller || !selectedSite || !eligibility.allowed) return;
    if (!sourceStillAllowed(selectedSite.id, selectedSite.revision)) {
      cancelRun('书源或权限已变化，已中止更新。');
      return;
    }
    void controller.resume();
  }

  function reloadPolicy() {
    cancelRun('');
    void menu.refetch();
    if (status.isError) void status.refetch();
  }

  async function confirmClear() {
    if (!clearTarget || clearing) return;
    const target = clearTarget;
    if (!manageRef.current) {
      toast.error('本机管理权限已变化，未清理本地书目。');
      return;
    }
    if (!target.all) {
      const live = sitesRef.current.find((site) => site.id === target.site.id);
      if (!catalogClearTargetAllowed({ sourceId: target.site.id, revision: target.revision }, live)) {
        toast.error(
          live && live.revision !== target.revision
            ? '书源已更新，本次清理已取消，请重新确认。'
            : '书源已不可用，未清理本地书目。',
        );
        setClearTarget(null);
        void client.invalidateQueries({ queryKey: ['book-catalog-status'] });
        return;
      }
    }
    setClearing(true);
    try {
      cancelRun('', false);
      const result = await catalogApi.clear(target.all ? undefined : target.site.id);
      if (target.all) {
        client.setQueryData<CatalogStatus>(['book-catalog-status'], (old) =>
          old ? { ...old, sources: [] } : old,
        );
        client.removeQueries({ queryKey: ['book-feed'] });
      } else {
        client.setQueryData<CatalogStatus>(['book-catalog-status'], (old) =>
          old
            ? { ...old, sources: old.sources.filter((entry) => entry.sourceId !== target.site.id) }
            : old,
        );
        client.removeQueries({ queryKey: ['book-feed', target.site.id] });
      }
      client.removeQueries({ queryKey: ['book-search-return'] });
      await client.invalidateQueries({ queryKey: ['book-catalog-status'] });
      if (!mounted.current) return;
      toast.success(`已清理 ${result.removed} 条本地书目索引，书架、收藏和下载保持不变。`);
      setClearTarget(null);
    } catch (error) {
      if (mounted.current) toast.error(errorMessage(error));
    } finally {
      if (mounted.current) setClearing(false);
    }
  }

  if (!manage) return null;

  const menuStop = classifyCatalogStop(menu.error);
  const batchLabel =
    batch.status === 'running'
      ? '正在更新'
      : batch.status === 'pausing'
        ? '等待当前栏目完成后暂停'
        : batch.status === 'paused'
          ? '已暂停'
          : batch.status === 'stopped'
            ? '已停止'
            : batch.status === 'blocked'
              ? '更新已停止'
              : batch.status === 'done'
                ? '本次更新完成'
                : '';
  const waiting = Math.max(0, batch.remaining.length - (batch.current ? 1 : 0));
  const canClearAll = catalogMap.size > 0 && totals.books + totals.channels > 0;
  const updatePanel = selectedSite ? (
    <section
      ref={panelRef}
      className="catalog-panel"
      aria-label={`${selectedSite.name} 的书目更新`}
    >
      <div className="catalog-panel-head">
        <div>
          <h3>{selectedSite.name}</h3>
          <p>
            当前收录 {catalogMap.get(selectedSite.id)?.books ?? 0} 本书目、
            {catalogMap.get(selectedSite.id)?.channels ?? 0} 个栏目
          </p>
        </div>
      </div>

      {menu.isPending || menu.isFetching ? (
        <p className="catalog-loading" role="status">
          正在读取可更新的栏目…
        </p>
      ) : menu.error ? (
        menuStop ? (
          <div className="catalog-blocking" role="alert">
            <ShieldAlert size={18} aria-hidden="true" />
            <div>
              <strong>{menuStop.title}</strong>
              <p>{menuStop.message}</p>
              <Button size="sm" onClick={reloadPolicy}>
                <RotateCcw size={14} />
                重新读取
              </Button>
            </div>
          </div>
        ) : (
          <ErrorState
            compact
            message={errorMessage(menu.error)}
            onRetry={() => void menu.refetch()}
          />
        )
      ) : menuMatches && menuData ? (
        !eligibility.allowed ? (
          <div className="catalog-policy is-disabled">
            <ShieldAlert size={17} aria-hidden="true" />
            <div>
              <strong>暂不支持自动更新</strong>
              <p>{eligibility.reason}</p>
            </div>
          </div>
        ) : (
          <>
            <div className="catalog-controls">
              <label className="catalog-field">
                <span>更新方式</span>
                <select
                  className="source-select"
                  value={scope}
                  disabled={controlsLocked || batch.status === 'blocked'}
                  onChange={(event) => setScope(event.target.value as Scope)}
                >
                  <option value="batch">按批次更新</option>
                  <option value="single">只更新一个栏目组</option>
                </select>
              </label>
              {scope === 'single' ? (
                <label className="catalog-field">
                  <span>选择栏目组</span>
                  <select
                    className="source-select"
                    aria-label="选择栏目组"
                    value={effectiveGroupKey}
                    disabled={controlsLocked || batch.status === 'blocked'}
                    onChange={(event) => setGroupKey(Number(event.target.value))}
                  >
                    {eligibility.groups.map((group) => (
                      <option key={group.key} value={group.key}>
                        {groupLabel(group)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="catalog-field">
                  <span>最大批次</span>
                  <select
                    className="source-select"
                    value={limit}
                    disabled={controlsLocked || batch.status === 'blocked'}
                    onChange={(event) => setLimit(Number(event.target.value))}
                  >
                    {CATALOG_BATCH_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size} 组
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="catalog-run-controls">
                {batchActive && (
                  <>
                    <Button
                      onClick={() => runRef.current?.pause()}
                      disabled={batch.status === 'pausing'}
                    >
                      <Pause size={15} />
                      当前完成后暂停
                    </Button>
                    <Button onClick={() => runRef.current?.stop('已停止，剩余请求可稍后继续。')}>
                      <Square size={15} />
                      停止
                    </Button>
                  </>
                )}
                {batchHeld && (
                  <>
                    <Button
                      variant="primary"
                      onClick={resumeRun}
                      disabled={!batch.remaining.length}
                    >
                      <Play size={15} />
                      继续剩余 {batch.remaining.length} 组
                    </Button>
                    <Button onClick={() => cancelRun('')}>取消本次</Button>
                  </>
                )}
                {!controlsLocked && batch.status !== 'blocked' && (
                  <Button variant="primary" onClick={beginRun} disabled={!canStart}>
                    <RefreshCw size={15} />
                    更新 {planned.length} 个栏目组
                  </Button>
                )}
              </div>
            </div>

            <div className="catalog-plan-meta">
              <p>
                本次将更新 <strong>{planned.length}</strong> 个栏目组，共覆盖{' '}
                <strong>{coveredChannelCount(planned)}</strong>{' '}
                个栏目。每组只读取公开列表首页一次，再次点击才会开始下一轮。
              </p>
              <details>
                <summary>查看本次包含的栏目</summary>
                <ul className="catalog-plan-list">
                  {planned.map((group) => (
                    <li key={group.key}>
                      <span>{groupLabel(group)}</span>
                      <small>{group.channels.map(channelTitle).join('、')}</small>
                    </li>
                  ))}
                </ul>
              </details>
            </div>

            {batch.status !== 'idle' && (
              <div className="catalog-progress" aria-live="polite">
                <div className="catalog-progress-head">
                  <strong>{batchLabel}</strong>
                  <span>
                    {batch.completed.length} / {batch.planned.length} 组
                  </span>
                </div>
                <progress
                  className="catalog-progress-bar"
                  value={batch.completed.length}
                  max={batch.planned.length}
                  aria-label="书目更新进度"
                />
                <div className="catalog-outcome-counts">
                  <span className="is-written">成功写入 {batch.written}</span>
                  <span className="is-unwritten">未写入 {batch.unwritten}</span>
                  <span className="is-failed">失败 {batch.failed}</span>
                  <span>待处理 {waiting}</span>
                </div>
                {batch.current && <p>正在更新：{groupLabel(batch.current)}</p>}
                {(batch.status === 'paused' || batch.status === 'stopped') && batch.notice && (
                  <p className="catalog-run-notice">{batch.notice}</p>
                )}
              </div>
            )}

            {batch.status === 'blocked' && (
              <div className="catalog-blocking" role="alert">
                <ShieldAlert size={18} aria-hidden="true" />
                <div>
                  <strong>{batch.stop?.title || '更新已停止'}</strong>
                  <p>{batch.notice}</p>
                  <Button size="sm" onClick={reloadPolicy}>
                    <RotateCcw size={14} />
                    重新读取
                  </Button>
                </div>
              </div>
            )}

            {batch.completed.length > 0 && (
              <ul className="catalog-results" aria-label="更新结果">
                {batch.completed.map((item) => (
                  <li key={item.key} className={`is-${item.status}`}>
                    <span className="catalog-result-mark" aria-hidden="true" />
                    <div className="min-w-0">
                      <strong>{groupLabel(item)}</strong>
                      {item.message && <p>{item.message}</p>}
                    </div>
                    <span className="catalog-result-status">
                      {item.status === 'written'
                        ? '成功写入'
                        : item.status === 'unwritten'
                          ? '未写入'
                          : '失败'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )
      ) : null}
    </section>
  ) : null;

  return (
    <section className="catalog-manager">
      <div className="catalog-head">
        <Button size="sm" variant="ghost" onClick={close}>
          <ArrowLeft size={15} />
          返回书源
        </Button>
        <div className="min-w-0">
          <h2>本地书目</h2>
          <p>仅本机管理员可用。</p>
        </div>
      </div>

      <div className="catalog-note">
        <Database size={17} aria-hidden="true" />
        <p>
          <strong>本地书目是公开列表页的轻量索引，不是正文缓存。</strong>
          用于发现和搜索。清理它不会删除书架、收藏、下载或阅读进度。
        </p>
      </div>

      {notice && (
        <div className="catalog-notice" role="status">
          <span>{notice}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>
            <X size={15} />
          </button>
        </div>
      )}

      {status.isError && !status.data ? (
        <ErrorState
          message={errorMessage(status.error)}
          onRetry={() => void status.refetch()}
        />
      ) : status.isPending && !status.data ? (
        <p className="catalog-loading" role="status">
          正在读取本地书目状态…
        </p>
      ) : (
        <>
          {status.isError && (
            <ErrorState
              compact
              message={errorMessage(status.error)}
              onRetry={() => void status.refetch()}
            />
          )}
          <div className="catalog-summary" aria-label="本地书目概览">
            <div>
              <Database size={19} aria-hidden="true" />
              <span>
                <small>本地书目条目</small>
                <strong>{totals.books}</strong>
              </span>
            </div>
            <div>
              <Layers3 size={19} aria-hidden="true" />
              <span>
                <small>已收录栏目</small>
                <strong>{totals.channels}</strong>
              </span>
            </div>
            <div>
              <Clock3 size={19} aria-hidden="true" />
              <span>
                <small>最后更新时间</small>
                <strong>{totals.updatedAt ? updatedText(totals.updatedAt) : '尚无索引'}</strong>
              </span>
            </div>
          </div>

          {updatePanel}

          <div className="catalog-management-heading">
            <div>
              <h3>按书源查看</h3>
              <p>只显示当前启用的公开书源。</p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={!canClearAll || clearing || clearLocked}
              title={clearLocked ? '请先结束当前更新' : undefined}
              onClick={() => setClearTarget({ all: true })}
            >
              <Trash2 size={14} />
              清理全部书目
            </Button>
          </div>

          {!manageableSites.length ? (
            <p className="catalog-empty">没有可用于本地书目的公开书源。</p>
          ) : (
            <>
              <div className="catalog-source-filter">
                <div className="catalog-source-search">
                  <Search size={15} aria-hidden="true" />
                  <Input
                    type="search"
                    value={sourceFilter}
                    maxLength={64}
                    aria-label="筛选书源"
                    placeholder="按名称或分组筛选书源"
                    onChange={(event) => {
                      setSourceFilter(event.target.value);
                      setSourceLimit(CATALOG_SOURCE_PAGE_SIZE);
                    }}
                  />
                  {sourceFilter && (
                    <button
                      type="button"
                      aria-label="清除书源筛选"
                      onClick={() => {
                        setSourceFilter('');
                        setSourceLimit(CATALOG_SOURCE_PAGE_SIZE);
                      }}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
                <span>
                  {sourceFilter
                    ? `找到 ${filteredSites.length} 个书源`
                    : `共 ${manageableSites.length} 个书源`}
                </span>
              </div>

              {filteredSites.length ? (
                <>
                  <ul className="catalog-source-list">
                    {shownSites.map((site) => {
                      const entry = catalogMap.get(site.id);
                      const selected = site.id === selectedId;
                      const clearable = !!entry && entry.books + entry.channels > 0;
                      return (
                        <li
                          key={site.id}
                          className={'catalog-source-row' + (selected ? ' is-selected' : '')}
                        >
                          <button
                            type="button"
                            className="catalog-source-main"
                            aria-pressed={selected}
                            onClick={() => chooseSource(site.id)}
                          >
                            <span className="catalog-source-marker" aria-hidden="true" />
                            <span className="catalog-source-identity">
                              <strong>{site.name}</strong>
                              <small>{site.group || '公开书源'}</small>
                            </span>
                            <span className="catalog-source-stats">
                              <span>
                                <strong>{entry?.books ?? 0}</strong>
                                <small>本书目</small>
                              </span>
                              <span>
                                <strong>{entry?.channels ?? 0}</strong>
                                <small>个栏目</small>
                              </span>
                              <span>
                                <strong title={updatedText(entry?.updatedAt)}>
                                  {updatedText(entry?.updatedAt)}
                                </strong>
                                <small>最后更新</small>
                              </span>
                            </span>
                          </button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`清理 ${site.name} 的书目索引`}
                            disabled={!clearable || clearing || clearLocked}
                            title={clearLocked ? '请先结束当前更新' : undefined}
                            onClick={() =>
                              setClearTarget({ all: false, site, revision: site.revision })
                            }
                          >
                            <Trash2 size={14} />
                            清理
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                  {filteredSites.length > shownSites.length && (
                    <div className="catalog-load-more">
                      <span>
                        已显示 {shownSites.length} / {filteredSites.length}
                      </span>
                      <Button
                        size="sm"
                        onClick={() => setSourceLimit((value) => value + CATALOG_SOURCE_PAGE_SIZE)}
                      >
                        显示更多
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <p className="catalog-empty">没有匹配的书源。</p>
              )}
            </>
          )}

        </>
      )}

      {clearTarget && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !clearing) setClearTarget(null);
          }}
        >
          <DialogContent size="sm" showClose={!clearing}>
            <DialogHeader>
              <DialogTitle>
                {clearTarget.all ? '清理全部本地书目' : '清理单个书源的书目'}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {clearTarget.all
                  ? `将清理本机全部书目索引，当前列表合计 ${totals.books} 本书目、${totals.channels} 个栏目。`
                  : `将清理「${clearTarget.site.name}」的书目索引，当前收录 ${catalogMap.get(clearTarget.site.id)?.books ?? 0} 本书目、${catalogMap.get(clearTarget.site.id)?.channels ?? 0} 个栏目。`}
              </DialogDescription>
              <p className="catalog-confirm-note">
                不会删除书架、本机收藏、下载、正文缓存或阅读进度。清理后，发现页和搜索不会再用到这些旧条目。
              </p>
            </DialogBody>
            <DialogFooter>
              <Button disabled={clearing} onClick={() => setClearTarget(null)}>
                取消
              </Button>
              <Button variant="destructive" loading={clearing} onClick={() => void confirmClear()}>
                确认清理
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
