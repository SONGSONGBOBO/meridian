import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  appendUniqueLiveResult,
  buildCatalogQuery,
  catalogMetaMap,
  catalogPageState,
  catalogSourceAllowed,
  catalogWorks,
  filterCatalogAgainstLive,
  filterCatalogItems,
  filterLocalBooks,
  filterSeedResultsAgainstLive,
  filterValidResults,
  hitKey,
  knownWorkKey,
  localBookSiteId,
  matchesHitMode,
  matchesLocalBook,
  mergeCatalogIntoOnline,
  mergeCatalogEntries,
  mergeLocalCopies,
  normalizeCatalogQuery,
  planOnlineSearch,
  runSiteBatch,
  savedLinkResults,
  sanitizeDirectQuery,
} from '../src/modules/books/catalogSearch.ts';
import { combine } from '../src/modules/books/sourcePolicy.ts';

const capabilities = {
  reader: true,
  download: true,
  catalog: true,
  aggregate: true,
  private: false,
  paged: false,
  channels: 1,
  home: undefined,
};

const site = (id, patch = {}) => {
  const home = patch.home || `https://${id}.example.org/`;
  const caps = { ...capabilities, home, ...(patch.capabilities || {}) };
  const { home: _ignored, ...rest } = patch;
  return {
    id,
    name: id,
    address: `https://${id}.example.org`,
    group: '文学，中文',
    kind: 0,
    enabled: true,
    revision: 1,
    searchable: true,
    priority: 0,
    errors: 0,
    ...rest,
    capabilities: caps,
  };
};

const hitFor = (source, suffix = '1', patch = {}) => ({
  title: '远航',
  author: '张三',
  intro: '',
  latest: '',
  url: `${source.address}/book/${suffix}`,
  ...patch,
});

const item = (source, hit = hitFor(source), patch = {}) => ({
  sourceId: source.id,
  revision: source.revision,
  hit,
  seenAt: 100,
  channelId: 1,
  channelTitle: '推荐',
  ...patch,
});

const shelfBook = (id, patch = {}) => ({
  id,
  title: '远航',
  author: '张三',
  originalName: 'voyage.txt',
  format: 'txt',
  ...patch,
});

const deviceCopy = (id, patch = {}) => ({
  ...shelfBook(id),
  privateCopy: false,
  ...patch,
});

test('catalog query validation trims, defaults and enforces the HTTP contract', () => {
  assert.deepEqual(normalizeCatalogQuery({ q: '  三体  ' }), {
    q: '三体',
    sourceId: null,
    group: null,
    mode: 'all',
    offset: 0,
    limit: 30,
  });
  assert.deepEqual(
    normalizeCatalogQuery({
      q: ' 三体 ',
      sourceId: ' src-1 ',
      group: ' 文学 ',
      mode: 'author',
      offset: 30,
      limit: 60,
    }),
    {
      q: '三体',
      sourceId: 'src-1',
      group: '文学',
      mode: 'author',
      offset: 30,
      limit: 60,
    },
  );
  assert.equal(normalizeCatalogQuery({ q: '长'.repeat(128) }).q.length, 128);
  for (const bad of [
    { q: '' },
    { q: '   ' },
    { q: '长'.repeat(129) },
    { q: '书\u0000名' },
    { q: '书', mode: 'bad' },
    { q: '书', sourceId: '   ' },
    { q: '书', group: '   ' },
    { q: '书', offset: -1 },
    { q: '书', offset: 1.5 },
    { q: '书', limit: 0 },
    { q: '书', limit: 61 },
    { q: '书', limit: 1.5 },
    { q: 123 },
  ])
    assert.equal(normalizeCatalogQuery(bad), null, JSON.stringify(bad));

  const a = site('a');
  const exclusive = site('exclusive', { capabilities: { aggregate: false } });
  const hidden = site('hidden', { capabilities: { private: true } });
  const off = site('off', { enabled: false });
  assert.deepEqual(buildCatalogQuery(' 三体 ', { selected: a, group: '忽略' }), {
    q: '三体',
    sourceId: 'a',
    group: null,
    mode: 'all',
    offset: 0,
    limit: 30,
  });
  assert.equal(buildCatalogQuery('三体', { group: '中文' }).group, '中文');
  assert.equal(buildCatalogQuery('https://a.example.org/book/1'), null);
  assert.equal(buildCatalogQuery('三体', { selected: hidden }), null);
  assert.equal(buildCatalogQuery('三体', { selected: off }), null);
  assert.equal(buildCatalogQuery('三体', { selected: exclusive }).sourceId, 'exclusive');
  assert.equal(buildCatalogQuery('三体', { mode: 'author' }).mode, 'author');
});

test('catalog filtering rejects stale, local-only and invalid entries and respects scope', () => {
  const a = site('a', { revision: 2 });
  const b = site('b');
  const off = site('off', { enabled: false });
  const hidden = site('hidden', { capabilities: { private: true } });
  const exclusive = site('exclusive', { capabilities: { aggregate: false } });
  const listOnly = site('listOnly', {
    searchable: false,
    capabilities: { aggregate: false, channels: 2 },
  });
  const history = site('history', { group: '历史' });
  const sites = [a, b, off, hidden, exclusive, listOnly, history];
  const good = hitFor(a, '1', { title: '《三体》', author: '刘慈欣' });
  const duplicate = hitFor(a, '1', { title: '三体', latest: '另一栏目' });
  const items = [
    item(a, good, { revision: 2 }),
    item(a, duplicate, { revision: 2, channelId: 2, channelTitle: '排行' }),
    item(a, hitFor(a, 'old'), { revision: 1 }),
    item(off, hitFor(off)),
    item(hidden, hitFor(hidden)),
    item(exclusive, hitFor(exclusive)),
    item(listOnly, hitFor(listOnly, '1', { title: '三体', author: '刘慈欣' })),
    item(history, hitFor(history, '1', { title: '明朝那些事', author: '当年明月' })),
    item(b, hitFor(b, 'bad', { url: 'https://elsewhere.example.org/book/1' })),
    item(b, hitFor(b, 'script', { url: 'javascript:alert(1)' })),
    item(b, hitFor(b, 'title', { title: '三体：死神永生', author: '刘慈欣' })),
  ];
  const accepted = filterCatalogItems(items, sites, { term: '三体' });
  assert.deepEqual(
    accepted.map((entry) => [entry.sourceId, entry.hit.url]),
    [
      ['a', good.url],
      ['listOnly', hitFor(listOnly, '1', { title: '三体', author: '刘慈欣' }).url],
      ['b', hitFor(b, 'title', { title: '三体：死神永生', author: '刘慈欣' }).url],
    ],
  );
  const exact = filterCatalogItems(items, sites, { term: ' 三体 ', mode: 'title' });
  assert.deepEqual(exact.map((entry) => entry.hit.title), ['《三体》', '三体']);
  const author = filterCatalogItems(items, sites, { term: '慈欣', mode: 'author' });
  assert.equal(author.length, 3);
  const grouped = filterCatalogItems(items, sites, { term: '明朝', group: '历史' });
  assert.deepEqual(grouped.map((entry) => entry.sourceId), ['history']);
  assert.deepEqual(filterCatalogItems(items, sites, { term: '明朝', group: '文学' }), []);
  const groupedIndex = filterCatalogItems(items, sites, { term: '三体', group: '中文' });
  assert.ok(groupedIndex.some((entry) => entry.sourceId === 'listOnly'));
  const selectedExclusive = filterCatalogItems(items, sites, {
    term: '远航',
    selectedId: 'exclusive',
  });
  assert.deepEqual(selectedExclusive.map((entry) => entry.sourceId), ['exclusive']);
  assert.deepEqual(
    filterCatalogItems(items, sites, { term: '远航', selectedId: 'hidden' }),
    [],
  );
  assert.equal(filterCatalogItems(items, sites, { term: '三体', max: 1 }).length, 1);
  assert.equal(matchesHitMode({ title: '三体', author: '刘慈欣' }, '三体', 'title'), true);
  assert.equal(matchesHitMode({ title: '三体：死神永生', author: '刘慈欣' }, '三体', 'title'), false);
  assert.equal(matchesHitMode({ title: '另一部', author: '刘慈欣' }, '慈欣', 'author'), true);
  assert.equal(catalogSourceAllowed(exclusive, { term: '关键词' }), true);
  assert.equal(catalogSourceAllowed(listOnly, { term: '关键词', group: '中文' }), true);
  assert.equal(catalogSourceAllowed(listOnly, { term: '关键词', group: '历史' }), false);
  assert.equal(catalogSourceAllowed(exclusive, { term: '关键词', selectedId: 'exclusive' }), true);
  assert.equal(catalogSourceAllowed(hidden, { term: '关键词', selectedId: 'hidden' }), false);
});

test('catalog pagination advances the raw cursor, dedupes and keeps previous local pages', () => {
  const a = site('a', { revision: 2 });
  const b = site('b');
  const stale = hitFor(a, 'stale');
  const first = hitFor(a, '1');
  const second = hitFor(b, '2');
  const firstPage = {
    items: [
      item(a, first, { revision: 2 }),
      item(a, stale, { revision: 1 }),
      item(b, second),
    ],
    hasMore: true,
  };
  const state = catalogPageState([], firstPage, [a, b], {
    term: '远航',
    offset: 0,
    mode: 'all',
  });
  assert.equal(state.items.length, 2);
  assert.equal(state.nextOffset, 3);
  assert.equal(state.hasMore, true);
  const pageTwo = {
    items: [item(a, first, { revision: 2 }), item(b, hitFor(b, '3'))],
    hasMore: false,
  };
  const next = catalogPageState(state.items, pageTwo, [a, b], {
    term: '远航',
    offset: state.nextOffset,
    mode: 'all',
  });
  assert.equal(next.items.length, 3);
  assert.equal(next.nextOffset, 5);
  assert.equal(next.hasMore, false);
  assert.equal(mergeCatalogEntries(state.items, pageTwo.items).length, 3);
  const capped = catalogPageState([], firstPage, [a, b], {
    term: '远航',
    offset: 0,
    max: 1,
  });
  assert.equal(capped.items.length, 1);
  assert.equal(capped.hasMore, false);
});

test('live results win same-source same-URL duplicates while cross-source merge rules stay intact', () => {
  const a = site('a', { priority: 10 });
  const b = site('b', { priority: 20 });
  const shared = hitFor(a, 'same');
  const catalog = [item(a, shared), item(b, hitFor(b, 'other'))];
  const live = [
    {
      site: a,
      hits: [hitFor(a, 'same', { latest: '实时最新', url: shared.url })],
    },
  ];
  const deduped = filterCatalogAgainstLive(catalog, live);
  assert.deepEqual(deduped.map((entry) => entry.sourceId), ['b']);
  const sameUrlOtherSource = item(b, hitFor(b, 'other', { url: shared.url }));
  assert.equal(filterCatalogAgainstLive([sameUrlOtherSource], live).length, 1);

  const seed = [
    { site: a, hits: [hitFor(a, 'same'), hitFor(a, 'keep')], local: true },
  ];
  const seeds = filterSeedResultsAgainstLive(seed, live);
  assert.deepEqual(seeds[0].hits.map((entry) => entry.url), [hitFor(a, 'keep').url]);
  assert.deepEqual(
    filterSeedResultsAgainstLive(
      [{ site: a, hits: [hitFor(a, 'same')], local: true }],
      live,
    ),
    [],
  );

  const works = catalogWorks(
    [
      item(a, hitFor(a, '1', { title: '《远航》', author: '作者：张三' })),
      item(b, hitFor(b, '2', { title: '远航', author: '张三' })),
    ],
    [a, b],
    '远航',
    'all',
    false,
  );
  assert.equal(works.length, 1);
  assert.equal(works[0].copies.length, 2);
  assert.equal(works[0].copies[0].site.id, 'b');
  const split = catalogWorks(
    [
      item(a, hitFor(a, '1', { title: '远航', author: '张三' })),
      item(b, hitFor(b, '2', { title: '远航', author: '张三' })),
    ],
    [a, b],
    '远航',
    'all',
    true,
  );
  assert.equal(split.length, 2);
  const conflicting = catalogWorks(
    [
      item(a, hitFor(a, '1', { title: '远航', author: '张三' })),
      item(b, hitFor(b, '2', { title: '远航', author: '李四' })),
    ],
    [a, b],
    '远航',
    'all',
    false,
  );
  assert.equal(conflicting.length, 2);
  const meta = catalogMetaMap([item(a, hitFor(a, 'm'), { channelTitle: '新书' })]);
  assert.equal(meta.get(hitKey('a', hitFor(a, 'm').url)).channelTitle, '新书');
});

test('merged online view includes indexed copies by non-empty title and author', () => {
  const a = site('a');
  const b = site('b');
  const c = site('c');
  const title = '青山入梦';
  const author = '沈云舟';
  const onlineB = hitFor(b, 'b', { title, author });
  const onlineC = hitFor(c, 'c', { title, author });
  const onlineWorks = combine(
    [
      { site: b, hits: [onlineB] },
      { site: c, hits: [onlineC] },
    ],
    title,
    'all',
    false,
  );
  assert.equal(onlineWorks.length, 1);
  const catalog = [item(a, hitFor(a, 'a', { title, author }), { channelTitle: '推荐' })];
  const merged = mergeCatalogIntoOnline(onlineWorks, catalog, [a, b, c], false);
  assert.equal(merged.indexed.length, 0);
  assert.equal(merged.works.length, 1);
  assert.equal(merged.works[0].copies.length, 3);
  assert.equal(onlineWorks[0].copies.length, 2);
  const indexedCopy = merged.works[0].copies.find((copy) => copy.site.id === 'a');
  assert.equal(indexedCopy.indexed, true);
  assert.equal(indexedCopy.site, a, 'index labels belong in the view and must not rename the source');
  assert.equal(indexedCopy.hit.url, catalog[0].hit.url);

  for (const mismatch of [
    item(a, hitFor(a, 'missing', { title, author: '' })),
    item(a, hitFor(a, 'unknown', { title, author: '佚名' })),
    item(a, hitFor(a, 'other', { title, author: '别人' })),
  ]) {
    const result = mergeCatalogIntoOnline(onlineWorks, [mismatch], [a, b, c], false);
    assert.equal(result.works[0].copies.length, 2);
    assert.deepEqual(result.indexed.map((entry) => entry.hit.url), [mismatch.hit.url]);
  }

  const split = mergeCatalogIntoOnline(onlineWorks, catalog, [a, b, c], true);
  assert.equal(split.works[0].copies.length, 2);
  assert.deepEqual(split.indexed.map((entry) => entry.hit.url), [catalog[0].hit.url]);

  const onlyA = combine(
    [{ site: a, hits: [hitFor(a, 'live', { title, author })] }],
    title,
    'all',
    false,
  );
  const secondA = item(a, hitFor(a, 'second', { title, author }));
  const sameSite = mergeCatalogIntoOnline(onlyA, [secondA], [a, b, c], false);
  assert.equal(sameSite.works[0].copies.length, 1);
  assert.deepEqual(sameSite.indexed.map((entry) => entry.hit.url), [secondA.hit.url]);
  assert.equal(
    knownWorkKey({ title: '《青山入梦》', author: '作者：沈云舟' }),
    knownWorkKey({ title, author }),
  );
  assert.equal(knownWorkKey({ title, author: '' }), null);
  assert.equal(knownWorkKey({ title: '', author }), null);
});

test('stale or disabled source results and restored seeds are rejected', () => {
  const a = site('a', { revision: 2 });
  const off = site('off', { enabled: false });
  const hidden = site('hidden', { capabilities: { private: true } });
  const current = { site: a, hits: [hitFor(a)] };
  const stale = { site: { ...a, revision: 1 }, hits: [hitFor(a, 'old')] };
  const offResult = { site: off, hits: [hitFor(off)] };
  const privateResult = { site: hidden, hits: [hitFor(hidden)] };
  const kept = filterValidResults([current, stale, offResult, privateResult], [a, off, hidden]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].site.revision, 2);
  assert.equal(
    filterValidResults([privateResult], [hidden], 'hidden').length,
    1,
  );
  assert.deepEqual(
    appendUniqueLiveResult(
      [{ site: a, hits: [hitFor(a, 'brought')], brought: true }],
      { site: a, hits: [hitFor(a, 'fresh')] },
    )[0].hits.map((entry) => entry.title),
    ['远航', '远航'],
  );
  assert.equal(
    appendUniqueLiveResult(
      [{ site: a, hits: [hitFor(a, '1', { latest: '旧' })], brought: true }],
      { site: a, hits: [hitFor(a, '1', { latest: '新' })] },
    )[0].hits[0].latest,
    '新',
  );
});

test('local shelf and device copies respect source, group, mode and private confirmation', () => {
  const a = site('a', { group: '文学，中文' });
  const history = site('history', { group: '历史' });
  const hidden = site('hidden', { capabilities: { private: true } });
  const sites = [a, history, hidden];
  const shelfBookA = shelfBook('shelf-a', {
    title: '《远航》',
    author: '作者：张三',
    online: { sourceId: 'a' },
  });
  const imported = shelfBook('imported', { title: '远航', author: '张三' });
  const shelfBookHistory = shelfBook('shelf-h', {
    title: '远航史话',
    author: '李四',
    online: { sourceId: 'history' },
  });
  const shelfPrivate = shelfBook('shelf-p', {
    title: '远航私密',
    author: '张三',
    online: { sourceId: 'hidden' },
  });
  const books = [shelfBookA, imported, shelfBookHistory, shelfPrivate];
  assert.equal(matchesLocalBook(shelfBookA, '远', 'title'), false);
  assert.equal(matchesLocalBook(shelfBookA, '《远航》', 'title'), true);
  assert.equal(matchesLocalBook(shelfBookA, '张三', 'author'), true);
  assert.equal(matchesLocalBook(imported, 'voyage.txt', 'all'), true);
  assert.deepEqual(
    filterLocalBooks(books, sites, { term: '远航' }).map((book) => book.id),
    ['shelf-a', 'imported', 'shelf-h'],
  );
  assert.deepEqual(
    filterLocalBooks(books, sites, { term: '远航', selectedId: 'a' }).map((book) => book.id),
    ['shelf-a'],
  );
  assert.deepEqual(
    filterLocalBooks(books, sites, { term: '远航', group: '历史' }).map((book) => book.id),
    ['shelf-h'],
  );
  assert.deepEqual(
    filterLocalBooks(books, sites, { term: '远航', selectedId: 'hidden' }).map((book) => book.id),
    ['shelf-p'],
  );
  assert.deepEqual(
    filterLocalBooks(books, sites, { term: '张三', selectedId: 'a', mode: 'author' }).map(
      (book) => book.id,
    ),
    ['shelf-a'],
  );

  const publicDevice = deviceCopy('device-public', {
    title: '远航',
    author: '张三',
    edition: { siteId: 'a' },
  });
  const privateDevice = deviceCopy('device-private', {
    title: '远航私密副本',
    author: '张三',
    privateCopy: true,
    edition: { siteId: 'hidden' },
  });
  const devices = [publicDevice, privateDevice];
  assert.deepEqual(
    filterLocalBooks(devices, sites, { term: '远航' }).map((book) => book.id),
    ['device-public'],
  );
  assert.deepEqual(
    filterLocalBooks(devices, sites, {
      term: '远航',
      selectedId: 'hidden',
    }).map((book) => book.id),
    [],
  );
  assert.deepEqual(
    filterLocalBooks(devices, sites, {
      term: '远航',
      selectedId: 'hidden',
      privateAllowed: new Set(['device-private']),
    }).map((book) => book.id),
    ['device-private'],
  );
  assert.deepEqual(
    filterLocalBooks(devices, sites, {
      term: '远航',
      selectedId: 'a',
      privateAllowed: new Set(['device-private']),
    }).map((book) => book.id),
    ['device-public'],
  );
  assert.equal(localBookSiteId(publicDevice), 'a');
  assert.equal(localBookSiteId({ ...shelfBook('o'), originKey: 'b|work' }), 'b');
  const merged = mergeLocalCopies(
    [{ kind: 'shelf', book: shelfBookA, siteId: 'a' }],
    [
      { kind: 'shelf', book: shelfBookA, siteId: 'a' },
      { kind: 'device', book: publicDevice, siteId: 'a' },
    ],
  );
  assert.deepEqual(merged.map((copy) => copy.book.id), ['shelf-a', 'device-public']);
});

test('online batches skip local-only, private, disabled and non-aggregate sites', () => {
  const a = site('a', { priority: 5 });
  const b = site('b', { capabilities: { paged: true } });
  const exclusive = site('exclusive', { capabilities: { aggregate: false } });
  const hidden = site('hidden', { capabilities: { private: true } });
  const off = site('off', { enabled: false });
  const noSearch = site('nosearch', { searchable: false });
  const sites = [a, b, exclusive, hidden, off, noSearch];

  assert.deepEqual(planOnlineSearch(sites, { term: '远航', localOnly: true }), {
    eligible: [],
    targets: [],
    seen: 0,
    total: 0,
  });
  const all = planOnlineSearch(sites, { term: '远航', localOnly: false });
  assert.deepEqual(all.eligible.map((entry) => entry.id), ['a', 'b']);
  const paged = planOnlineSearch(sites, { term: '远航', localOnly: false, page: 2 });
  assert.deepEqual(paged.eligible.map((entry) => entry.id), ['b']);
  const selected = planOnlineSearch(sites, {
    term: '远航',
    localOnly: false,
    selectedId: 'exclusive',
  });
  assert.deepEqual(selected.eligible.map((entry) => entry.id), ['exclusive']);
  const linked = planOnlineSearch(sites, {
    term: 'https://a.example.org/book/1',
    localOnly: false,
  });
  assert.deepEqual(linked.eligible.map((entry) => entry.id), ['a']);
  const grouped = planOnlineSearch(sites, {
    term: '远航',
    localOnly: false,
    group: '历史',
  });
  assert.deepEqual(grouped.eligible, []);
  const batch = planOnlineSearch(sites, {
    term: '远航',
    localOnly: false,
    batch: 1,
    start: 0,
  });
  assert.deepEqual(batch.targets.map((entry) => entry.id), ['a']);
  assert.equal(batch.seen, 1);
  assert.equal(batch.total, 2);
  const rest = planOnlineSearch(sites, {
    term: '远航',
    localOnly: false,
    batch: 1,
    start: 1,
  });
  assert.deepEqual(rest.targets.map((entry) => entry.id), ['b']);
  assert.equal(rest.seen, 2);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('site batches are independent, bounded, partial-failure tolerant and cancellable', async () => {
  const targets = [site('s0'), site('s1'), site('s2'), site('s3')];
  const gates = new Map(targets.map((entry) => [entry.id, deferred()]));
  const started = [];
  const got = [];
  let running = 0;
  let maxRunning = 0;
  const run = runSiteBatch(targets, {
    concurrency: 2,
    search: async (entry) => {
      started.push(entry.id);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      try {
        return await gates.get(entry.id).promise;
      } finally {
        running -= 1;
      }
    },
    onResult: (result) =>
      got.push({
        id: result.site.id,
        error: result.error ?? null,
        hits: result.hits.length,
      }),
  });
  assert.deepEqual(started, ['s0', 's1']);
  gates.get('s1').reject(new Error('离线'));
  await tick();
  assert.deepEqual(started, ['s0', 's1', 's2']);
  assert.deepEqual(got, [{ id: 's1', error: '离线', hits: 0 }]);
  gates.get('s0').resolve([hitFor(targets[0])]);
  await tick();
  assert.deepEqual(started, ['s0', 's1', 's2', 's3']);
  gates.get('s2').resolve([]);
  await tick();
  gates.get('s3').resolve([hitFor(targets[3]), hitFor(targets[3], '2')]);
  await run;
  assert.deepEqual(
    got.map((entry) => [entry.id, entry.error, entry.hits]),
    [
      ['s1', '离线', 0],
      ['s0', null, 1],
      ['s2', null, 0],
      ['s3', null, 2],
    ],
  );
  assert.ok(maxRunning <= 2);
});

test('stopped or superseded batches ignore late responses and do not start more sites', async () => {
  const abort = new AbortController();
  const gate = deferred();
  const started = [];
  const got = [];
  const run = runSiteBatch([site('a'), site('b')], {
    concurrency: 1,
    signal: abort.signal,
    search: (entry) => {
      started.push(entry.id);
      return gate.promise;
    },
    onResult: (result) => got.push(result.site.id),
  });
  assert.deepEqual(started, ['a']);
  abort.abort();
  gate.resolve([hitFor(site('a'))]);
  await run;
  assert.deepEqual(started, ['a']);
  assert.deepEqual(got, []);

  let current = true;
  const staleGate = deferred();
  const staleStarted = [];
  const staleResults = [];
  const staleRun = runSiteBatch([site('c'), site('d')], {
    concurrency: 1,
    isCurrent: () => current,
    search: (entry) => {
      staleStarted.push(entry.id);
      return staleGate.promise;
    },
    onResult: (result) => staleResults.push(result.site.id),
  });
  assert.deepEqual(staleStarted, ['c']);
  current = false;
  staleGate.resolve([hitFor(site('c'))]);
  await staleRun;
  assert.deepEqual(staleStarted, ['c']);
  assert.deepEqual(staleResults, []);
});

test('direct URLs are canonicalized for known sites and drop credentials, fragments and session params', () => {
  const fan = site('fanqie', {
    address: 'https://fanqienovel.com',
    capabilities: { home: 'https://fanqienovel.com/' },
  });
  const generic = site('generic', {
    address: 'https://generic.example.org',
    capabilities: { home: 'https://generic.example.org/' },
  });
  const hidden = site('hidden', {
    address: 'https://chun18.com',
    capabilities: { home: 'https://chun18.com/', private: true },
  });
  const sites = [fan, generic, hidden];
  assert.equal(sanitizeDirectQuery('  远航  ', sites), '远航');
  assert.equal(
    sanitizeDirectQuery('https://fanqienovel.com/page/123?token=secret#frag', sites),
    'https://fanqienovel.com/page/123',
  );
  assert.equal(
    sanitizeDirectQuery('https://chun18.com/book/a/b?token=secret#frag', sites),
    'https://chun18.com/book/a/b',
  );
  assert.equal(
    sanitizeDirectQuery(
      'https://generic.example.org/book/42?id=42&token=secret&utm_source=x#reading',
      sites,
    ),
    'https://generic.example.org/book/42?id=42',
  );
  for (const bad of [
    'https://user:pass@generic.example.org/book/42',
    'https://user@generic.example.org/book/42',
    'http://',
  ])
    assert.equal(sanitizeDirectQuery(bad, sites), '', bad);
});

test('saved local bookmarks match public list sites, stay bounded and never expose private favorites', () => {
  const a = site('a');
  const listOnly = site('list', {
    searchable: false,
    group: '历史',
    capabilities: { aggregate: false, channels: 1 },
  });
  const hidden = site('hidden', { capabilities: { private: true } });
  const sites = [a, listOnly, hidden];
  const saved = [
    {
      siteId: 'a',
      title: '远航',
      author: '张三',
      url: 'https://a.example.org/book/1?token=secret&id=42#reading',
    },
    {
      siteId: 'list',
      title: '《远航》',
      author: '李四',
      category: '历史',
      url: 'https://list.example.org/book/2?session=abc',
    },
    { siteId: 'hidden', title: '远航', author: '隐私', url: 'https://hidden.example.org/book/3' },
    { siteId: 'a', title: '远航', author: '跨站', url: 'https://evil.example.org/book/4' },
    { siteId: 'a', title: '另一部', author: '张三', url: 'https://a.example.org/book/5' },
  ];
  const all = savedLinkResults(saved, sites, { term: '远航' });
  assert.deepEqual(all.map((result) => result.site.id), ['a', 'list']);
  assert.deepEqual(
    all[0].hits.map((entry) => entry.url),
    ['https://a.example.org/book/1?id=42'],
  );
  assert.equal(all[1].hits[0].url, 'https://list.example.org/book/2');
  const grouped = savedLinkResults(saved, sites, { term: '远航', group: '历史' });
  assert.deepEqual(grouped.map((result) => result.site.id), ['list']);
  const selectedPrivate = savedLinkResults(saved, sites, {
    term: '远航',
    selectedId: 'hidden',
  });
  assert.deepEqual(selectedPrivate.map((result) => result.site.id), ['hidden']);
  assert.equal(
    savedLinkResults(saved, sites, { term: '远航', maxPerSite: 1 })[0].hits.length,
    1,
  );
});

test('leaving local-only does not start a network search until the reader explicitly searches', () => {
  const source = readFileSync(
    new URL('../src/modules/books/BookSearch.tsx', import.meta.url),
    'utf8',
  );
  const start = source.indexOf('function changeLocalOnly');
  assert.ok(start > 0);
  const offStart = source.indexOf('if (!next)', start);
  const offEnd = source.indexOf('return;', offStart);
  const branch = source.slice(offStart, offEnd);
  assert.match(branch, /localOnlyRef\.current = false/);
  assert.match(branch, /setLocalOnly\(false\)/);
  assert.match(branch, /setResults\(\[\]\)/);
  assert.doesNotMatch(branch, /\bsearch\s*\(/);
  const results = readFileSync(
    new URL('../src/modules/books/catalogSearchResults.tsx', import.meta.url),
    'utf8',
  );
  assert.match(results, /\{!localOnly && works\.length > 0 && \(/);
  assert.doesNotMatch(results, /未请求第三方站点/);
  const modeStart = source.indexOf('function changeSearchMode');
  const modeEnd = source.indexOf('function edit', modeStart);
  const modeSwitch = source.slice(modeStart, modeEnd);
  assert.ok(modeStart > 0 && modeEnd > modeStart);
  assert.doesNotMatch(modeSwitch, /\bsearch\s*\(/);
  assert.doesNotMatch(modeSwitch, /updateHistory|writeStorage/);
  const catalogStart = source.indexOf('async function loadCatalogPage');
  const catalogEnd = source.indexOf('function localTasksFor', catalogStart);
  assert.match(source.slice(catalogStart, catalogEnd), /mode: ctx\.mode/);
  assert.doesNotMatch(source.slice(catalogStart, catalogEnd), /mode: 'all'/);
});
