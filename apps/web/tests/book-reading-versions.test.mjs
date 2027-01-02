import test from 'node:test';
import assert from 'node:assert/strict';
import { OriginDirectory } from '../src/modules/books/originDirectory.ts';
import { chooseChapters, createEdition, wholeSelection } from '../src/modules/books/siteEdition.ts';
import { matchDeviceReading, needsWholeSignature } from '../src/modules/books/deviceReading.ts';

const signal = new AbortController().signal;
const site = {
  id: 'red-private',
  name: '红袖招',
  revision: 7,
  enabled: true,
  capabilities: {
    home: 'https://chun18.com/',
    publicArticle: true,
    articleTxt: true,
    private: true,
  },
};
const book = {
  title: '长夜山河',
  author: '林间',
  latest: '',
  intro: '',
  url: 'https://chun18.com/book/abc/novel',
};
const key = site.id + '|' + book.url;
const copyId = (digit) => 'device-' + digit.repeat(32);

function wholeDirectory(total) {
  const catalog = {
    ticket: 'ticket',
    startPage: 1,
    total,
    pageSize: 100,
    pages: Math.ceil(total / 100),
  };
  const links = Array.from({ length: total }, (_, i) => ({
    number: i + 1,
    page: Math.ceil((i + 1) / catalog.pageSize),
    title: '第 ' + (i + 1) + ' 章 山间灯火',
    url: book.url + '/c' + (i + 1),
    locked: false,
  }));
  const directory = new OriginDirectory(site, book.url, catalog, links.slice(0, catalog.pageSize));
  for (let page = 2; page <= catalog.pages; page++)
    directory.add(page, links.slice((page - 1) * catalog.pageSize, page * catalog.pageSize));
  return { catalog, rows: directory.all(), directory };
}

async function wholeCopy(total, digit = 'a') {
  const { catalog, rows } = wholeDirectory(total);
  const plan = await chooseChapters(rows, catalog, 'whole', signal);
  const copy = createEdition(copyId(digit), site, book, plan);
  return {
    catalog,
    rows,
    plan,
    copy: {
      ...copy,
      complete: true,
      received: copy.sections,
      originKey: key,
    },
  };
}

test('自动选版只接受匹配当前来源版本、总章数、完整章数和私密范围的整本副本', async () => {
  const current = await wholeCopy(59, 'a');
  const old = await wholeCopy(57, 'b');
  const incomplete = { state: 'incomplete' };
  const oldMatch = matchDeviceReading(old.copy, site, book, current.catalog, incomplete);
  assert.equal(oldMatch.associated, true);
  assert.equal(oldMatch.confirmed, false);
  assert.equal(oldMatch.state, 'old');
  assert.match(oldMatch.match, /旧版.*总章数已变化/);
  assert.equal(needsWholeSignature(old.copy, site, book, current.catalog), false);

  const revised = { ...site, revision: site.revision + 1 };
  assert.equal(
    matchDeviceReading(current.copy, revised, book, current.catalog, incomplete).confirmed,
    false,
  );
  const publicCopy = { ...current.copy, privateCopy: false };
  const privateMatch = matchDeviceReading(publicCopy, site, book, current.catalog, incomplete);
  assert.equal(privateMatch.confirmed, false);
  assert.match(privateMatch.match, /私密范围不同/);
  const partial = { ...current.copy, received: current.copy.sections - 1 };
  const partialMatch = matchDeviceReading(partial, site, book, current.catalog, incomplete);
  assert.equal(partialMatch.confirmed, false);
  assert.match(partialMatch.match, /尚未完整保存/);

  assert.equal(needsWholeSignature(current.copy, site, book, current.catalog), true);
  const unverified = matchDeviceReading(current.copy, site, book, current.catalog, incomplete);
  assert.equal(unverified.confirmed, true);
  assert.equal(unverified.state, 'unverified');
  assert.match(unverified.match, /目录未完整载入.*签名未核对/);
  assert.equal([oldMatch, unverified].find((candidate) => candidate.confirmed), unverified);
  const unassociated = { ...current.copy, originKey: undefined };
  const unassociatedMatch = matchDeviceReading(
    unassociated,
    site,
    book,
    current.catalog,
    incomplete,
  );
  assert.equal(unassociatedMatch.confirmed, false);
  assert.match(unassociatedMatch.match, /尚未关联/);
});

test('完整目录签名防止同长度重排，普通本地导入和主动关联仍保持可用', async () => {
  const current = await wholeCopy(59, 'c');
  const matched = matchDeviceReading(current.copy, site, book, current.catalog, {
    state: 'checked',
    signature: current.plan.signature,
  });
  assert.equal(matched.confirmed, true);
  assert.equal(matched.state, 'current');
  assert.match(matched.match, /当前目录已核对/);

  const replaced = matchDeviceReading(current.copy, site, book, current.catalog, {
    state: 'checked',
    signature: 'a'.repeat(64),
  });
  assert.equal(replaced.confirmed, false);
  assert.equal(replaced.state, 'old');
  assert.match(replaced.match, /目录签名不同/);

  const invalid = matchDeviceReading(current.copy, site, book, current.catalog, {
    state: 'invalid',
  });
  assert.equal(invalid.confirmed, false);
  assert.match(invalid.match, /无法组成整本/);

  const imported = {
    ...current.copy,
    edition: undefined,
    version: 0,
    sections: 12,
    received: 12,
    originKey: key,
  };
  const explicit = matchDeviceReading(imported, site, book, current.catalog, {
    state: 'incomplete',
  });
  assert.equal(explicit.confirmed, true);
  assert.equal(explicit.state, 'explicit');
  assert.match(explicit.match, /已关联/);
  assert.equal(
    matchDeviceReading({ ...imported, originKey: undefined }, site, book, current.catalog, {
      state: 'incomplete',
    }).confirmed,
    false,
  );

  const importedEdition = {
    ...current.copy,
    edition: { ...current.copy.edition, siteId: undefined, workUrl: undefined, signature: '' },
    version: 0,
    originKey: key,
  };
  assert.equal(
    matchDeviceReading(importedEdition, site, book, current.catalog, {
      state: 'incomplete',
    }).confirmed,
    true,
  );
});

test('整本目录签名按完整目录数组缓存并复用同一计算结果', async () => {
  const { catalog, rows } = wholeDirectory(1675);
  const first = wholeSelection(rows, catalog);
  const second = wholeSelection(rows, catalog);
  assert.equal(first, second);
  const plan = await first;
  assert.equal(plan.signature.length, 64);
  assert.equal(plan.chapters.length, 1675);
});
