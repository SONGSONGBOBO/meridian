import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blank,
  input,
  fromExample,
  compatible,
  applyPage,
  cluster,
  continuation,
  remember,
  restore,
  sourceKey,
  genreOf,
  episodeNote,
  forgetLocal,
} from '../src/modules/vod/model.ts';
import { candidates } from '../src/modules/vod/batch.ts';

test('new sources are private and empty forms cannot be saved', () => {
  const empty = blank();
  assert.equal(empty.config.share, 'private');
  assert.equal(typeof input(empty), 'string');
  const demo = fromExample();
  demo.config.devices = ['old'];
  const saved = input(demo);
  assert.deepEqual(saved.config.devices, []);
  assert.match(saved.text, /developer\.mozilla\.org/);
  demo.config.url = 'https://stale.invalid/';
  assert.equal(input(demo).config.url, '');
  demo.config.name = 'https://leak';
  assert.equal(typeof input(demo), 'string');
});

test('home groups CMS names without merging editions or guessing an unknown genre', () => {
  for (const [kind, parent] of [
    ['国产动漫', '动漫'],
    ['纪录片', '纪录片'],
    ['短剧', '短剧'],
    ['悬疑片', '电影'],
    ['欧美剧', '电视剧'],
    ['真人秀', '综艺'],
    ['其他', '其他'],
  ]) {
    assert.equal(genreOf(kind), parent);
  }
  assert.equal(episodeNote([]), '');
  assert.equal(episodeNote([2, 8]), '新增第 2、8 集');
  assert.equal(episodeNote([2, 3, 4, 5]), '新增 4 集');
  const a = { id: 'alpha', version: 'v1', enabled: true },
    b = { id: 'beta', version: 'v1', enabled: true };
  assert.equal(
    sourceKey([a, b]),
    sourceKey([b, a]),
    'quality-only sorting does not invalidate an active screen',
  );
  assert.notEqual(sourceKey([a, b]), sourceKey([a, { ...b, enabled: false }]));
});
test('clearing progress affects one movie and device only', () => {
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
  });
  try {
    const p = { uid: 'a'.repeat(64), index: 0, seconds: 4, duration: 60, updated: 33, finished: false };
    remember('phone', p);
    remember('tv', p);
    remember('phone', { ...p, uid: 'b'.repeat(64) });
    forgetLocal('phone', p.uid);
    assert.deepEqual(restore('tv'), [p]);
    assert.deepEqual(
      restore('phone').map((v) => v.uid),
      ['b'.repeat(64)],
    );
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  }
});

test('source configuration keeps separate opt-in for LAN and device choices', () => {
  const d = blank('cms');
  Object.assign(d.config, { name: 'north', url: 'http://192.168.1.5:8080/cms', share: 'selected' });
  assert.equal(typeof input(d), 'string');
  d.config.lan = true;
  assert.equal(typeof input(d), 'string');
  d.config.devices = ['d1'];
  d.config.hosts = ['films.example.org', 'FILMS.EXAMPLE.ORG', ' ', 'img.example.org'];
  assert.deepEqual(input(d).config.hosts, ['films.example.org', 'img.example.org']);
  d.config.url = 'https://user:pw@media.example.org/a';
  assert.equal(typeof input(d), 'string');
  d.config.url = 'https://media.example.org/a';
  d.config.priority = -1;
  assert.equal(typeof input(d), 'string');
});

const row = {
  source: { id: 'one', version: 'v1' },
  hits: [],
  status: 'loading',
  page: 0,
  hasMore: false,
  skipped: 0,
};
const a = {
  uid: 'abc',
  index: 0,
  title: '山海 来信',
  numbered: true,
  total: 4,
  available: 3,
  year: '2025',
  area: '中国',
  language: '国语',
  edition: '院线版',
  category: '剧集',
};
const b = { ...a, uid: 'def', title: '山海来信', year: '2026' };
const page = {
  sourceId: 'one',
  version: 'v1',
  page: 1,
  batch: 'key1',
  hits: [a],
  hasMore: true,
  skipped: 1,
};

test('paging checks the source, version and page sequence and deduplicates repeat responses', () => {
  const first = applyPage(row, page);
  assert.equal(first.hits[0].batch, 'key1');
  assert.equal(first.hits[0].source.id, 'one');
  assert.equal(first.skipped, 1);
  const second = applyPage(first, { ...page, page: 2, batch: 'key2', hits: [a, b] });
  assert.equal(second.hits.length, 2);
  assert.equal(second.skipped, 2);
  assert.equal(applyPage(second, { ...page, page: 3 }).hasMore, false);
  const filtered = applyPage(second, { ...page, page: 3, batch: null, hits: [], skipped: 2 });
  assert.equal(filtered.hasMore, true);
  assert.equal(filtered.hits.length, 2);
  assert.equal(
    applyPage(filtered, { ...page, page: 4, batch: null, hits: [], skipped: 0 }).hasMore,
    false,
  );
  for (const change of [{ version: 'v0' }, { page: 3 }, { sourceId: 'other' }, { batch: null }])
    assert.throws(() => applyPage(row, { ...page, ...change }));
});

test('results stay in source order even if higher priority returns later, versions are retained', () => {
  const one = applyPage(row, page);
  const two = applyPage(
    { ...row, source: { ...row.source, id: 'two' } },
    { ...page, sourceId: 'two', hits: [b] },
  );
  assert.equal(cluster([row, two], '', '').length, 1);
  const groups = cluster([one, two], '', '');
  assert.deepEqual(
    groups[0].versions.map((v) => v.source.id),
    ['one', 'two'],
  );
  assert.equal(cluster([one, two], 'two', '')[0].versions.length, 1);
  assert.equal(cluster([one, two], '', '短剧').length, 0);
  assert.notEqual(sourceKey([row.source]), sourceKey([{ ...row.source, version: 'v2' }]));
});

test('matching titles never silently override language, season, territory or total mismatch', () => {
  const left = { ...a, source: row.source };
  const right = { ...a, source: { id: 'b' } };
  assert.equal(compatible(left, right), true);
  for (const opt of [
    { language: '日语' },
    { area: '其他' },
    { year: '2026' },
    { edition: '加长版' },
    { numbered: false },
    { total: 5 },
    { total: null },
    { source: row.source },
  ]) {
    assert.equal(compatible(left, { ...right, ...opt }), false);
  }
  assert.equal(compatible({ ...left, pending: true, numbered: false, total: null }, right), true);
  assert.equal(compatible({ ...left, pending: true }, { ...right, year: '2020' }), false);
});

test('continuation stops at a gap and storage stays partitioned without movie URLs', () => {
  const entries = [{ lines: 1 }, { lines: 0 }, { lines: 1 }, { lines: 1 }];
  const p = { uid: 'a'.repeat(64), index: 2, seconds: 26, duration: 60, finished: false, updated: 1 };
  assert.deepEqual(continuation(entries, p), { index: 2, seconds: 26 });
  assert.deepEqual(continuation(entries, { ...p, finished: true }), { index: 3, seconds: 0 });
  assert.deepEqual(continuation(entries, { ...p, index: 0, finished: true }), { index: 0, seconds: 0 });
  assert.deepEqual(continuation(entries, { ...p, index: 1 }), { index: 0, seconds: 0 });
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    });
    remember('room', p);
    assert.deepEqual(restore('room'), [p]);
    assert.deepEqual(restore('guest'), []);
    storage.set('guest', '[{"uid":"https://private"}]');
    assert.deepEqual(restore('guest'), []);
    storage.set('room', 'malformed');
    assert.deepEqual(restore('room'), []);
  } finally {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  }
});
test('batch import recognises declarative JSON/XML APIs and refuses hooks, credentials, duplicates and LAN', () => {
  const value = JSON.stringify({
    sites: [
      { type: 1, name: 'a', api: 'https://site.example.org/api.php/provide/vod/?ac=list&wd=xxx' },
      { type: 0, name: 'b', api: 'https://other.example.org/api.php/provide/vod' },
      { type: 1, name: 'c', api: 'https://site.example.org/api.php/provide/vod/' },
      { type: 1, name: 'd', api: 'https://site.example.org/p.js', ext: 'extension' },
      { type: 3, name: 'e', api: 'csp_App' },
      { type: 1, name: 'f', api: 'http://192.168.1.1/api.php/provide/vod/' },
      { type: 1, name: 'g', api: 'https://site.example.org/api.php/provide/vod?token=private' },
      { type: 1, name: 'h', api: 'https://site.example.org/api.php/provide/vod' },
    ],
  });
  const rows = candidates(value, ['h']);
  assert.deepEqual(
    rows.filter((r) => r.draft).map((r) => r.draft.config.kind),
    ['cms', 'xml'],
  );
  assert.equal(rows[0].draft.config.url, 'https://site.example.org/api.php/provide/vod/');
  assert.ok(rows.slice(2).every((r) => r.reason));
  assert.doesNotMatch(JSON.stringify(rows), /token=private/);
});
test('lab catalogues import as private sources without inherited permissions', () => {
  const rows = candidates(
    JSON.stringify({
      sources: [
        { name: '节目源', endpoint: 'https://video.example.org/list', share: 'all', devices: ['other'] },
        {
          name: '档案',
          list: [{ vod_name: '山海', vod_play_url: '1$https://video.example.org/a.mp4' }],
        },
        {
          name: 'playlist',
          kind: 'inline',
          text: 'https://media.example.org/a.mp4',
          hosts: ['bad.example.org'],
        },
      ],
    }),
    [],
  );
  assert.deepEqual(
    rows.map((s) => s.draft.config.kind),
    ['cms', 'inline', 'inline'],
  );
  for (const { draft } of rows) {
    assert.equal(draft.config.share, 'private');
    assert.deepEqual(draft.config.hosts, []);
    assert.deepEqual(draft.config.devices, []);
  }
  assert.throws(() => candidates('not-json', []));
});
