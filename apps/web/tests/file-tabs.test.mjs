import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addTab,
  closeTab,
  currentTab,
  folderQuery,
  readTabSession,
  routeTabs,
  tabPath,
  updateFolderTabs,
} from '../src/modules/media-vault/files/fileTabs.ts';

const query = (path, options = {}, sort = 'name-asc') =>
  folderQuery(new URLSearchParams(options), path, sort);

test('tab locations retain directory filters and exclude previews, tokens and unknown keys', () => {
  const search = query(
    '文档/A + B',
    {
      q: 'one & two',
      page: '4',
      tag: '常用',
      author: 'A',
      preview: 'private',
      token: 'secret',
      anything: 'ignore',
    },
    'size-desc',
  );
  assert.deepEqual(Object.fromEntries(new URLSearchParams(search)), {
    path: '文档/A + B',
    sort: 'size-desc',
    q: 'one & two',
    page: '4',
    tag: '常用',
    author: 'A',
  });
  assert.equal(tabPath(currentTab(addTab(null, query(''), 'list'))), '');
});

test('opening and navigating two tabs at the same path keeps the views independent', () => {
  const first = addTab(null, query('alpha', { page: '2' }), 'list');
  const second = addTab(first, first.items[0].query, 'grid');
  const edited = routeTabs(second, second.activeId, query('alpha', { q: 'beta' }), 'list', true);
  assert.deepEqual(edited.items[0], first.items[0]);
  assert.equal(currentTab(edited).view, 'grid');
  assert.equal(new URLSearchParams(currentTab(edited).query).get('q'), 'beta');
  const back = routeTabs(edited, first.activeId, first.items[0].query, 'grid', true);
  assert.equal(currentTab(back).view, 'list');
  assert.equal(new URLSearchParams(currentTab(back).query).get('page'), '2');
});

test('sidebar navigation resumes the active tab and incoming links preserve unrelated tabs', () => {
  const first = addTab(null, query('alpha', { tag: '标记' }), 'list');
  assert.equal(routeTabs(first, undefined, query(''), 'grid', false), first);
  const second = routeTabs(first, undefined, query('beta'), 'grid', true);
  assert.equal(second.items.length, 2);
  assert.deepEqual(second.items[0], first.items[0]);
  const reused = routeTabs(second, undefined, first.items[0].query, 'grid', true);
  assert.equal(reused.items.length, 2);
  assert.equal(reused.activeId, first.activeId);
});

test('closing selects the next tab, then previous, and keeps the last tab open', () => {
  let tabs = addTab(null, query('a'), 'list');
  tabs = addTab(tabs, query('b'), 'grid');
  tabs = addTab(tabs, query('c'), 'list');
  assert.equal(closeTab(tabs, 1).activeId, 3);
  const right = closeTab({ ...tabs, activeId: 2 }, 2);
  assert.equal(right.activeId, 3);
  const left = closeTab(right, 3);
  assert.equal(left.activeId, 1);
  assert.equal(closeTab(left, 1), left);
  assert.equal(addTab(left, query('@locations'), 'grid').activeId, 4);
});

test('rename and delete follow only the matching path components', () => {
  let tabs = addTab(null, query('a/b/sub', { page: '3', tag: 't' }), 'list');
  tabs = addTab(tabs, query('a/b2'), 'grid');
  tabs = addTab(tabs, query('a/b'), 'grid');
  const moved = updateFolderTabs(tabs, 'a/b', 'a/new');
  assert.deepEqual(moved.items.map(tabPath), ['a/new/sub', 'a/b2', 'a/new']);
  assert.equal(new URLSearchParams(moved.items[0].query).get('tag'), 't');
  const deleted = updateFolderTabs(moved, 'a/new', null);
  assert.deepEqual(deleted.items.map(tabPath), ['a', 'a/b2', 'a']);
  assert.equal(deleted.items[0].query, query('a'));
  for (const [oldPath, expected] of [
    ['D:/folder', 'D:/'],
    ['/folder', '/'],
    ['@root/abc/dir', '@root/abc'],
    ['folder', ''],
  ]) {
    const local = addTab(null, query(oldPath), 'list');
    assert.equal(tabPath(currentTab(updateFolderTabs(local, oldPath, null))), expected);
  }
});

test('session restore validates tab ids and isolates workspaces and access scopes', () => {
  const tabs = addTab(null, query('D:/media'), 'grid');
  const raw = JSON.stringify({ scope: 'one:local', ...tabs });
  assert.deepEqual(readTabSession(raw, 'one:local'), tabs);
  assert.equal(readTabSession(raw, 'one:remote'), null);
  assert.equal(readTabSession(raw, 'two:local'), null);
  assert.equal(readTabSession('{', 'one:local'), null);
  assert.equal(
    readTabSession(JSON.stringify({ scope: 'one:local', ...tabs, activeId: 99 }), 'one:local'),
    null,
  );
});
