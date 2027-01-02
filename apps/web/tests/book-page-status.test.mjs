import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { sitePageState } from '../src/modules/books/sitePageState.ts';

const load = (file) => readFileSync(new URL('../../desktop/src-tauri/src/' + file, import.meta.url), 'utf8');
const visible = load('book_print_ready.js');
const classify = load('book_page_status.js');
// Match the trusted desktop probe. Only the enum may cross the boundary.
const probe =
  '(() => { const chapterReady = ' +
  visible +
  '\nconst statusOf = ' +
  classify +
  '\nreturn statusOf(chapterReady); })()';

function state(
  url,
  {
    http = 200,
    dom = 'complete',
    parsed = 1,
    fonts = 'loaded',
    fontReady = true,
    title = '',
    body = true,
    mask = '',
    childCount = 2,
  } = {},
) {
  const node = {
    getClientRects: () => [{}],
    closest: () => null,
    getBoundingClientRect: () => ({ height: 900 }),
    querySelector: () => node,
    getAttribute: () => null,
  };
  const location = new URL(url);
  const selectors =
    location.hostname === 'chun18.com'
      ? ['#reader-content.reader-content', 'h1.book-title']
      : ['.muye-reader-content', '.info-name h1'];
  const document = {
    title,
    readyState: dom,
    fonts: { status: fonts, check: () => fontReady },
    body: { childElementCount: childCount },
    querySelector: (s) => (body && selectors.includes(s) ? node : null),
    querySelectorAll: (s) => (mask && s.includes(mask) ? [node] : []),
  };
  const result = runInNewContext(
    probe,
    {
      document,
      location,
      performance: { getEntriesByType: () => [{ responseStatus: http, domContentLoadedEventEnd: parsed }] },
      getComputedStyle: () => ({ fontFamily: 'Test', visibility: 'visible', display: 'block', opacity: '1' }),
    },
    { timeout: 1000 },
  );
  return result;
}
const chapter = 'https://chun18.com/book/aa/cloud/c1';
const work = 'https://chun18.com/book/aa/cloud';
const find = 'https://chun18.com/search?keyword=cloud';

test('inline HTTP refusals never count as a search result, a selected work or a read chapter', () => {
  for (const address of [
    chapter,
    work,
    find,
    'https://fanqienovel.com/page/42',
    'https://fanqienovel.com/reader/99',
    'https://fanqienovel.com/search/name',
  ]) {
    assert.equal(state(address), 'ready');
    for (const [http, status] of [
      [401, 'login'],
      [403, 'denied'],
      [429, 'limited'],
      [503, 'failed'],
    ]) {
      assert.equal(state(address, { http }), status);
      const result = sitePageState(['panel', address, true, status]);
      assert.equal(result.address, null);
    }
    assert.equal(state(address, { http: 403, body: false, dom: 'loading' }), 'loading');
    assert.equal(state(address, { http: 403, mask: '[role="dialog"]' }), 'verify');
    assert.equal(state(address, { title: '403 Forbidden', http: 0 }), 'denied');
  }
  assert.equal(state('https://other.example/book/aa/cloud/c1'), 'failed');
  assert.equal(state(work, { body: false }), 'incomplete');
  assert.equal(state(find, { childCount: 0 }), 'incomplete');
  assert.equal(state(chapter, { body: false }), 'incomplete');
  assert.equal(state(chapter, { mask: '.reader-paywall' }), 'incomplete');
});
test('interactive challenge pages stay reachable without treating them as a successful chapter', () => {
  for (const mask of ['#challenge-stage', '#challenge-form', '.captcha-container', '.cf-turnstile']) {
    const status = state(chapter, { http: 403, mask });
    assert.equal(status, 'verify');
    const event = sitePageState(['test', chapter, false, status]);
    assert.equal(event.address, null);
    assert.equal(event.refusal, undefined);
  }
  assert.equal(state(work, { mask: '.login-required' }), 'login');
  assert.equal(state(find, { http: 429, mask: '#challenge-stage' }), 'limited');
  assert.doesNotMatch(
    probe,
    /innerText|textContent|\.cookie|\.value|localStorage|innerHTML|fetch\(|XMLHttpRequest/,
  );
});
test('slow Chun pages require complete DOM handlers, verified font and actual body, not all unrelated assets', () => {
  assert.equal(state(chapter, { dom: 'interactive' }), 'ready');
  for (const change of [
    { parsed: 0 },
    { http: 0 },
    { fonts: 'loading' },
    { fontReady: false },
    { body: false },
  ]) {
    assert.equal(state(chapter, { dom: 'interactive', ...change }), 'loading');
  }
  assert.equal(state(chapter, { dom: 'loading' }), 'loading');
  assert.equal(state(chapter, { dom: 'interactive', http: 403 }), 'denied');
  assert.equal(state('https://fanqienovel.com/reader/42', { dom: 'interactive' }), 'loading');
});
test('only a positive panel event may carry an address; the UI never echoes a site error string', () => {
  assert.equal(sitePageState(['test', work, true, 'ready']).address, work);
  assert.equal(sitePageState(['test', work, true]).address, work);
  const declined = sitePageState(['test', work, false, 'denied']);
  assert.match(declined.hint, /403/);
  assert.doesNotMatch(declined.hint, /登录/);
  assert.equal(declined.refusal, 'denied');
  for (const value of [
    'denied',
    'limited',
    'login',
    'loading',
    'incomplete',
    'failed',
    '__proto__',
    '<script>',
    'ready',
  ]) {
    const blocked = sitePageState(['test', work, false, value]);
    assert.equal(blocked.address, null);
    assert.doesNotMatch(blocked.hint, /script|__proto__/);
  }
});
