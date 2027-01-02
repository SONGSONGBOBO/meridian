import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  groupChannels,
  channelLookupValue,
  shouldGroupChannels,
  channelGroupLabels,
} from '../src/modules/books/channelGroups.ts';
import {
  CATALOG_BATCH_SIZES,
  CATALOG_SOURCE_PAGE_SIZE,
  DEFAULT_CATALOG_BATCH,
  MAX_CATALOG_BATCH,
  sanitizeCatalogGroups,
  currentCatalogEntries,
  catalogClearTargetAllowed,
  filterCatalogSites,
  catalogEligibility,
  catalogSourceStop,
  planCatalogBatch,
  coveredChannelCount,
  evaluateCatalogFeed,
  classifyCatalogStop,
  createCatalogBatch,
} from '../src/modules/books/catalogRefresh.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

const group = (key, channel = 100 + key, channels = [channel]) => ({ key, channel, channels });

test('catalog UI stays local-admin gated and uses the bounded explore contract', () => {
  const sourceManager = readFileSync(
    new URL('../src/modules/books/SourceManager.tsx', import.meta.url),
    'utf8',
  );
  const manager = readFileSync(
    new URL('../src/modules/books/CatalogManager.tsx', import.meta.url),
    'utf8',
  );
  const discover = readFileSync(
    new URL('../src/modules/books/Discover.tsx', import.meta.url),
    'utf8',
  );
  assert.match(sourceManager, /if \(manage && catalogOpen\)\s*\{\s*return <CatalogManager/);
  assert.match(manager, /enabled:\s*manage/);
  assert.match(manager, /if \(!manage\) return null/);
  assert.match(manager, /catalogApi\.status\(signal\)/);
  assert.match(
    manager,
    /sourceApi\.explore\(\s*selectedSite,\s*task\.channel,\s*1,\s*true,\s*signal\s*\)/,
  );
  assert.doesNotMatch(manager, /\bfetch\s*\(/);
  assert.match(manager, /queryKey:\s*\['book-feed'/);
  assert.match(manager, /queryKey:\s*\['book-search-return'\]/);
  assert.match(manager, /pendingStatusRefresh/);
  assert.match(manager, /live\.revision !== target\.revision/);
  assert.match(
    manager,
    /\['paused', 'stopped', 'blocked', 'done'\]\.includes\(next\.status\)/,
  );
  assert.match(manager, /filteredSites\.slice\(0,\s*sourceLimit\)/);
  assert.match(manager, /CATALOG_SOURCE_PAGE_SIZE/);
  assert.match(manager, /shownSites\.map/);
  assert.ok(
    manager.indexOf('className="catalog-panel"') <
      manager.indexOf('className="catalog-source-list"'),
  );
  assert.doesNotMatch(discover, /const enter\s*=\s*\([^)]*\)\s*=>\s*\{[^}]*setFilter\(''\)/);
  assert.doesNotMatch(discover, /const home\s*=\s*\(\)\s*=>\s*\{[^}]*setFilter\(''\)/);
  assert.match(
    discover,
    /data\.catalogUpdated === true[\s\S]{0,100}book-catalog-status/,
  );
  assert.match(discover, /book-search-return/);
});

test('channel grouping preserves source order and degrades for small or single-kind sites', () => {
  const channels = [
    { id: 1, title: '编辑推荐', kind: 'pick' },
    { id: 2, title: '玄幻', kind: 'category' },
    { id: 3, title: '周榜', kind: 'rank' },
    { id: 4, title: '最近更新', kind: 'update' },
    { id: 5, title: '新书入库', kind: 'new' },
    { id: 6, title: '都市', kind: 'category' },
    { id: 7, title: '原站入口', kind: 'pick', external: 'https://example.org/' },
    { id: 8, title: '手机榜', kind: 'rank' },
  ];
  const groups = groupChannels(channels);
  assert.deepEqual(
    groups.map((item) => item.key),
    ['pick', 'category', 'rank', 'update', 'new', 'external'],
  );
  assert.deepEqual(
    groups.find((item) => item.key === 'category').items.map((item) => item.id),
    [2, 6],
  );
  assert.deepEqual(
    groups.map((item) => item.label),
    groups.map((item) => channelGroupLabels[item.key]),
  );
  assert.equal(shouldGroupChannels(channels), true);
  assert.equal(shouldGroupChannels(channels.slice(0, 5)), false);
  const sameKind = Array.from({ length: 20 }, (_, id) => ({
    id,
    title: '分类 ' + id,
    kind: 'category',
  }));
  assert.equal(shouldGroupChannels(sameKind), false);
});

test('a category lookup cannot hide rankings or filter a shortened category list', () => {
  const items = Array.from({ length: 42 }, (_, id) => ({ id, title: '分类 ' + id, kind: 'category' }));
  const [categories, ranks] = groupChannels([...items, { id: 42, title: '每周排行', kind: 'rank' }]);
  const lookup = { group: 'category', value: '42' };
  assert.equal(channelLookupValue(categories, lookup), '42');
  assert.equal(channelLookupValue(ranks, lookup), '');
  assert.equal(channelLookupValue({ ...categories, items: items.slice(0, 5) }, lookup), '');
  assert.equal(channelLookupValue({ ...ranks, items }, lookup), '');
  assert.equal(channelLookupValue(undefined, lookup), '');
});

test('catalog groups come only from server policy, dedupe keys and requests, and respect bounds', () => {
  const raw = [
    { key: 10, channel: 101, channels: [101, 102, 102] },
    { key: 10, channel: 999, channels: [999] },
    { key: 11, channel: 101, channels: [103] },
    { key: 12, channel: 104, channels: [] },
    { key: 'bad', channel: 105, channels: [105] },
    { key: 13, channel: 106, channels: [107, 107] },
  ];
  const clean = sanitizeCatalogGroups(raw);
  assert.deepEqual(clean, [
    { key: 10, channel: 101, channels: [101, 102, 999, 103] },
    { key: 13, channel: 106, channels: [107] },
  ]);
  assert.equal(coveredChannelCount(clean), 5);
  assert.deepEqual(planCatalogBatch(raw, { key: 13 }), [
    { key: 13, channel: 106, channels: [107] },
  ]);
  assert.deepEqual(planCatalogBatch(raw, { key: 12 }), []);

  const many = Array.from({ length: 40 }, (_, index) => group(index + 1));
  assert.equal(planCatalogBatch(many).length, DEFAULT_CATALOG_BATCH);
  assert.equal(planCatalogBatch(many, { limit: 999 }).length, MAX_CATALOG_BATCH);
  assert.equal(planCatalogBatch(many, { limit: CATALOG_BATCH_SIZES[0] }).length, 4);
});

test('catalog statistics only include current enabled public revisions', () => {
  const sites = [
    { id: 'live', revision: 2, enabled: true, issue: null, capabilities: { private: false } },
    { id: 'off', revision: 2, enabled: false, issue: null, capabilities: { private: false } },
    { id: 'private', revision: 2, enabled: true, issue: null, capabilities: { private: true } },
    { id: 'issue', revision: 2, enabled: true, issue: '规则错误', capabilities: { private: false } },
    { id: 'old-only', revision: 2, enabled: true, issue: null, capabilities: { private: false } },
  ];
  const entries = [
    { sourceId: 'live', revision: 1, books: 90, channels: 8, updatedAt: 999 },
    { sourceId: 'live', revision: 2, books: 10, channels: 2, updatedAt: 100 },
    { sourceId: 'live', revision: 2, books: 12, channels: 3, updatedAt: 200 },
    { sourceId: 'off', revision: 2, books: 50, channels: 5, updatedAt: 500 },
    { sourceId: 'private', revision: 2, books: 40, channels: 4, updatedAt: 400 },
    { sourceId: 'issue', revision: 2, books: 30, channels: 3, updatedAt: 300 },
    { sourceId: 'old-only', revision: 1, books: 70, channels: 7, updatedAt: 700 },
    { sourceId: 'missing', revision: 2, books: 20, channels: 2, updatedAt: 200 },
  ];
  const map = currentCatalogEntries(sites, entries);
  assert.deepEqual(Array.from(map.keys()), ['live']);
  assert.deepEqual(map.get('live'), {
    sourceId: 'live',
    revision: 2,
    books: 12,
    channels: 3,
    updatedAt: 200,
  });
  assert.equal(
    catalogClearTargetAllowed({ sourceId: 'live', revision: 2 }, sites[0]),
    true,
  );
  assert.equal(
    catalogClearTargetAllowed({ sourceId: 'live', revision: 1 }, sites[0]),
    false,
  );
  assert.equal(
    catalogClearTargetAllowed({ sourceId: 'off', revision: 2 }, sites[1]),
    false,
  );
});

test('source filtering handles 2000 configured sources with a bounded first page', () => {
  const sites = Array.from({ length: 2000 }, (_, index) => ({
    id: String(index),
    name: `书源 ${index}`,
    group: index % 2 ? '文学' : '历史',
  }));
  assert.equal(filterCatalogSites(sites, '').length, 2000);
  assert.equal(filterCatalogSites(sites, '文学').length, 1000);
  assert.deepEqual(
    filterCatalogSites(sites, '书源 1999').map((site) => site.id),
    ['1999'],
  );
  assert.equal(CATALOG_SOURCE_PAGE_SIZE, 20);
  assert.equal(filterCatalogSites(sites, '').slice(0, CATALOG_SOURCE_PAGE_SIZE).length, 20);
});

test('permissions require an enabled public ruled source and explicit server indexable groups', () => {
  const site = { enabled: true, issue: null, capabilities: { private: false } };
  const catalog = { indexable: true, reason: null, groups: [group(1), group(2)] };
  assert.equal(catalogEligibility(site, catalog).allowed, true);
  assert.match(catalogEligibility({ ...site, enabled: false }, catalog).reason, /停用/);
  assert.match(
    catalogEligibility({ ...site, capabilities: { private: true } }, catalog).reason,
    /私密/,
  );
  assert.match(catalogEligibility({ ...site, issue: '规则错误' }, catalog).reason, /检查/);
  assert.match(catalogEligibility(site, null).reason, /未提供/);
  assert.match(
    catalogEligibility(site, { indexable: false, reason: '番茄不支持后台批量', groups: [] }).reason,
    /番茄/,
  );
  assert.match(
    catalogEligibility(site, { indexable: true, reason: null, groups: [] }).reason,
    /公开栏目组/,
  );
  assert.equal(
    catalogEligibility(site, { indexable: true, groups: [{ key: 1, channel: 2, channels: [] }] })
      .allowed,
    false,
  );
});

test('source lifecycle changes stop for removal, disabling, version and rule changes', () => {
  const source = { id: 'a', revision: 1, enabled: true, issue: null };
  assert.equal(catalogSourceStop(null, source), null);
  assert.equal(catalogSourceStop(source, { ...source }), null);
  assert.equal(catalogSourceStop(source, { ...source, enabled: false }).kind, 'disabled');
  assert.equal(catalogSourceStop(source, { ...source, revision: 2 }).kind, 'changed');
  assert.equal(catalogSourceStop(source, { ...source, issue: '规则错误' }).kind, 'changed');
  assert.equal(catalogSourceStop(source, null).kind, 'removed');
});

test('feed outcomes never report cache or warnings as written', () => {
  assert.deepEqual(evaluateCatalogFeed({ catalogUpdated: true }), {
    status: 'written',
    message: '',
  });
  assert.equal(evaluateCatalogFeed({ catalogUpdated: true, warning: '部分字段缺失' }).status, 'written');
  assert.deepEqual(evaluateCatalogFeed({ cached: true }), {
    status: 'unwritten',
    message: '返回缓存内容，未写入本地书目。',
  });
  assert.deepEqual(evaluateCatalogFeed({ warning: '索引写入失败' }), {
    status: 'failed',
    message: '索引写入失败',
  });
  assert.equal(evaluateCatalogFeed({}).status, 'unwritten');
});

test('blocking failures stop for auth, permission, rate limit and verification only', () => {
  const error = (status, code, message) => Object.assign(new Error(message || 'failed'), { status, code });
  assert.equal(classifyCatalogStop(error(401, 'unauthorized')).kind, 'auth');
  assert.equal(classifyCatalogStop(error(403, 'forbidden')).kind, 'forbidden');
  assert.equal(classifyCatalogStop(error(429, 'rate_limited')).kind, 'rate_limit');
  assert.equal(
    classifyCatalogStop(error(403, 'challenge_required', '请完成人机验证')).kind,
    'verification',
  );
  assert.equal(
    classifyCatalogStop(Object.assign(new Error('权限已变更'), { code: 'workspace_changed' })).kind,
    'permission',
  );
  for (const status of [400, 422]) {
    assert.equal(
      classifyCatalogStop(error(status, 'http_error', '网站限制请求频率，请稍后重试')).kind,
      'rate_limit',
    );
  }
  assert.equal(
    classifyCatalogStop(error(409, 'conflict', '书源已更新，请刷新后重试')).kind,
    'permission',
  );
  assert.equal(
    classifyCatalogStop(error(409, 'conflict', '书源已更新，请刷新后重试')).title,
    '书源已更新',
  );
  assert.equal(
    classifyCatalogStop(error(404, 'not_found', '书源不存在或已停用')).kind,
    'permission',
  );
  assert.equal(
    classifyCatalogStop(error(404, 'not_found', '书源不存在或已停用')).title,
    '书源不可用',
  );
  assert.equal(
    classifyCatalogStop(error(409, 'conflict', '来源当前不可写入本地书目索引，推荐内容仍可使用'))
      .kind,
    'permission',
  );
  assert.equal(
    classifyCatalogStop(error(422, 'bad_request', '栏目列表解析失败，请检查规则')),
    null,
  );
  assert.equal(
    classifyCatalogStop(error(400, 'http_error', '本地书目索引写入失败，推荐内容仍可使用')),
    null,
  );
  assert.equal(
    classifyCatalogStop(error(400, 'http_error', '页面加载失败，请刷新后重试')),
    null,
  );
  assert.equal(classifyCatalogStop(error(500, 'http_error', '内部错误')), null);
  assert.equal(
    classifyCatalogStop(Object.assign(new Error('网络断开'), { code: 'network_error' })),
    null,
  );
  const aborted = new Error('aborted');
  aborted.name = 'AbortError';
  assert.equal(classifyCatalogStop(aborted), null);
});

test('multi-group queue is serial, pauses after the current group, and resumes remaining groups', async () => {
  const tasks = planCatalogBatch([group(1), group(2), group(3)], { limit: 8 });
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const controller = createCatalogBatch(tasks, {
    request(item, signal) {
      const pending = deferred();
      requests.push({ key: item.key, signal, pending });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return pending.promise.finally(() => {
        inFlight--;
      });
    },
  });

  const started = controller.start();
  assert.deepEqual(requests.map((item) => item.key), [1]);
  assert.equal(maxInFlight, 1);
  controller.pause();
  assert.equal(controller.getState().status, 'pausing');
  requests[0].pending.resolve({ catalogUpdated: true });
  const paused = await started;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.completed.length, 1);
  assert.deepEqual(paused.remaining.map((item) => item.key), [2, 3]);
  assert.deepEqual(requests.map((item) => item.key), [1]);

  const resumed = controller.resume();
  assert.deepEqual(requests.map((item) => item.key), [1, 2]);
  requests[1].pending.resolve({ cached: true });
  await flush();
  assert.deepEqual(requests.map((item) => item.key), [1, 2, 3]);
  requests[2].pending.resolve({ warning: '索引写入失败' });
  const done = await resumed;
  assert.equal(done.status, 'done');
  assert.equal(done.written, 1);
  assert.equal(done.unwritten, 1);
  assert.equal(done.failed, 1);
  assert.deepEqual(
    done.completed.map((item) => item.status),
    ['written', 'unwritten', 'failed'],
  );
  assert.equal(maxInFlight, 1);
  assert.deepEqual(requests.map((item) => item.key), [1, 2, 3]);
});

test('queue deduplicates repeated keys and representative channels into one request', async () => {
  const requested = [];
  const controller = createCatalogBatch(
    [
      group(1, 101, [101, 102]),
      group(1, 999, [999]),
      group(2, 101, [103]),
      group(3, 104, [104, 105]),
    ],
    {
      async request(item) {
        requested.push({ key: item.key, channel: item.channel, channels: item.channels });
        return { catalogUpdated: true };
      },
    },
  );
  const done = await controller.start();
  assert.equal(done.status, 'done');
  assert.deepEqual(requested, [
    { key: 1, channel: 101, channels: [101, 102, 999, 103] },
    { key: 3, channel: 104, channels: [104, 105] },
  ]);
  assert.equal(done.written, 2);
});

test('stop aborts the active request, keeps it pending, and ignores its stale completion', async () => {
  const tasks = planCatalogBatch([group(1), group(2), group(3)], { limit: 8 });
  const requests = [];
  const snapshots = [];
  const controller = createCatalogBatch(tasks, {
    request(item, signal) {
      const pending = deferred();
      requests.push({ key: item.key, signal, pending });
      return pending.promise;
    },
    onChange(state) {
      snapshots.push(state);
    },
  });
  const started = controller.start();
  requests[0].pending.resolve({ catalogUpdated: true });
  await flush();
  assert.deepEqual(requests.map((item) => item.key), [1, 2]);

  controller.stop('手动停止');
  const stopped = await started;
  assert.equal(stopped.status, 'stopped');
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(stopped.completed.length, 1);
  assert.deepEqual(stopped.remaining.map((item) => item.key), [2, 3]);
  const emissions = snapshots.length;
  requests[1].pending.reject(new DOMException('aborted', 'AbortError'));
  await flush();
  assert.equal(snapshots.length, emissions);
  assert.equal(controller.getState().completed.length, 1);

  const resumed = controller.resume();
  assert.deepEqual(requests.map((item) => item.key), [1, 2, 2]);
  assert.equal(requests[2].signal.aborted, false);
  requests[2].pending.resolve({ catalogUpdated: true });
  await flush();
  assert.deepEqual(requests.map((item) => item.key), [1, 2, 2, 3]);
  requests[3].pending.resolve({ catalogUpdated: true });
  const done = await resumed;
  assert.equal(done.status, 'done');
  assert.equal(done.completed.length, 3);
  assert.equal(done.written, 3);
});

test('non-blocking exceptions are reported and do not trigger automatic retries', async () => {
  const tasks = [group(1), group(2), group(3)];
  const requested = [];
  const controller = createCatalogBatch(tasks, {
    async request(item) {
      requested.push(item.key);
      if (item.key === 1) return { catalogUpdated: true };
      if (item.key === 2)
        throw Object.assign(new Error('栏目列表解析失败'), {
          status: 422,
          code: 'bad_request',
        });
      return { cached: true };
    },
  });
  const done = await controller.start();
  assert.equal(done.status, 'done');
  assert.deepEqual(requested, [1, 2, 3]);
  assert.deepEqual(
    done.completed.map((item) => item.status),
    ['written', 'failed', 'unwritten'],
  );
  assert.match(done.completed[1].message, /解析失败/);
});

test('401, 403, 429, verification and permission changes stop before remaining requests', async () => {
  const cases = [
    [Object.assign(new Error('unauthorized'), { status: 401 }), 'auth'],
    [Object.assign(new Error('forbidden'), { status: 403 }), 'forbidden'],
    [Object.assign(new Error('too many requests'), { status: 429 }), 'rate_limit'],
    [Object.assign(new Error('网站限制请求频率，请稍后重试'), { status: 400 }), 'rate_limit'],
    [Object.assign(new Error('书源已更新，请刷新后重试'), { status: 409 }), 'permission'],
    [Object.assign(new Error('书源不存在或已停用'), { status: 404 }), 'permission'],
    [Object.assign(new Error('请完成交互验证'), { code: 'challenge_required' }), 'verification'],
    [Object.assign(new Error('权限已变更'), { code: 'workspace_changed' }), 'permission'],
  ];
  for (const [failure, kind] of cases) {
    const requested = [];
    let emissions = 0;
    const controller = createCatalogBatch([group(1), group(2)], {
      async request(item) {
        requested.push(item.key);
        throw failure;
      },
      onChange() {
        emissions++;
      },
    });
    const result = await controller.start();
    assert.equal(result.status, 'blocked');
    assert.equal(result.stop?.kind, kind);
    assert.deepEqual(requested, [1]);
    assert.equal(result.completed.length, 1);
    assert.equal(result.completed[0].status, 'failed');
    assert.equal(result.failed, 1);
    assert.deepEqual(result.remaining.map((item) => item.key), [2]);
    assert.equal(result.current, null);
    const afterBlock = emissions;
    await flush();
    assert.equal(emissions, afterBlock);
  }
});

test('stale cached or returned warnings stop for verification, limits and permission changes', async () => {
  const cases = [
    [{ cached: true, warning: '站点要求交互验证，请稍后重试' }, 'verification'],
    [{ cached: true, warning: '网站限制请求频率，请稍后重试' }, 'rate_limit'],
    [
      { cached: true, warning: '原站拒绝了书源服务的请求（HTTP 403），已停止读取' },
      'forbidden',
    ],
    [{ cached: true, warning: '书源已更新，请刷新后重试' }, 'permission'],
    [{ cached: true, warning: '书源已停用或不存在，推荐内容未写入本地书目索引' }, 'permission'],
  ];
  for (const [feed, kind] of cases) {
    const requested = [];
    const controller = createCatalogBatch([group(1), group(2)], {
      async request(item) {
        requested.push(item.key);
        return { catalogUpdated: false, ...feed };
      },
    });
    const result = await controller.start();
    assert.equal(result.status, 'blocked');
    assert.equal(result.stop?.kind, kind);
    assert.deepEqual(requested, [1]);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.remaining.map((item) => item.key), [2]);
  }
});

test('general parse failures remain non-blocking and the next group still runs', async () => {
  const requested = [];
  const controller = createCatalogBatch([group(1), group(2)], {
    async request(item) {
      requested.push(item.key);
      if (item.key === 1)
        return { cached: true, warning: '栏目列表解析失败，请检查书源规则' };
      return { catalogUpdated: true };
    },
  });
  const result = await controller.start();
  assert.equal(result.status, 'done');
  assert.deepEqual(requested, [1, 2]);
  assert.deepEqual(
    result.completed.map((item) => item.status),
    ['failed', 'written'],
  );
});

test('pausing the final remaining group finishes instead of leaving an empty paused state', async () => {
  const pending = deferred();
  const controller = createCatalogBatch([group(1)], {
    request: () => pending.promise,
  });
  const run = controller.start();
  controller.pause();
  pending.resolve({ catalogUpdated: true });
  const result = await run;
  assert.equal(result.status, 'done');
  assert.equal(result.remaining.length, 0);
  assert.equal(result.written, 1);
});

test('disposed runs never emit stale updates or alter a replacement run', async () => {
  const oldRequest = deferred();
  const oldSnapshots = [];
  const oldRun = createCatalogBatch([group(1)], {
    request: () => oldRequest.promise,
    onChange: (state) => oldSnapshots.push(state),
  });
  const oldPromise = oldRun.start();
  oldRun.dispose();
  const afterDispose = oldSnapshots.length;
  oldRequest.resolve({ catalogUpdated: true });
  await oldPromise;
  await flush();
  assert.equal(oldSnapshots.length, afterDispose);
  assert.equal(oldRun.getState().completed.length, 0);

  let replacementRequests = 0;
  const replacement = createCatalogBatch([group(2)], {
    async request() {
      replacementRequests++;
      return { catalogUpdated: true };
    },
    onChange() {
      // A stale old run must not touch this replacement's state.
      assert.equal(replacementRequests <= 1, true);
    },
  });
  const done = await replacement.start();
  assert.equal(done.written, 1);
});
