import test from 'node:test';
import assert from 'node:assert/strict';
import { clipboardPage } from '../src/modules/media-vault/clipboard/pagination.ts';
import { mobileNavigation } from '../src/platform/mobileNavigation.ts';

test('clipboard pages clamp empty, partial and deleted last pages', () => {
  assert.deepEqual(clipboardPage(0, 20, 4), { page: 1, pages: 1, offset: 0 });
  assert.deepEqual(clipboardPage(41, 20, 3), { page: 3, pages: 3, offset: 40 });
  assert.deepEqual(clipboardPage(40, 20, 3), { page: 2, pages: 2, offset: 20 });
  assert.deepEqual(clipboardPage(1000, 8, 125), { page: 125, pages: 125, offset: 992 });
});

test('mobile navigation keeps clipboard visible and moves overflow into More', () => {
  const tools = ['files', 'downloads', 'library', 'books', 'clipboard', 'settings'].map((id) => ({
    id,
  }));
  const all = mobileNavigation(tools);
  assert.deepEqual(
    all.visible.map((i) => i.id),
    ['files', 'downloads', 'library', 'clipboard'],
  );
  assert.deepEqual(
    all.more.map((i) => i.id),
    ['books', 'settings'],
  );
  for (const n of [1, 2, 3, 4, 5]) {
    const group = mobileNavigation(tools.slice(0, n));
    assert.equal(group.visible.length, n);
    assert.equal(group.more.length, 0);
  }
  const restricted = mobileNavigation(tools, { clipboard: false, downloads: false });
  assert.deepEqual(
    restricted.visible.map((i) => i.id),
    ['files', 'library', 'books', 'settings'],
  );
  assert.equal(restricted.more.length, 0);
});
