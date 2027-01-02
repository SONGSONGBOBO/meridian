import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { looksLikeInvitation, requestAccess } from '../src/lib/pairing.ts';

const origin = 'http://127.0.0.1:9010';
const secret = 'a'.repeat(64);
const device = 'b'.repeat(64);
const ticket = { code: '012345', secret, expiresIn: 300 };
const immediately = async () => {};

test('opening a server invitation strips its secret without consuming it or replacing a saved device', async t => {
  const code = '1'.repeat(32) + '.' + 'c'.repeat(64);
  const location = new URL(origin + '/#meridian-join=' + code);
  const history = { replaceState(_state, _unused, url) { location.href = new URL(url, location).href; } };
  const localStorage = { getItem(key) { return key === 'meridian.access_token' ? device : null; } };
  const sessionStorage = { getItem() { return null; } };
  const globals = { location, history, localStorage, sessionStorage };
  Object.assign(globalThis, { window: globals, location, history, sessionStorage });
  t.after(() => {
    for (const key of ['window', 'history', 'location', 'sessionStorage']) delete globalThis[key];
  });
  const source = await readFile(new URL('../src/lib/runtime.ts', import.meta.url), 'utf8');
  const js = stripTypeScriptTypes(source.replace('import.meta.env.VITE_API_BASE', "''"));
  const { initRuntime } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
  const calls = stub(t);
  const runtime = await initRuntime();
  assert.equal(runtime.openedServerInvitation, true);
  assert.equal(runtime.token, device);
  assert.equal(location.href, origin + '/');
  assert.equal(calls.length, 0);
});

function stub(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    const [status, data] = responses.shift();
    return Response.json(data, { status });
  });
  return calls;
}

test('device pairing exposes only the comparison code and polls with a private POST', async t => {
  const calls = stub(t, [200, ticket], [202, {status:'pending'}], [200, {token:device}]);
  let display;
  const result = await requestAccess(origin, ' 客厅平板 ', new AbortController().signal, value => { display = value; }, immediately);
  assert.equal(result, device);
  assert.equal(display.code, '012345');
  assert.deepEqual(Object.keys(display).sort(), ['code', 'expiresAt']);
  assert.deepEqual(calls.map(c => c.url), ['/request', '/poll', '/poll'].map(s => origin + '/api/pair' + s));
  assert.deepEqual(calls.map(c => JSON.parse(c.init.body)), [{name:'客厅平板'}, {secret}, {secret}]);
  for (const { init } of calls) {
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(new Headers(init.headers).get('authorization'), null);
  }
});

test('a server invite is not a device name or bearer token', async t => {
  const calls = stub(t);
  const fragment = '1'.repeat(32) + '.' + 'e'.repeat(64);
  assert.ok(looksLikeInvitation(fragment));
  assert.ok(looksLikeInvitation(origin + '/#meridian-join=' + fragment));
  assert.ok(!looksLikeInvitation(device));
  await assert.rejects(requestAccess(origin, '#meridian-join=xxx', new AbortController().signal, () => {}), /设备名称/);
  assert.equal(calls.length, 0);
});

test('rejection, expiry, unsupported listeners and malformed credentials stop the request', async t => {
  for (const [responses, error] of [
    [[[410, {}]], /过期/],
    [[[429, {}]], /频繁/],
    [[[405, {}]], /未开放/],
    [[[200, {...ticket, expiresIn: 999}]], /配对码无效/],
    [[[200, {...ticket, code:'123'}]], /配对码无效/],
    [[[200, ticket], [410, {}]], /过期/],
    [[[200, ticket], [200, {token: 'bad'}]], /有效的设备授权/],
  ]) {
    const calls = stub(t, ...responses);
    await assert.rejects(requestAccess(origin, 'TV', new AbortController().signal, () => {}, immediately), error);
    assert.equal(calls.length, responses.length);
    t.mock.restoreAll();
  }
});

test('cancelling before the next poll never retrieves a credential', async t => {
  const calls = stub(t, [200, ticket]);
  const controller = new AbortController();
  await assert.rejects(requestAccess(origin, 'TV', controller.signal, () => controller.abort()), { name: 'AbortError' });
  assert.equal(calls.length, 1);
});
