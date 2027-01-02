import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { chapterFingerprint } from '../src/modules/books/siteEdition.ts';

const src = readFileSync(new URL('../../desktop/src-tauri/src/book_article.js', import.meta.url), 'utf8');

// Drive the same fixed render probe that WebView2 evaluates. These are
// entirely local fixtures. The canvas records draw calls, never real text.
function probe(
  host,
  {
    status = 200,
    dom = 'complete',
    parsed = 1,
    mask = false,
    access = true,
    loaded = true,
    hidden = false,
    extra = '',
    lines = 24,
    blank = false,
    chapter = '开篇',
    locked = false,
    index = 0,
    query = '',
  } = {},
) {
  const fan = host === 'fanqienovel.com';
  const url = new URL('https://' + host + (fan ? '/reader/512' : '/book/ro/stone/chap1') + query);
  const draws = [];
  const node = (tagName, innerText, visible = true) => ({
    tagName,
    innerText,
    textContent: innerText,
    closest: () => null,
    getAttribute: () => null,
    getClientRects: () => (visible ? [{}] : []),
  });
  const text = Array.from({ length: lines }, (_, i) =>
    node('P', '第' + (i + 1) + '行，清风过河。', !hidden || i !== 0),
  );
  text.splice(1, 0, node('H1', '卷二'));
  text.splice(2, 0, node('H2', '旧雨'));
  if (!access) text.push(node('P', '订阅后继续阅读'));
  const root = {
    ...node('DIV', text.map((t) => t.innerText).join('\n') + extra),
    querySelector: () => (locked ? {} : null),
    querySelectorAll: (s) => text.filter((t) => s.split(',').includes(t.tagName.toLowerCase())),
  };
  const fakeCanvas = {
    fillRect() {},
    fillText(value, x, y) {
      draws.push([value, this.textAlign, x, y]);
    },
    getImageData() {
      const data = new Uint8ClampedArray(64);
      if (blank) data.fill(255);
      return { data };
    },
    putImageData() {},
  };
  const document = {
    readyState: dom,
    title: chapter,
    fonts: Object.assign([{ family: 'Test', status: loaded ? 'loaded' : 'unloaded' }], {
      status: 'loaded',
      check: () => loaded,
    }),
    querySelectorAll: () => (mask ? [node('DIV', '拦截')] : []),
    querySelector: (selector) =>
      selector === (fan ? '.muye-reader-title' : '.chapter-title')
        ? node('H1', chapter)
        : selector === (fan ? '.muye-reader-content' : '#reader-content.reader-content')
          ? root
          : null,
    createElement: (kind) => {
      assert.equal(kind, 'canvas');
      return { getContext: () => fakeCanvas, toDataURL: () => 'data:image/png;base64,fixture' };
    },
  };
  const result = runInNewContext(
    src.replace('/*PAGE_NUMBER*/0', String(index)),
    {
      document,
      location: url,
      performance: { getEntriesByType: () => [{ responseStatus: status, domContentLoadedEventEnd: parsed }] },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        fontFamily: 'Test, serif',
      }),
    },
    { timeout: 2000 },
  );
  return { result, draws, text };
}

test('only a ready public red article can be typeset while ancillary resources are still loading', () => {
  const early = { dom: 'interactive' };
  assert.equal(probe('chun18.com', early).result.state, 'page');
  assert.equal(probe('fanqienovel.com', early).result.state, 'loading');
  for (const change of [
    { status: 403 },
    { status: 429 },
    { loaded: false },
    { mask: true },
    { access: false },
    { hidden: true },
    { extra: '遗漏' },
    { parsed: 0 },
    { status: 0 },
  ]) {
    const result = probe('chun18.com', { ...early, ...change });
    assert.equal(result.result.image, undefined);
    assert.equal(result.draws.length, 0);
  }
});
for (const host of ['fanqienovel.com', 'chun18.com']) {
  test(host + ' keeps internal headings, order, page boundaries and a stable paragraph checksum', () => {
    const { draws, result, text } = probe(host);
    const next = probe(host, { index: 1 });
    assert.equal(result.state, 'page');
    assert.equal(result.paragraphs, 26);
    assert.equal(result.pages, 2);
    assert.equal(next.result.index, 1);
    assert.equal(draws.length, 22);
    assert.equal(next.draws.length, 4);
    assert.deepEqual(
      draws.concat(next.draws).map((line) => line[0]),
      text.map((t) => t.innerText),
    );
    assert.equal(draws[1][1], 'center');
    assert.equal(draws[3][1], 'left');
    const lengths = text.map((t) => Array.from(t.innerText).length);
    const checksum = lengths.reduce((a, n) => (Math.imul(a, 16777619) ^ n) >>> 0, 0);
    assert.equal(result.layoutCheck, String(checksum));
    assert.equal(next.result.layoutCheck, String(checksum));
    assert.equal(
      result.characters,
      lengths.reduce((n, s) => n + s, 0),
    );
    assert.doesNotMatch(JSON.stringify(result), /旧雨|清风过河|Test, serif/);
  });
  test(host + ' rejects HTTP denials, overlays, unavailable fonts, missing blocks and blank output', () => {
    for (const [args, state] of [
      [{ status: 403 }, 'denied'],
      [{ status: 429 }, 'limited'],
      [{ status: 502 }, 'blocked'],
      [{ mask: true }, 'blocked'],
      [{ loaded: false }, 'fonts'],
      [{ hidden: true }, 'incomplete'],
      [{ blank: true }, 'incomplete'],
      [{ locked: true }, 'unavailable'],
      [{ extra: '未收录的内容' }, 'incomplete'],
      [{ access: false }, 'blocked'],
      [{ query: '?next=anything' }, 'blocked'],
      [{ chapter: 'Just a moment...' }, 'blocked'],
      [{ index: 4 }, 'oversized'],
    ]) {
      const { result } = probe(host, args);
      assert.equal(result.state, state, JSON.stringify(args));
      assert.equal(result.image, undefined);
    }
  });
}
test('text and raster fingerprints normalize whitespace and preserve page order', () => {
  const x = chapterFingerprint(200, '春暖花开'.repeat(50));
  assert.equal(x, chapterFingerprint(200, '春暖 花开\n'.repeat(50)));
  assert.notEqual(x, chapterFingerprint(200, '秋水微寒'.repeat(50)));
  assert.equal(chapterFingerprint(10, '简短公告'), undefined);
  assert.notEqual(
    chapterFingerprint(201, null, [{ crc: 1 }, { crc: 2 }]),
    chapterFingerprint(201, null, [{ crc: 2 }, { crc: 1 }]),
  );
});
