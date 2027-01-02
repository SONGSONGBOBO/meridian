import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import {
  lookupAddress,
  publicAddress,
  pastedAddresses,
  manualHits,
  matchingSaved,
  pageForChapter,
  chaptersOf,
  catalogFile,
} from '../src/modules/books/originPolicy.ts';
import { OriginDirectory } from '../src/modules/books/originDirectory.ts';
import { websiteSearch } from '../src/modules/books/sourcePolicy.ts';

const source = (id, privateSite = false) => ({
  id,
  name: id,
  address: 'https://' + id,
  enabled: true,
  capabilities: {
    private: privateSite,
    home: 'https://' + id + '/',
    searchPage: 'https://' + id + (privateSite ? '/search' : '/'),
  },
});
const fan = source('fanqienovel.com'),
  red = source('chun18.com', true);
const f = fan.address + '/page/123',
  r = red.address + '/book/one/first';
const row = (n) => ({ title: '第' + n + '章', url: r + '/ch-' + n, locked: n % 5 === 0 });
const list = (from, n) => Array.from({ length: n }, (_, i) => row(i + from));

test('station searches keep the entire Unicode query within the official origin', () => {
  const term = '飞/鸟 &月? #写作+100%';
  const a = new URL(websiteSearch(fan, term));
  assert.equal(a.origin, fan.address);
  assert.equal(a.pathname.split('/').length, 3);
  assert.equal(decodeURIComponent(a.pathname), '/search/' + term);
  assert.equal(a.search + a.hash, '');
  const b = new URL(websiteSearch(red, term));
  assert.equal(b.pathname, '/search');
  assert.equal(b.searchParams.get('keyword'), term);
  assert.equal(websiteSearch(fan, f), '');
  assert.equal(websiteSearch(fan, '..'), '');
  assert.equal(
    websiteSearch(
      { ...fan, capabilities: { ...fan.capabilities, searchPage: 'https://untrusted.example/' } },
      term,
    ),
    '',
  );
});

test('share text is bounded and all app destinations are canonical', () => {
  const text =
    '分享《测试》 ' + f + '?token=omit#ref，' + f + '；' + r + '/catalog/2?from=link ' + row(1).url + '。';
  const links = pastedAddresses([fan, red], text);
  assert.deepEqual(
    links.map((l) => l.url),
    [f, r, row(1).url],
  );
  assert.equal(links[2].chapter, true);
  assert.equal(lookupAddress(links[1]), r + '/catalog/2');
  assert.equal(pastedAddresses([fan], text).length, 1);
  assert.equal(pastedAddresses([red], 'x'.repeat(131073) + r).length, 0);
  assert.equal(
    pastedAddresses([fan], Array.from({ length: 100 }, (_, n) => fan.address + '/page/' + n).join(' ')).length,
    60,
  );
  assert.deepEqual(publicAddress(fan, fan.address + '/reader/123?origin=share'), {
    url: fan.address + '/reader/123',
    chapter: true,
  });
  for (const bad of [
    r + '/catalog/0',
    r + '/catalog/151',
    r + '/%2Fauth',
    f,
    'javascript:alert(1)',
    'https://chun18.com@other.org/book/a/b',
    r.replace('https://', 'https://user@'),
    r.replace('https:', 'http:'),
  ]) {
    assert.equal(publicAddress(red, bad), null, bad);
  }
  const hits = manualHits(red, [
    [r, ''],
    [r + '?ref=discard', '《甲》\n乙'],
    [r + '/chapter', 'not a work'],
    [f, '跨站'],
    ['https://chun18.com/book/x/y', '\ue001'],
  ]);
  assert.deepEqual(
    hits.map((h) => [h.url, h.title]),
    [
      [r, '《甲》'],
      ['https://chun18.com/book/x/y', ''],
    ],
  );
});

test('station matching finds known titles while private favorites never enter aggregate search', () => {
  const saved = [
    { siteId: red.id, title: '雨夜', author: '明', url: r },
    { siteId: fan.id, title: '雨夜', author: '朗', url: f },
  ];
  assert.deepEqual(
    matchingSaved([fan, red], saved, '', '《雨夜》').map((x) => x.site.id),
    [fan.id],
  );
  assert.deepEqual(
    matchingSaved([fan, red], saved, red.id, '明').map((x) => x.hit.url),
    [r],
  );
  assert.equal(matchingSaved([{ ...red, enabled: false }], saved, red.id, '雨夜').length, 0);
});

test('chapter ranges are one-based, stable across random jumps and resumable after stopping', () => {
  assert.deepEqual(pageForChapter(200, 1675, 200), { page: 1, offset: 199 });
  assert.deepEqual(pageForChapter(201, 1675, 200), { page: 2, offset: 0 });
  assert.deepEqual(pageForChapter(1675, 1675, 200), { page: 9, offset: 74 });
  for (const invalid of [NaN, 0, -1, 1.2, 1676, Infinity])
    assert.equal(pageForChapter(invalid, 1675, 200), null);
  const index = new OriginDirectory(red, r, { total: 1675, pageSize: 200, pages: 9 }, list(1, 200));
  const initial = index.all();
  assert.equal(index.at(201), undefined);
  index.add(9, list(1601, 75));
  assert.equal(index.at(1675).title, '第1675章');
  assert.equal(index.find(row(1603).url).page, 9);
  assert.equal(initial.length, 200);
  assert.equal(index.size, 275);
  assert.equal(index.complete, false);
  assert.throws(() => index.add(2, list(201, 199)), /变化/);
  assert.throws(() => index.add(3, list(1, 200)), /变化/);
  assert.equal(index.size, 275);
  for (let p = 8; p > 1; p--) index.add(p, list((p - 1) * 200 + 1, 200));
  assert.equal(index.complete, true);
  assert.deepEqual(
    index.all().map((c) => c.number),
    Array.from({ length: 1675 }, (_, i) => i + 1),
  );
  assert.equal(index.all(), index.all());
  assert.equal(index.add(9, []), index.page(9));
});

test('30,000-chapter index supports repeated lookups without rebuilding other pages', () => {
  const fanRows = (n) =>
    Array.from({ length: 500 }, (_, i) => ({
      url: fan.address + '/reader/' + (n * 500 + i + 1),
      title: '第' + (n * 500 + i + 1) + '章',
      locked: false,
    }));
  const index = new OriginDirectory(fan, f, { total: 30000, pageSize: 500, pages: 60 }, fanRows(0));
  for (let n = 59; n > 0; n--) index.add(n + 1, fanRows(n));
  assert.equal(index.complete, true);
  const ordered = index.all();
  for (let n = 1; n <= 30000; n += 13) {
    assert.equal(index.at(n), ordered[n - 1]);
    assert.equal(index.find(fan.address + '/reader/' + n), ordered[n - 1]);
  }
  assert.equal(index.all(), ordered);
});

test('offline HTML includes unique safe links only, never body, tracking data or markup', async () => {
  const entries = [
    { ...row(1), url: row(1).url + '?token=secret', title: '<script>unsafe()</script>' },
    row(1),
    row(5),
    { ...row(7), url: 'https://chun18.com/book/other/title/ch' },
    { ...row(8), url: 'javascript:alert(1)' },
  ];
  assert.equal(chaptersOf(red, r, entries).length, 2);
  const file = await catalogFile(
    red,
    { url: r + '?secret', title: '</title><img src=x>', author: '甲&乙', intro: 'omit body' },
    entries,
  );
  const doc = await file.text();
  assert.equal((doc.match(/<li>/g) || []).length, 2);
  assert.match(doc, /&lt;script&gt;/);
  assert.match(doc, /原站验证/);
  assert.match(doc, /default-src 'none'/);
  assert.doesNotMatch(doc, /<img|<script|javascript:|secret|omit body|\/other\//);
  await assert.rejects(catalogFile(red, { url: f }, entries));
  const cancel = new AbortController();
  const pending = catalogFile(red, { url: r, title: '测试', author: '明' }, list(1, 1800), cancel.signal);
  cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('the native search adapter reads visible same-site works and reports card-only/empty snapshots', async () => {
  const code = await readFile(new URL('../../desktop/src-tauri/src/book_search.js', import.meta.url), 'utf8');
  const anchor = (href, title, visible = true) => ({
    getClientRects: () => (visible ? [1] : []),
    getAttribute: (key) => (key === 'href' ? href : key === 'title' ? title : null),
    closest: () => null,
  });
  const run = (location, rows, selector = '') =>
    JSON.parse(
      JSON.stringify(
        runInNewContext(code, {
          URL,
          location: new URL(location),
          document: {
            readyState: 'complete',
            querySelectorAll: () => rows,
            querySelector: (s) => (selector === s ? { getClientRects: () => [1] } : null),
          },
        }),
      ),
    );
  assert.deepEqual(
    run(red.address + '/search?keyword=title', [
      anchor('/book/one/first?token=secret', '作品'),
      anchor(r, '重复'),
      anchor(r + '/chapter', '章节'),
      anchor(f, '跨站'),
      anchor('/book/x/other', '隐藏', false),
    ]),
    [[r, '作品']],
  );
  assert.deepEqual(run(fan.address + '/search/word', [anchor('/page/123', '作品')]), [[f, '作品']]);
  assert.deepEqual(run(fan.address + '/login', [anchor('/page/123', '作品')]), []);
  assert.equal(run(fan.address + '/search/word', [], '.muye-search-book-list .search-book-item'), 'cards');
  assert.equal(run(fan.address + '/search/word', [], '.muye-search-empty'), 'empty');
});

test('the print probe requires a rendered original-site chapter and completed fonts without a blocking dialog', async () => {
  const code = await readFile(
    new URL('../../desktop/src-tauri/src/book_print_ready.js', import.meta.url),
    'utf8',
  );
  function probe(url, patch = {}) {
    const body = {
      getBoundingClientRect: () => ({ height: 240 }),
      getAttribute: () => null,
      querySelector: () => ({}),
    };
    const document = {
      readyState: 'complete',
      fonts: { status: 'loaded' },
      querySelector: () => body,
      querySelectorAll: () => [],
      ...patch,
    };
    return runInNewContext(code, { document, location: new URL(url) });
  }
  const chapter = fan.address + '/reader/123';
  assert.equal(probe(chapter), true);
  assert.equal(probe(row(2).url), true);
  assert.equal(probe(chapter, { readyState: 'loading' }), false);
  assert.equal(probe(chapter, { fonts: { status: 'loading' } }), false);
  assert.equal(probe(chapter, { querySelector: () => null }), false);
  assert.equal(probe(chapter, { querySelectorAll: () => [{ getClientRects: () => [1] }] }), false);
  assert.equal(probe(f), false);
  assert.equal(probe('https://example.org/reader/123'), false);
  assert.doesNotMatch(code, /innerText|innerHTML|textContent|\.cookie|\.value|localStorage|fetch\(/);
});
