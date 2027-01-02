import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  backups, entryActions, entryBlock, isKind, listInput, localEntries, localKey, matches, modeBlock,
  modeHints, modes, privateText, readableList, safeText,
} from '../src/modules/groups/sync/model.ts';
import { buildCommand, previewRequest } from '../src/modules/groups/sync/publication.ts';

// Load the production transport, including request's workspace and auth headers.
// The app uses extensionless imports under Vite. Node needs their .ts suffix.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts') && context.parentURL?.endsWith('.ts')) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
Object.assign(globalThis, { __VIDEOS__: true, __BOOKS__: true, __MUSIC__: true });
const { directoryTargets, modulePath, sourceLink, launchUrl, trustedOrigin } = await import('../src/modules/groups/sync/routes.ts');
const { command, readState, readDirectory, readPublishedList, openDirectorySource, problem } =
  await import('../src/modules/groups/sync/api.ts');
const { pinWorkspace, ApiError } = await import('../src/lib/http.ts');
const { getRuntime } = await import('../src/lib/runtime.ts');
hooks.deregister();

const origin = 'http://192.168.2.8:8800';
const delegation = 'mg1.' + 'b'.repeat(32) + '.' + 'c'.repeat(64);
const policy = { publish: true, download: true, collaborate: true };
const group = { id: 'group', node: 'host', owner: true, paired: true, policy, entries: [], proposals: [] };
const local = { id: 'local', uuid: 'registry', kind: 'live', name: '客厅电视', enabled: true,
  blocked: null, proxy: true, imported: false, version: 'saved' };
const item = { id: 'entry', kind: 'live', mode: 'copy', revision: 4, versions: [4, 1, 2, 3, 2],
  status: 'new', available: false, supported: true, mine: false, base: 0, auto: false };
const mine = { ...item, mine: true, status: 'published', localId: 'local' };
const subscription = { ...item, base: 2, localId: 'subscribed', status: 'update' };
const versioned = { group: group.id, id: item.id, revision: item.revision };
const draft = { note: '补充频道', mode: 'collab', auto: true };
const signal = new AbortController().signal;

function backend(t, desktop, ...responses) {
  const calls = [];
  const urls = [];
  const workspaceChanged = [];
  globalThis.window = new EventTarget();
  globalThis.location = { assign(url) { urls.push(url); } };
  window.addEventListener('meridian:workspace-changed', () => workspaceChanged.push(true));
  Object.assign(getRuntime(), { apiBase: '', desktop, token: 'device-key' });
  pinWorkspace('w');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({ url, method: init.method, workspace: headers.get('X-Meridian-Workspace'),
      auth: headers.get('Authorization'), body: init.body && JSON.parse(init.body), signal: init.signal });
    const value = responses.shift();
    assert.ok(value, 'unexpected request ' + url);
    if (typeof value === 'function') return value();
    return Response.json(value[1], { status: value[0] });
  });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.location;
    pinWorkspace(undefined);
  });
  return { calls, urls, workspaceChanged };
}

test('group publication is per kind and business ID, never registry ID or imported definition', () => {
  assert.deepEqual(buildCommand('publish', group, undefined, local, draft, false),
    { action: 'publish', group: 'group', kind: 'live', localId: 'local', mode: 'collab' });
  const existing = { ...group, entries: [mine, { ...mine, kind: 'book', id: 'other' }] };
  assert.equal(buildCommand('publish', existing, undefined, local, draft, false), null);
  assert.equal(localEntries(existing).get(localKey('book', 'local')).id, 'other');
  assert.equal(localEntries({ entries: [{ ...mine, status: 'withdrawn' }] }).size, 0);
  for (const mode of modes) {
    assert.ok(modeBlock(group, { ...local, imported: true }, mode));
    assert.ok(modeBlock({ ...group, owner: false, paired: false }, local, mode));
    assert.ok(modeBlock({ ...group, policy: { ...policy, publish: false } }, local, mode));
  }
  assert.ok(modeBlock(group, { ...local, proxy: false }, 'proxy'));
  assert.match(modeHints.proxy, /本组成员.*来源所属主机.*其他设备的访问范围不变/);
  assert.match(modeHints.copy, /设备仍按原授权/);
  assert.match(modeHints.collab, /设备仍按原授权/);
  assert.match(modeBlock(group, { ...local, proxy: false, kind: 'book' }, 'proxy'), /私密书源/);
  assert.match(modeBlock(group, { ...local, proxy: false, kind: 'music' }, 'proxy'), /密钥/);
  assert.doesNotMatch(modeBlock(group, { ...local, proxy: false }, 'proxy'), /允许全部/);
  assert.ok(modeBlock(group, { ...local, enabled: false }, 'proxy'));
  assert.ok(modeBlock(group, { ...local, kind: 'playlist' }, 'proxy'));
  assert.equal(modeBlock(group, { ...local, blocked: '包含账号' }, 'proxy'), '');
  assert.equal(modeBlock(group, { ...local, blocked: '包含账号' }, 'copy'), '包含账号');
  assert.ok(modeBlock({ ...group, policy: { ...policy, collaborate: false } }, local, 'collab'));
});

test('unsupported, unpaired, proxy and restricted entries cannot be copied, admins may withdraw', () => {
  for (const other of [
    { ...item, supported: false }, { ...item, status: 'blocked' },
    { ...item, mode: 'proxy' }, { ...item, status: 'withdrawn' },
  ]) {
    assert.ok(!entryActions(group, other).includes('subscribe'));
    assert.ok(entryBlock(group, other));
  }
  assert.ok(!entryActions({ ...group, owner: false, paired: false }, item).includes('subscribe'));
  assert.ok(!entryActions({ ...group, policy: { ...policy, download: false } }, item).includes('subscribe'));
  assert.ok(entryActions(group, item).includes('withdraw'));
  assert.ok(!entryActions({ ...group, owner: false }, item).includes('withdraw'));
  assert.ok(!entryActions(group, mine, local).includes('subscribe'));
  assert.ok(!entryActions(group, mine, local).includes('watch'));
});

test('preview gating, expected revisions and exact wire bodies for subscriptions, conflicts and updates', () => {
  function send(action, entry, form = draft, preview = true) {
    return buildCommand(action, group, entry, local, form, preview);
  }
  assert.deepEqual(previewRequest(group, item, 'subscribe'), { action: 'preview', ...versioned });
  assert.equal(send('subscribe', item, draft, false), null);
  assert.deepEqual(send('subscribe', item), { action: 'subscribe', ...versioned, auto: true });
  assert.deepEqual(send('pull', subscription), { action: 'pull', ...versioned });
  assert.deepEqual(send('watch', subscription), { action: 'watch', id: item.id, group: group.id, auto: true });
  assert.deepEqual(send('unsubscribe', { ...subscription, status: 'withdrawn' }),
    { action: 'unsubscribe', id: item.id, group: group.id });
  const conflict = { ...subscription, status: 'conflict' };
  assert.equal(send('pull', conflict), null);
  assert.equal(send('resolve', conflict), null);
  for (const choice of ['remote', 'local', 'detach']) {
    assert.equal(send('resolve', conflict, { ...draft, choice }, false), null);
    assert.deepEqual(send('resolve', conflict, { ...draft, choice }), { action: 'resolve', ...versioned, choice });
  }
  assert.deepEqual(send('update', mine), { action: 'update', ...versioned });
  assert.deepEqual(send('withdraw', item), { action: 'withdraw', ...versioned });
  assert.deepEqual(send('mode', mine), { action: 'mode', ...versioned, mode: 'collab' });
  assert.equal(send('mode', mine, { ...draft, mode: 'copy' }), null);
  assert.deepEqual(send('check', item), { action: 'check', ...versioned });
  assert.equal(send('update', item), null);
});

test('restoring a prior backup requires an owner, an available older target and preview', () => {
  assert.deepEqual(backups({ ...mine, versions: [1, 2, 4, -1, 0, 1, 5, 3, 2.1] }), [3, 2, 1]);
  assert.equal(previewRequest(group, item, 'rollback', 3), null);
  assert.equal(previewRequest(group, mine, 'rollback', 4), null);
  assert.deepEqual(previewRequest(group, mine, 'rollback', 2), { action: 'preview', ...versioned, target: 2 });
  const form = { ...draft, target: 2 };
  assert.equal(buildCommand('rollback', group, mine, local, form, false), null);
  assert.equal(buildCommand('rollback', group, mine, local, { ...form, target: 10 }, true), null);
  assert.deepEqual(buildCommand('rollback', group, mine, local, form, true),
    { action: 'rollback', ...versioned, target: 2 });
});

test('only a collaborator proposes, only the original owner can decide after preview', () => {
  const other = { ...subscription, mode: 'collab', status: 'edited', base: 4 };
  const owner = { ...mine, mode: 'collab' };
  const review = { id: 'proposal', publication: item.id, note: '添加频道', base: 4 };
  assert.deepEqual(buildCommand('propose', group, other, undefined, draft, false),
    { action: 'propose', ...versioned, note: draft.note });
  assert.equal(buildCommand('propose', group, other, undefined, { ...draft, note: 'https://private.test' }, false), null);
  assert.equal(buildCommand('propose', { ...group, policy: { ...policy, collaborate: false } },
    other, undefined, draft, true), null);
  assert.equal(previewRequest(group, other, 'decide', undefined, review), null);
  assert.equal(previewRequest(group, owner, 'decide', undefined, { ...review, publication: 'wrong' }), null);
  assert.deepEqual(previewRequest(group, owner, 'decide', undefined, review),
    { action: 'preview', ...versioned, proposal: review.id });
  for (const decision of ['accept', 'reject']) {
    const form = { ...draft, decision };
    assert.equal(buildCommand('decide', group, owner, undefined, form, false, review), null);
    assert.equal(buildCommand('decide', group, other, undefined, form, true, review), null);
    assert.deepEqual(buildCommand('decide', group, owner, undefined, form, true, review),
      { action: 'decide', group: group.id, proposal: review.id, accept: decision === 'accept' });
  }
});

test('public titles preserve order and Chinese text, avoid private data and support multi-term search', () => {
  assert.deepEqual(listInput('  周末  ', ' 风声\r\n\r\n月色\n星空  '),
    { name: '周末', lines: ['风声', '月色', '星空'] });
  assert.equal(typeof listInput('周末', ' \n'), 'string');
  for (const value of [
    'http://example.invalid/token', 'C:\\private\\music', '/Users/name/song', '192.168.0.1', 'Authorization: sample',
    'cookie=secret', 'Bearer abcdefg', 'token=secret', delegation, 'e'.repeat(64), 'private@example.org',
    'https%3A%2F%2Fexample.invalid', 'https：／／隐私', 'server.test/list', '//peer.test', 'x-meridian-scope: secret',
  ]) {
    assert.equal(privateText(value), true, value);
    assert.equal(typeof listInput('清单', '安全标题\n' + value), 'string');
    assert.equal(safeText(value), '已隐藏敏感信息');
  }
  assert.match(listInput('清单', '安全标题\n\nexample.com/list'), /第 3 行/);
  assert.ok(matches('书房　CCTV-1 高清', 'ｃｃｔｖ 书房'));
  assert.ok(!matches('书房 1080p', '书房 4K'));
  assert.ok(!isKind('__proto__'));
  assert.ok(!isKind('constructor'));
});

test('module URLs come from a closed set, no path or credential is accepted as an ID', () => {
  const paths = {
    live: '/live?source=abc-1', guide: '/live?panel=guide', vod: '/videos/online?source=abc-1',
    book: '/books?view=discover&site=abc-1', music: '/music?source=abc-1',
  };
  for (const [kind, path] of Object.entries(paths)) {
    const target = { kind, localId: 'abc-1' };
    assert.equal(modulePath(target), path);
    assert.equal(modulePath(target, { videos: false, books: false, music: false }), null);
    assert.equal(sourceLink(kind, target.localId), '/groups/sync?view=local&kind=' + kind + '&localId=abc-1');
  }
  for (const localId of ['//evil.test', '../api', 'https://test', 'x&token=abc', 'x#fragment', delegation]) {
    assert.equal(modulePath({ kind: 'vod', localId }), null);
    assert.equal(sourceLink('live', localId), '/groups/sync?view=local');
  }
  assert.equal(modulePath({ kind: 'list', localId: null }), null);
  assert.equal(modulePath({ kind: '__proto__', localId: null }), null);
  assert.equal(launchUrl(origin, delegation), origin + '/#meridian-access=' + delegation);
  for (const unsafe of ['https://example.org', 'http://192.168.2.8@evil.test', 'http://256.0.0.1',
    'http://127.1', 'http://127.0.0.1:65536', origin + '?redirect=//evil.test', origin + '/api']) {
    assert.ok(!trustedOrigin(unsafe));
    assert.throws(() => launchUrl(unsafe, delegation));
  }
  assert.throws(() => launchUrl(origin, 'device-key'));
  assert.throws(() => launchUrl(origin, delegation, { kind: 'live', localId: 'abc' }, 'http://192.168.2.9'));
});

test('backup availability is independent of a missing or invalid primary and never overrides a missing module', () => {
  const unavailable = { ...item, peer: 'offline', available: false, localId: 'primary',
    alternates: [{ peer: 'changed', localId: '../unsafe' }, { peer: null, localId: 'backup' }] };
  assert.deepEqual(directoryTargets(unavailable).map(t => [t.primary, t.usable]),
    [[true, false], [false, false], [false, true]]);
  assert.ok(directoryTargets(unavailable, { videos: false }).every(t => !t.usable));
  assert.deepEqual(directoryTargets({ ...unavailable, kind: 'tag' }), []);
});

test('host-only commands pin the read workspace, send exact bodies and fail closed on pin changes', async t => {
  const { calls, workspaceChanged } = backend(t, true, [200, { workspaceId: 'w' }], [200, { message: '好' }]);
  const state = await readState('w', signal);
  const body = { action: 'listSave', kind: 'tag', name: '假期', lines: ['音乐'] };
  await command(state.workspaceId, body, signal);
  assert.deepEqual(calls.map(c => c.url), ['/api/sync/state', '/api/sync/command']);
  assert.deepEqual(calls[1], { url: '/api/sync/command', method: 'POST', workspace: 'w', auth: 'Bearer device-key', body, signal });
  for (const pin of ['changed', undefined]) {
    pinWorkspace(pin);
    await assert.rejects(command('w', body), { code: 'workspace_changed' });
  }
  assert.equal(workspaceChanged.length, 2);
  assert.equal(calls.length, 2);
});

test('a late response is discarded after a workspace change, including any pairing secret', async t => {
  backend(t, true, [200, { workspaceId: 'old' }], () => {
    pinWorkspace('new');
    return Response.json({ code: 'sensitive' });
  });
  await assert.rejects(readState('w', signal), { code: 'workspace_changed' });
  await assert.rejects(command('w', { action: 'issue', group: 'g', peer: 'p' }), { code: 'workspace_changed' });
});

test('device directory tolerates 404, refuses delegated and desktop administration, and keeps results scoped', async t => {
  const { calls } = backend(t, false, [404, {}], [200, { groups: [] }]);
  assert.equal(await readDirectory('w', signal), null);
  assert.deepEqual(await readDirectory('w', signal), { groups: [] });
  await assert.rejects(readState('w', signal), { status: 403 });
  await assert.rejects(command('w', { action: 'issue', group: 'g', peer: 'p' }), { status: 403 });
  getRuntime().token = delegation;
  await assert.rejects(readDirectory('w', signal), { status: 403 });
  getRuntime().desktop = true;
  await assert.rejects(readDirectory('w', signal), { status: 403 });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.method === 'GET' && c.workspace === null && c.url === '/api/sync/directory'));
  assert.ok(!problem(new ApiError('https://private.invalid/token', 400)).includes('private'));
});

test('all four public list kinds are read at home without a delegated launch, even for remote publications', async t => {
  const items = ['playlist', 'tag', 'collection', 'list'].map((kind, index) => ({
    kind, id: 'p/' + index, peer: 'remote', revision: 2, mode: index % 2 ? 'collab' : 'copy', available: false,
  }));
  const { calls } = backend(t, false, ...items.map(row => [200, {
    id: row.id, revision: 2, kind: row.kind, name: '标题', lines: ['普通标题', 'https://private.invalid'],
  }]));
  for (const row of items) {
    assert.ok(readableList(row));
    assert.deepEqual(await readPublishedList('w', 'group id', row, signal), ['普通标题', '已隐藏敏感信息']);
  }
  assert.deepEqual(calls.map(c => c.url), items.map(row => '/api/sync/directory/group%20id/' + encodeURIComponent(row.id)));
  assert.ok(calls.every(c => c.method === 'GET' && c.body === undefined && c.auth === 'Bearer device-key'));
  for (const row of [{ ...items[0], mode: 'proxy' }, item, { ...items[0], id: '..' }]) {
    await assert.rejects(readPublishedList('w', 'g', row, signal), { status: 400 });
  }
  getRuntime().token = delegation;
  await assert.rejects(readPublishedList('w', 'g', items[0], signal), { status: 403 });
  assert.equal(calls.length, 4);
});

test('public list reads reject a mismatched publication, version or unsupported payload', async t => {
  const list = { id: 'a', revision: 3, kind: 'list', mode: 'copy', lines: ['标题'] };
  backend(t, false, [200, { ...list, id: 'b' }], [200, { ...list, revision: 4 }], [200, { ...list, lines: [42] }]);
  for (let n = 0; n < 3; n++) await assert.rejects(readPublishedList('w', 'g', list, signal), { status: 409 });
});

test('opening at home makes no request, a backup peer requires group membership and a matching launch origin', async t => {
  const panel = { groups: [{ id: 'g', servers: [{ id: 'peer', origin }] }] };
  const { calls, urls } = backend(t, false, [200, panel], [200, panel], [200, { origin, token: delegation }]);
  const home = { peer: null, kind: 'book', localId: 'book1' };
  const remote = { peer: 'peer', kind: 'vod', localId: 'alternate' };
  const paths = [];
  const visit = path => paths.push(path);
  await openDirectorySource('w', 'g', home, visit, signal);
  assert.deepEqual(paths, ['/books?view=discover&site=book1']);
  assert.equal(calls.length, 0);
  await assert.rejects(openDirectorySource('w', 'another', remote, visit, signal), { status: 403 });
  await openDirectorySource('w', 'g', remote, visit, signal);
  assert.deepEqual(calls.map(c => c.url), ['/api/share-groups', '/api/share-groups', '/api/share-groups/launch']);
  assert.deepEqual(calls[2].body, { peer: 'peer' });
  assert.equal(calls[2].workspace, 'w');
  assert.deepEqual(urls, [origin + '/videos/online?source=alternate#meridian-access=' + delegation]);
  assert.equal(getRuntime().token, 'device-key');
});

test('a cancelled directory or replaced workspace cannot finish an in-flight delegated launch', async t => {
  const panel = { groups: [{ id: 'g', servers: [{ id: 'peer', origin }] }] };
  const controller = new AbortController();
  const { urls } = backend(t, false, [200, panel], () => {
    controller.abort();
    return Response.json({ origin, token: delegation });
  }, [200, panel], () => {
    pinWorkspace('other');
    return Response.json({ origin, token: delegation });
  });
  const target = { peer: 'peer', kind: 'live', localId: 'live1' };
  await openDirectorySource('w', 'g', target, assert.fail, controller.signal);
  await assert.rejects(openDirectorySource('w', 'g', target, assert.fail, signal), { code: 'workspace_changed' });
  assert.deepEqual(urls, []);
});
