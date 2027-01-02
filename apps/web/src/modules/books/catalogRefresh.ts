export const CATALOG_BATCH_SIZES = [4, 8, 12, 20] as const;
export const DEFAULT_CATALOG_BATCH = 8;
export const MAX_CATALOG_BATCH = 20;
export const CATALOG_SOURCE_PAGE_SIZE = 20;

export interface CatalogGroup {
  key: number;
  channel: number;
  channels: number[];
}

export interface CatalogMenuPolicy {
  indexable: boolean;
  reason?: string | null;
  groups?: readonly CatalogGroup[] | null;
}

export interface CatalogSiteLike {
  enabled: boolean;
  issue?: string | null;
  capabilities?: { private?: boolean } | null;
}

export interface CatalogInventorySite extends CatalogSiteLike {
  id: string;
  revision: number;
}

export interface CatalogStatusEntry {
  sourceId: string;
  revision: number;
  books: number;
  channels: number;
  updatedAt: number;
}

export interface CatalogEligibility {
  allowed: boolean;
  reason: string;
  groups: CatalogGroup[];
}

export interface CatalogSourceIdentity {
  id: string;
  revision: number;
  enabled: boolean;
  issue: string | null;
}

export interface CatalogSourceStop {
  kind: 'removed' | 'disabled' | 'changed';
  message: string;
}

export function catalogSourceStop(
  previous: CatalogSourceIdentity | null,
  current: CatalogSourceIdentity | null,
): CatalogSourceStop | null {
  if (!current) {
    return { kind: 'removed', message: '书源已移除或不再可用，已中止更新。' };
  }
  if (!current.enabled) {
    return { kind: 'disabled', message: '书源已停用，已中止更新。' };
  }
  if (
    previous &&
    (previous.id !== current.id ||
      previous.revision !== current.revision ||
      previous.enabled !== current.enabled ||
      previous.issue !== current.issue)
  ) {
    return {
      kind: 'changed',
      message: '书源版本或规则状态已变化，已中止本次更新，请重新确认。',
    };
  }
  return null;
}

function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function cloneGroup(group: CatalogGroup): CatalogGroup {
  return { key: group.key, channel: group.channel, channels: [...group.channels] };
}

export function sanitizeCatalogGroups(groups: unknown): CatalogGroup[] {
  if (!Array.isArray(groups)) return [];
  const out: CatalogGroup[] = [];
  const byKey = new Map<number, CatalogGroup>();
  const byChannel = new Map<number, CatalogGroup>();
  for (const raw of groups) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Partial<CatalogGroup>;
    if (!validId(entry.key) || !validId(entry.channel) || !Array.isArray(entry.channels)) continue;
    const channels = Array.from(new Set(entry.channels.filter(validId)));
    if (!channels.length) continue;
    const sameKey = byKey.get(entry.key);
    if (sameKey) {
      sameKey.channels = Array.from(new Set([...sameKey.channels, ...channels]));
      continue;
    }
    const sameRequest = byChannel.get(entry.channel);
    if (sameRequest) {
      sameRequest.channels = Array.from(new Set([...sameRequest.channels, ...channels]));
      byKey.set(entry.key, sameRequest);
      continue;
    }
    const group: CatalogGroup = { key: entry.key, channel: entry.channel, channels };
    byKey.set(group.key, group);
    byChannel.set(group.channel, group);
    out.push(group);
  }
  return out;
}

export function currentCatalogEntries(
  sites: readonly CatalogInventorySite[],
  entries: readonly CatalogStatusEntry[],
): Map<string, CatalogStatusEntry> {
  const eligible = new Map(
    sites
      .filter((site) => site.enabled && !site.issue && !site.capabilities?.private)
      .map((site) => [site.id, site.revision]),
  );
  const current = new Map<string, CatalogStatusEntry>();
  for (const entry of entries) {
    if (eligible.get(entry.sourceId) !== entry.revision) continue;
    const previous = current.get(entry.sourceId);
    if (!previous || entry.updatedAt > previous.updatedAt) current.set(entry.sourceId, entry);
  }
  return current;
}

export function catalogClearTargetAllowed(
  target: { sourceId: string; revision: number },
  current: CatalogInventorySite | null | undefined,
): boolean {
  return (
    !!current &&
    current.id === target.sourceId &&
    current.enabled &&
    !current.issue &&
    !current.capabilities?.private &&
    current.revision === target.revision
  );
}

export function filterCatalogSites<T extends { name: string; group: string }>(
  sites: readonly T[],
  query: string,
): T[] {
  const term = query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ');
  if (!term) return [...sites];
  return sites.filter((site) =>
    `${site.name} ${site.group}`
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\s+/gu, ' ')
      .includes(term),
  );
}

export function catalogEligibility(
  site: CatalogSiteLike | null | undefined,
  catalog: CatalogMenuPolicy | null | undefined,
): CatalogEligibility {
  if (!site) return { allowed: false, reason: '请选择一个书源。', groups: [] };
  if (!site.enabled) return { allowed: false, reason: '书源已停用。', groups: [] };
  if (site.capabilities?.private) return { allowed: false, reason: '私密书源不进入本地书目。', groups: [] };
  if (site.issue) return { allowed: false, reason: '书源规则待检查。', groups: [] };
  if (!catalog) return { allowed: false, reason: '服务端未提供可更新栏目。', groups: [] };
  if (catalog.indexable !== true) {
    return {
      allowed: false,
      reason: catalog.reason?.trim() || '服务端未允许更新此源。',
      groups: [],
    };
  }
  const groups = sanitizeCatalogGroups(catalog.groups);
  if (!groups.length) {
    return {
      allowed: false,
      reason: catalog.reason?.trim() || '没有可安全更新的公开栏目组。',
      groups: [],
    };
  }
  return { allowed: true, reason: '', groups };
}

export function planCatalogBatch(
  groups: unknown,
  options: { key?: number | null; limit?: number } = {},
): CatalogGroup[] {
  const clean = sanitizeCatalogGroups(groups);
  if (options.key !== undefined && options.key !== null) {
    const selected = clean.find((group) => group.key === options.key);
    return selected ? [cloneGroup(selected)] : [];
  }
  const requested =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.floor(options.limit)
      : DEFAULT_CATALOG_BATCH;
  const limit = Math.min(MAX_CATALOG_BATCH, Math.max(1, requested));
  return clean.slice(0, limit).map(cloneGroup);
}

export function coveredChannelCount(groups: readonly CatalogGroup[]): number {
  const covered = new Set<number>();
  for (const group of groups) for (const channel of group.channels) covered.add(channel);
  return covered.size;
}

export interface CatalogFeedLike {
  catalogUpdated?: boolean;
  cached?: boolean;
  warning?: string | null;
}

export interface CatalogOutcome {
  status: 'written' | 'unwritten' | 'failed';
  message: string;
}

export function evaluateCatalogFeed(feed: CatalogFeedLike | null | undefined): CatalogOutcome {
  if (feed?.catalogUpdated === true) {
    return { status: 'written', message: feed.warning?.trim() || '' };
  }
  if (feed?.warning?.trim()) return { status: 'failed', message: feed.warning.trim() };
  if (feed?.cached) return { status: 'unwritten', message: '返回缓存内容，未写入本地书目。' };
  return { status: 'unwritten', message: '服务端未报告写入本地书目。' };
}

export type CatalogStopKind = 'auth' | 'forbidden' | 'rate_limit' | 'verification' | 'permission';

export interface CatalogStop {
  kind: CatalogStopKind;
  title: string;
  message: string;
}

export function classifyCatalogStop(error: unknown): CatalogStop | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as { name?: unknown; status?: unknown; code?: unknown; message?: unknown };
  if (record.name === 'AbortError') return null;
  const status = typeof record.status === 'number' ? record.status : null;
  const code = typeof record.code === 'string' ? record.code.toLowerCase() : '';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  const text = `${code} ${message.toLowerCase()}`;
  if (
    /(captcha|challenge|verification|interactive|verify|robot)/.test(code) ||
    /(交互验证|人机验证|安全验证|访问验证|完成验证|需要验证|验证后|验证码|滑块验证|captcha|challenge|cloudflare|verify you are human)/.test(
      text,
    )
  ) {
    return {
      kind: 'verification',
      title: '需要交互验证',
      message: message || '站点要求完成验证，更新已停止。',
    };
  }
  if (
    status === 429 ||
    /(rate.?limit|too.?many)/.test(code) ||
    /(\b429\b|请求频率|请求过于频繁|操作频繁|访问频繁|频率限制|限流|too many requests|rate limit)/.test(
      text,
    )
  ) {
    return {
      kind: 'rate_limit',
      title: '触发限流',
      message: message || '站点限制访问频率，请稍后再试。',
    };
  }
  if (
    status === 401 ||
    /(unauthor|auth_required|login_required|invalid_token|token_expired)/.test(code) ||
    /(\b401\b|未授权|登录已失效|请重新登录|unauthorized|authentication required)/.test(text)
  ) {
    return {
      kind: 'auth',
      title: '需要重新登录',
      message: message || '登录状态已失效，请重新登录。',
    };
  }
  if (
    status === 403 ||
    /(forbidden|access_denied|permission_denied)/.test(code) ||
    /(\b403\b|无权限|没有权限|访问受限|禁止访问|原站拒绝|网站拒绝|forbidden|access denied)/.test(
      text,
    )
  ) {
    return {
      kind: 'forbidden',
      title: '访问被拒绝',
      message: message || '当前无法访问该站点，更新已停止。',
    };
  }
  const sourceChanged =
    status === 404 ||
    status === 409 ||
    /(workspace_changed|permission_changed|source_changed|revision_changed|revision_conflict|source_disabled|source_updated|source_not_found)/.test(
      code,
    ) ||
    /(书源已更新|书源更新|书源已变更|规则不支持|权限已变更|权限变化|版本已变更|版本已变化|书源已停用|书源已移除|书源不存在|书源当前不可用于书目索引|旧响应未写入|来源当前不可写入本地书目索引|推荐内容未写入本地书目索引|本地书目索引未写入|书目索引已清理|忽略清理前发出的旧响应|书源地址不允许建立公开书目索引)/.test(
      text,
    );
  if (sourceChanged) {
    const updated = /(更新|版本|revision)/.test(text);
    const unavailable = /((?:书源|来源).*(?:不存在|停用|移除|不可用|不可写入)|旧响应)/.test(text);
    const indexRejected = /(本地书目索引未写入|书目索引已清理|忽略清理前发出的旧响应)/.test(text);
    return {
      kind: 'permission',
      title: updated
        ? '书源已更新'
        : unavailable
          ? '书源不可用'
          : indexRejected
            ? '无法写入书目'
            : '权限或书源已变化',
      message: message || '书源或权限已发生变化，请重新确认后再试。',
    };
  }
  return null;
}

export type CatalogRunStatus = 'idle' | 'running' | 'pausing' | 'paused' | 'stopped' | 'blocked' | 'done';

export interface CatalogBatchItem extends CatalogGroup {
  status: 'written' | 'unwritten' | 'failed';
  message: string;
}

export interface CatalogRunState {
  status: CatalogRunStatus;
  planned: CatalogGroup[];
  completed: CatalogBatchItem[];
  remaining: CatalogGroup[];
  current: CatalogGroup | null;
  notice: string;
  stop: CatalogStop | null;
  written: number;
  unwritten: number;
  failed: number;
}

export interface CatalogBatchOptions {
  request: (group: CatalogGroup, signal: AbortSignal) => Promise<CatalogFeedLike>;
  onChange?: (state: CatalogRunState) => void;
}

export interface CatalogBatchController {
  start(): Promise<CatalogRunState>;
  resume(): Promise<CatalogRunState>;
  pause(): void;
  stop(reason?: string): void;
  dispose(): void;
  getState(): CatalogRunState;
}

export function initialCatalogRunState(): CatalogRunState {
  return {
    status: 'idle',
    planned: [],
    completed: [],
    remaining: [],
    current: null,
    notice: '',
    stop: null,
    written: 0,
    unwritten: 0,
    failed: 0,
  };
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  if (typeof error === 'string' && error.trim()) return error.trim();
  return '请求失败。';
}

export function createCatalogBatch(
  planned: readonly CatalogGroup[],
  options: CatalogBatchOptions,
): CatalogBatchController {
  const tasks = sanitizeCatalogGroups(planned).slice(0, MAX_CATALOG_BATCH);
  let state: CatalogRunState = {
    ...initialCatalogRunState(),
    planned: tasks.map(cloneGroup),
    remaining: tasks.map(cloneGroup),
  };
  let disposed = false;
  let pauseRequested = false;
  let activeSegment = 0;
  let abortCurrent: AbortController | null = null;
  let activePromise: Promise<CatalogRunState> | null = null;
  let resolveActive: ((state: CatalogRunState) => void) | null = null;

  function snapshot(): CatalogRunState {
    return {
      ...state,
      planned: state.planned.map(cloneGroup),
      completed: state.completed.map((item) => ({ ...item, channels: [...item.channels] })),
      remaining: state.remaining.map(cloneGroup),
      current: state.current ? cloneGroup(state.current) : null,
      stop: state.stop ? { ...state.stop } : null,
    };
  }

  function emit() {
    if (!disposed) options.onChange?.(snapshot());
  }

  function recount() {
    state.written = state.completed.filter((item) => item.status === 'written').length;
    state.unwritten = state.completed.filter((item) => item.status === 'unwritten').length;
    state.failed = state.completed.filter((item) => item.status === 'failed').length;
  }

  function settle() {
    const resolve = resolveActive;
    resolveActive = null;
    activePromise = null;
    resolve?.(snapshot());
  }

  function appendResult(group: CatalogGroup, outcome: CatalogOutcome) {
    state.completed = [...state.completed, { ...cloneGroup(group), ...outcome }];
    state.remaining = state.remaining.slice(1);
    state.current = null;
    recount();
    emit();
  }

  async function loop(segment: number) {
    while (state.remaining.length) {
      if (disposed || segment !== activeSegment) return;
      if (pauseRequested) {
        pauseRequested = false;
        state.status = 'paused';
        state.current = null;
        state.notice = `已暂停，剩余 ${state.remaining.length} 组。`;
        emit();
        settle();
        return;
      }
      const group = state.remaining[0];
      state.current = group;
      emit();
      const controller = new AbortController();
      abortCurrent = controller;
      let feed: CatalogFeedLike | undefined;
      let failure: unknown;
      let threw = false;
      try {
        feed = await options.request(cloneGroup(group), controller.signal);
      } catch (error) {
        threw = true;
        failure = error;
      }
      if (abortCurrent === controller) abortCurrent = null;
      if (disposed || segment !== activeSegment) return;
      if (threw) {
        const stop = classifyCatalogStop(failure);
        if (stop) {
          appendResult(group, { status: 'failed', message: stop.message });
          state.status = 'blocked';
          state.stop = stop;
          state.notice = stop.message;
          emit();
          settle();
          return;
        }
        appendResult(group, { status: 'failed', message: errorText(failure) });
      } else {
        const feedStop =
          feed?.catalogUpdated === true ? null : classifyCatalogStop({ message: feed?.warning ?? '' });
        if (feedStop) {
          appendResult(group, { status: 'failed', message: feedStop.message });
          state.status = 'blocked';
          state.stop = feedStop;
          state.notice = feedStop.message;
          emit();
          settle();
          return;
        }
        appendResult(group, evaluateCatalogFeed(feed));
      }
      if (pauseRequested) {
        pauseRequested = false;
        if (state.remaining.length) {
          state.status = 'paused';
          state.current = null;
          state.notice = `已暂停，剩余 ${state.remaining.length} 组。`;
          emit();
          settle();
          return;
        }
      }
    }
    if (disposed || segment !== activeSegment) return;
    state.status = 'done';
    state.current = null;
    state.stop = null;
    state.notice = `本次完成：成功写入 ${state.written} 组，未写入 ${state.unwritten} 组，失败 ${state.failed} 组。`;
    emit();
    settle();
  }

  function launch(): Promise<CatalogRunState> {
    if (disposed || activePromise) return activePromise ?? Promise.resolve(snapshot());
    const segment = ++activeSegment;
    pauseRequested = false;
    state.status = 'running';
    state.current = null;
    state.stop = null;
    state.notice = '';
    emit();
    const promise = new Promise<CatalogRunState>((resolve) => {
      resolveActive = resolve;
    });
    activePromise = promise;
    void loop(segment);
    return promise;
  }

  return {
    start() {
      if (state.status !== 'idle') return activePromise ?? Promise.resolve(snapshot());
      if (!state.remaining.length) {
        state.status = 'done';
        state.notice = '没有可更新的栏目组。';
        emit();
        return Promise.resolve(snapshot());
      }
      return launch();
    },
    resume() {
      if (disposed || activePromise) return activePromise ?? Promise.resolve(snapshot());
      if (state.status !== 'paused' && state.status !== 'stopped') return Promise.resolve(snapshot());
      if (!state.remaining.length) {
        state.status = 'done';
        state.current = null;
        state.stop = null;
        state.notice = '没有剩余请求。';
        emit();
        return Promise.resolve(snapshot());
      }
      return launch();
    },
    pause() {
      if (disposed || state.status !== 'running') return;
      pauseRequested = true;
      state.status = 'pausing';
      state.notice = '等待当前栏目组完成后暂停。';
      emit();
    },
    stop(reason?: string) {
      if (disposed) return;
      if (!activePromise && state.status !== 'running' && state.status !== 'pausing') return;
      activeSegment++;
      pauseRequested = false;
      abortCurrent?.abort();
      abortCurrent = null;
      state.status = 'stopped';
      state.current = null;
      state.stop = null;
      state.notice = reason?.trim() || `已停止，剩余 ${state.remaining.length} 组可继续。`;
      emit();
      settle();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeSegment++;
      pauseRequested = false;
      abortCurrent?.abort();
      abortCurrent = null;
      state.current = null;
      const resolve = resolveActive;
      resolveActive = null;
      activePromise = null;
      resolve?.(snapshot());
    },
    getState: snapshot,
  };
}
