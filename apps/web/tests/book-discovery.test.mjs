import test from 'node:test';
import assert from 'node:assert/strict';
import {
  localPicks,
  matchesInLists,
  combine,
  adultSite,
  reusableFeed,
  downloadLabel,
  eligible,
  normalize,
  sourceGroups,
  targetsFor,
  updateHistory,
  websiteSearch,
  safeSiteUrl,
} from '../src/modules/books/sourcePolicy.ts';

const site = (id, patch = {}) => ({
  id,
  name: id,
  enabled: true,
  revision: 1,
  searchable: true,
  priority: 0,
  errors: 0,
  address: 'https://' + id + '.example.org',
  group: '中文，文学; 章回',
  capabilities: {
    home: 'https://' + id + '.example.org/',
    reader: true,
    download: true,
    aggregate: true,
    private: false,
  },
  ...patch,
});
const story = (suffix, author = '张三', title = '远航') => ({
  title,
  author,
  url: '/books/' + suffix,
  latest: '',
  intro: '',
});

test('partial, private and disabled sources are kept out of public aggregate plans', () => {
  const reader = site('reader'),
    other = site('web', { searchable: false });
  const hidden = site('private', { capabilities: { private: true, aggregate: false } });
  const disabled = site('off', { enabled: false });
  const all = [reader, other, hidden, disabled];
  assert.deepEqual(sourceGroups(reader), ['中文', '文学', '章回']);
  assert.deepEqual(eligible(all, '', '作者', '章回'), [reader]);
  assert.deepEqual(eligible(all, '', '作者', '英文'), []);
  assert.deepEqual(eligible(all, 'private', '作者'), [hidden]);
  assert.deepEqual(eligible(all, 'off', '作者'), []);
  assert.deepEqual(eligible(all, '', other.address + '/123'), [other]);
  assert.deepEqual(eligible(all, '', hidden.address + '/123'), []);
  assert.deepEqual(eligible(all, '', reader.address + '.test/book'), []);
  assert.deepEqual(eligible(all, '', 'https:///?q=bad'), []);
});
test('batching remains bounded for 2000 configured sources; priority and errors inform order', () => {
  const large = Array.from({ length: 2000 }, (_, n) => site('src' + n));
  large[0].errors = 3;
  large.at(-1).priority = 50;
  assert.equal(targetsFor(large, '', '读书').length, 10);
  const matches = eligible(large, '', '读书');
  assert.equal(matches[0].id, 'src1999');
  assert.equal(matches.at(-1).id, 'src0');
  assert.equal(new Set(matches.map((s) => s.id)).size, 2000);
});
test('merge across sources only when normalized title and a known author agree', () => {
  const a = site('a'),
    b = site('b', { priority: 50 });
  const input = [
    { site: a, hits: [story(1), story(1), story(2), story(3, '李四'), story(4, ''), story(5, '佚名')] },
    { site: b, hits: [story(8, '作者：张三', '《远航》'), story(9, ''), story(10, '佚名')] },
  ];
  const results = combine(input, '远航', 'all', false);
  assert.equal(results.length, 7);
  assert.equal(results[0].copies.length, 2);
  assert.equal(results[0].copies[0].site.id, 'b');
  assert.deepEqual(results, combine([...input].reverse(), '远航', 'all', false));
  assert.equal(combine(input, '远航', 'all', true).length, 8);
  assert.equal(combine(input, '李四', 'author', false).length, 1);
  assert.equal(combine(input, '远', 'title', false).length, 0);
  assert.equal(normalize('  《Ａ  故事》 '), 'a 故事');
});
test('links, credentials and history never become implicit cross-site requests', () => {
  const s = site('sample');
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,abc',
    'https://user@sample.example.org/a',
    '//localhost',
    'https://sample.example.org:1234/',
    'https://foreign.example.org',
  ]) {
    assert.equal(safeSiteUrl(s, url), '');
  }
  assert.equal(safeSiteUrl(s, s.address + '/a'), s.address + '/a');
  const privateSite = {
    ...s,
    capabilities: { home: 'https://chun18.com', searchPage: 'https://chun18.com/search' },
  };
  const destination = websiteSearch(privateSite, 'a + b & c');
  assert.equal(new URL(destination).searchParams.get('keyword'), 'a + b & c');
  assert.equal(websiteSearch(privateSite, 'https://another.example.org'), '');
  assert.deepEqual(updateHistory(['A', 'B'], 'a'), ['a', 'B']);
  assert.deepEqual(updateHistory([], 'https://example.org/private?token=123'), []);
  assert.equal(
    updateHistory(
      Array.from({ length: 12 }, (_, n) => String(n)),
      '读书',
    ).length,
    12,
  );
});

test('suggestions score locally, ignore private sources and exclude previously saved books', () => {
  const a = site('a'),
    b = site('private', { capabilities: { private: true } });
  const hits = [
    story(1, '甲', '第一卷'),
    story(2, '甲', '另一部'),
    { ...story(3, '乙', '长河'), category: '历史' },
    story(4, '丙', '星空'),
  ];
  const saved = [{ siteId: a.id, url: '/books/1', title: '第一卷', author: '甲', category: '历史' }];
  const picks = localPicks(
    [...hits.map((hit) => ({ site: a, hit })), { site: b, hit: story(1, '甲', '私密') }],
    saved,
    [],
  );
  assert.deepEqual(
    picks.map((c) => c.hit.title),
    ['另一部', '长河'],
  );
  assert.deepEqual(
    matchesInLists([{ books: hits }, { books: hits }], '历史').map((h) => h.title),
    ['长河'],
  );
  assert.deepEqual(matchesInLists([{ books: hits }], '甲').length, 2);
});

test('a restricted-only book is not reported as downloaded', () => {
  const book = { sections: 4, online: { locked: 4, saved: 0 } };
  assert.equal(downloadLabel(book, 'local'), '原站验证');
  book.online.locked = 1;
  book.online.saved = 3;
  assert.equal(downloadLabel(book, 'local'), '公开章已下载');
});

test('private shelf reuse is limited to the displayed page and short lifetime', () => {
  const held = { at: 100, page: 1, data: { sections: [{ channel: { id: 2 } }, { channel: { id: 5 } }] } };
  assert.equal(reusableFeed(held, 5, 1, 200), true);
  assert.equal(reusableFeed(held, 2, 2, 200), false);
  assert.equal(reusableFeed(held, 1, 1, 200), false);
  assert.equal(reusableFeed(held, 2, 1, 60100), false);
  assert.equal(adultSite({ capabilities: { home: 'https://chun18.com/' } }), true);
  assert.equal(adultSite({ capabilities: { private: true, home: 'https://books.example.org/' } }), false);
});
