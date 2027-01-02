import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Load the real HTTP and runtime helpers with the same extensionless relative
// imports Vite resolves. No server, filesystem credentials or browser required.
const imports = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts') &&
      /\/(?:modules\/live\/api|lib\/http)\.ts$/.test(context.parentURL ?? '')) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { liveApi, logoUrl, problem } = await import('../src/modules/live/api.ts');
const { ApiError, pinWorkspace } = await import('../src/lib/http.ts');
const { getRuntime } = await import('../src/lib/runtime.ts');
imports.deregister();

const base = 'http://127.0.0.1:19001';
const workspace = 'workspace-a';
const token = 'synthetic-credential';
const signal = new AbortController().signal;

function stub(t, response) {
  const runtime = getRuntime();
  const old = { ...runtime };
  Object.assign(runtime, { apiBase: base, token });
  pinWorkspace(workspace);
  t.after(() => { Object.assign(runtime, old); pinWorkspace(undefined); });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, ...init });
    return response?.() ?? Response.json({ id: 'reply', count: 1 });
  });
  return calls;
}

test('every mutation and playback action carries explicit workspace and bearer headers, never query credentials', async t => {
  const calls = stub(t);
  await liveApi.play(workspace, { channelId: 'station', lineId: 'line', mode: 'auto' }, signal);
  await liveApi.stop(workspace, 'ticket');
  await liveApi.probe(workspace, 'station', 'line', signal);
  await liveApi.addSource(workspace, { name: 'synthetic', kind: 'list', text: 'test' });
  await liveApi.changeSource(workspace, 'source', { enabled: false });
  await liveApi.refreshSource(workspace, 'source');
  await liveApi.deleteSource(workspace, 'source');
  await liveApi.changeChannel(workspace, 'station', { name: 'updated' });
  await liveApi.deleteChannel(workspace, 'station');
  await liveApi.saveSettings(workspace, { software: false });
  await liveApi.record(workspace, { title: 'recording', channelId: 'station', start: 10, end: 20 });
  await liveApi.stopRecording(workspace, 'recording');
  await liveApi.deleteRecording(workspace, 'recording');
  assert.deepEqual(calls.map(c => [c.method, c.url.slice(base.length + '/api/live/'.length)]), [
    ['POST', 'play'], ['POST', 'stop'], ['POST', 'probe'], ['POST', 'sources'],
    ['PUT', 'sources/source'], ['POST', 'sources/source/refresh'], ['DELETE', 'sources/source'],
    ['PUT', 'channels/station'], ['DELETE', 'channels/station'], ['PUT', 'settings'],
    ['POST', 'recordings'], ['POST', 'recordings/recording/stop'], ['DELETE', 'recordings/recording'],
  ]);
  assert.equal(calls[1].keepalive, true);
  assert.deepEqual(JSON.parse(calls[1].body), { sessionId: 'ticket' });
  for (const call of calls) {
    assert.ok(call.url.startsWith(base + '/api/live/'));
    assert.ok(!call.url.includes(token));
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.headers.get('authorization'), 'Bearer ' + token);
    assert.equal(call.headers.get('x-meridian-workspace'), workspace);
    if (call.method !== 'DELETE') assert.equal(call.headers.get('content-type'), 'application/json');
  }
});

test('a new workspace pin invalidates old forms, probes, exports and session cleanup before network I/O', async t => {
  const calls = stub(t);
  pinWorkspace('workspace-b');
  for (const task of [
    () => liveApi.catalog(workspace, signal), () => liveApi.stop(workspace, 'old-ticket'),
    () => liveApi.deleteSource(workspace, 'source'), () => liveApi.download(workspace, 'json', signal),
    () => liveApi.probe(workspace, 'station', 'line', signal), () => liveApi.addSource('', { name: 'none' }),
  ]) await assert.rejects(task(), { code: 'workspace_changed' });
  assert.deepEqual(calls, []);
});

test('mismatched catalogues are rejected and role-gated lists are cleared for readers', async t => {
  let body = { workspaceId: 'other' };
  stub(t, () => Response.json(body));
  await assert.rejects(liveApi.catalog(workspace, signal), { code: 'workspace_changed' });
  body = { workspaceId: workspace, admin: false, sources: [{ url: 'private' }], devices: [{ name: 'private' }],
    channels: [{ number: 22 }, { number: 1, logoUrl: 'private',
      lines: [{ directUrl: 'private', url: 'private', catchup: 'private' }] }] };
  const catalog = await liveApi.catalog(workspace, signal);
  assert.deepEqual(catalog.sources, []);
  assert.deepEqual(catalog.devices, []);
  assert.deepEqual(catalog.channels.map(c => c.number), [1, 22]);
  assert.ok(!JSON.stringify(catalog).includes('private'));
});

test('only a validated logo path can carry a query token, and raw host errors stay out of the UI', t => {
  stub(t);
  assert.equal(logoUrl('/api/live/logo/channel-a'), base + '/api/live/logo/channel-a?token=' + token);
  assert.equal(logoUrl('https://external.invalid/logo'), undefined);
  assert.equal(logoUrl('/api/live/stream/ticket/index.m3u8'), undefined);
  for (const status of [0, 400, 401, 403, 404, 409, 413, 422, 429, 500]) {
    const text = problem(new ApiError('url=https://example.invalid/?key=' + token, status));
    assert.ok(!text.includes(token));
    assert.ok(!text.includes('https://'));
  }
});
