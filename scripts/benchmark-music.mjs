// Optional end-to-end benchmark against a music-enabled Meridian server.
// Only ephemeral files under .scratch are created. No user library or external provider is involved.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const count = Number(process.argv[3] || 5000);
assert.ok(
  process.argv[2] && Number.isInteger(count) && count >= 500 && count <= 100000,
  'node scripts/benchmark-music.mjs <meridian-server 路径> [500–100000] [playwright-core 路径]',
);
const binary = fs.realpathSync(process.argv[2]);
const scratch = path.join(root, '.scratch');
fs.mkdirSync(scratch, { recursive: true });
const parent = fs.realpathSync(scratch);
const folder = fs.mkdtempSync(path.join(parent, 'music-bench-'));
const share = path.join(folder, 'share'),
  data = path.join(folder, 'data'),
  albums = path.join(share, 'bench');
const report = path.join(parent, path.basename(folder) + '.json');
const stats = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const p = (f) => +v[Math.ceil(f * v.length) - 1].toFixed(3);
  return { n: v.length, p50: p(0.5), p95: p(0.95), max: p(1) };
};
const silence = Buffer.alloc(16044);
silence.write('RIFF');
silence.writeUInt32LE(16036, 4);
silence.write('WAVEfmt ', 8);
silence.writeUInt32LE(16, 16);
silence.writeUInt16LE(1, 20);
silence.writeUInt16LE(1, 22);
silence.writeUInt32LE(8000, 24);
silence.writeUInt32LE(16000, 28);
silence.writeUInt16LE(2, 32);
silence.writeUInt16LE(16, 34);
silence.write('data', 36);
silence.writeUInt32LE(16000, 40);
const tags = [
  '晴山',
  '海岸',
  '日光',
  '夜色',
  '木星',
  '林间',
  '蓝调',
  '晨风',
  '高原',
  '河谷',
  '回声',
  '雾岛',
  '夜雨',
  '奇点',
  '航线',
  '空白',
  '远山',
  '落叶',
  '归途',
];
const out = {
  count,
  binary,
  platform: process.platform,
  at: new Date().toISOString(),
  format: 'generated silent mono PCM, 8 kHz, 1s, hardlinked in groups of 250',
};
// The next animation frame is an approximation of presentation. It is kept
// separate from both the interactive DOM result and the HTTP-only numbers.
async function benchmarkBrowser(url, modulePath) {
  const { chromium } = createRequire(import.meta.url)(path.resolve(modulePath));
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.MERIDIAN_CHROMIUM_CHANNEL || 'chrome',
    args: ['--mute-audio', '--disable-background-networking'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route(/^https?:/, (route) =>
      route
        .request()
        .url()
        .startsWith(url + '/')
        ? route.continue()
        : route.abort(),
    );
    await page.addInitScript(() => {
      document.addEventListener(
        'input',
        (ev) => {
          if (!ev.target.matches('.mu-search input')) return;
          const start = performance.now();
          const previous = document.querySelector('.mu-search-status');
          window.found = new Promise((resolve) => {
            const watcher = new MutationObserver(() => {
              const status = document.querySelector('.mu-search-status');
              if (!status || status === previous || !status.textContent.includes('已查 1/1')) return;
              const hit = !!document.querySelector('.mu-table .mu-row-main');
              const dom = performance.now() - start;
              watcher.disconnect();
              clearTimeout(watchdog);
              requestAnimationFrame(() => resolve({ hit, dom, frame: performance.now() - start }));
            });
            watcher.observe(document.querySelector('.mu-scroll'), {
              childList: true,
              subtree: true,
              characterData: true,
            });
            const watchdog = setTimeout(() => {
              watcher.disconnect();
              resolve(null);
            }, 8000);
          });
        },
        true,
      );
      const play = HTMLMediaElement.prototype.play;
      let started;
      document.addEventListener(
        'click',
        (ev) => {
          if (!ev.target.closest('.mu-row-main')) return;
          const start = performance.now();
          window.playing = new Promise((resolve) => {
            const watchdog = setTimeout(() => resolve(null), 8000);
            started = () => {
              clearTimeout(watchdog);
              resolve(performance.now() - start);
            };
          });
        },
        true,
      );
      HTMLMediaElement.prototype.play = function (...args) {
        if (started) {
          this.addEventListener('playing', started, { once: true });
          started = undefined;
        }
        return play.apply(this, args);
      };
    });
    await page.goto(url + '/music');
    await page.locator('.mu-row-main').first().waitFor();
    const navigationToLibraryMs = await page.evaluate(() => performance.now());
    const samples = [];
    // Alternate songs so every warm trial is an actual media selection.
    for (let i = 0; i < 25; i++) {
      await page
        .locator('.mu-row-main')
        .nth(i % 2)
        .click();
      const latency = await page.evaluate(() => window.playing);
      assert.ok(Number.isFinite(latency), 'missing playing event');
      samples.push(latency);
    }
    const ui = {
      version: browser.version(),
      navigationToLibraryMs: +navigationToLibraryMs.toFixed(1),
      firstPlayMs: +samples[0].toFixed(2),
      clickToPlaying: stats(samples.slice(1)),
      search: {},
    };
    const field = page.locator('.mu-search input');
    // Keep the initial page transition separate from steady-state input samples.
    await field.fill('河谷');
    const first = await page.evaluate(() => window.found);
    assert.ok(first, 'missing first result');
    ui.firstSearch = { inputToResult: +first.dom.toFixed(2), inputToNextFrame: +first.frame.toFixed(2) };
    for (const [kind, terms] of Object.entries({
      single: ['海', '山', '岛', '验'],
      double: ['夜色', '晨风', '归途', '单独'],
      long: ['合成艺人33', '单独试验', '合成艺人17'],
      miss: ['虚构曲目', '陌', '虚构'],
    })) {
      const results = [];
      for (let round = 0; round < 8; round++) {
        for (const term of terms) {
          await field.fill(term);
          const row = await page.evaluate(() => window.found);
          assert.ok(row, 'search did not complete for ' + term);
          assert.equal(row.hit, kind !== 'miss', term);
          results.push(row);
        }
      }
      ui.search[kind] = {
        terms,
        inputToResult: stats(results.map((r) => r.dom)),
        inputToNextFrame: stats(results.map((r) => r.frame)),
      };
    }
    assert.deepEqual(errors, []);
    return ui;
  } finally {
    await browser.close();
  }
}
let child;
try {
  const start = performance.now();
  let album, primary;
  for (let i = 0; i < count; i++) {
    if (i % 250 === 0) {
      album = path.join(albums, '专辑-' + String(i / 250).padStart(4, '0'));
      fs.mkdirSync(album, { recursive: true });
    }
    const file = path.join(
      album,
      '合成艺人' +
        (i % 41) +
        ' - ' +
        (i === count - 1 ? '单独试验' : tags[i % tags.length] + tags[Math.floor(i / 17) % tags.length]) +
        String(i).padStart(6, '0') +
        '.wav',
    );
    if (i % 250 === 0) {
      primary = file;
      fs.writeFileSync(file, silence);
    } else fs.linkSync(primary, file);
  }
  out.setupMs = +(performance.now() - start).toFixed(1);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MERIDIAN_')));
  env.MERIDIAN_DISABLE_LEGACY_IMPORT = '1';
  child = spawn(binary, ['--port', '0', '--host', '127.0.0.1', '--root', share, '--data-dir', data], {
    windowsHide: true,
    env,
  });
  child.stderr.on('data', () => {});
  const address = await new Promise((resolve, reject) => {
    let text = '';
    const t = setTimeout(() => reject(new Error('server did not start')), 30000);
    child.on('error', reject);
    child.once('close', () => {
      clearTimeout(t);
      reject(new Error('server exited'));
    });
    child.stdout.on('data', (buf) => {
      text += buf;
      const m = text.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) {
        clearTimeout(t);
        resolve(m[0]);
      }
    });
  });
  const sys = await (await fetch(address + '/api/system')).json();
  async function api(endpoint, body) {
    const result = await fetch(
      address + '/api/music/' + endpoint,
      body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Meridian-Workspace': sys.workspaceId },
            body: JSON.stringify(body),
          }
        : {},
    );
    assert.equal(result.status, 200, endpoint);
    return result.json();
  }
  async function scan(command, body) {
    const start = performance.now();
    await api(command, body);
    let first;
    let last = -10000;
    for (;;) {
      const info = await api('library'),
        ms = performance.now() - start;
      if (!first && info.collection.count) first = ms;
      if (ms - last > 15000) {
        console.log('已扫描', info.scan.scanned, '已收录', info.collection.count);
        last = ms;
      }
      if (!info.scan.running) {
        if (info.scan.error || info.collection.count !== count)
          console.error('unexpected scan summary', info, await api('library'));
        assert.equal(info.scan.error, null);
        assert.equal(info.collection.count, count);
        return { ms: +ms.toFixed(1), firstNonemptyPollMs: +first.toFixed(1), ...info.scan };
      }
      assert.ok(ms < 1800000, 'index timeout');
      await wait(300);
    }
  }
  out.build = await scan('folders', { path: 'bench' });
  out.revisit = await scan('scan', { cancel: false });
  assert.equal(out.revisit.updated, 0);
  out.queries = {};
  for (const [name, terms] of Object.entries({
    page: [''],
    single: ['岛', '山', '陌', '验'],
    double: ['海岸', '归途', '虚构', '单独', '夜色', '晨风'],
    long: ['合成艺人33', '晴山海岸', '单独试验', '林间夜色', '虚构曲目'],
    albums: ['#albums'],
    artists: ['#artists'],
  })) {
    const times = [];
    for (let i = -2; i < Math.max(25, terms.length * 8); i++) {
      const q = terms[(i + terms.length * 2) % terms.length];
      const expr = q.startsWith('#') ? 'group=' + q.slice(1) : 'q=' + encodeURIComponent(q);
      const t = performance.now(),
        page = await api('tracks?limit=48&' + expr);
      if (i >= 0) times.push(performance.now() - t);
      assert.ok(page.items.length <= 48);
      if (q === '单独试验' || q === '验') assert.equal(page.items.length, 1);
      if (q === '虚构曲目' || q === '虚构' || q === '陌') assert.equal(page.items.length, 0);
      if (q === '') assert.equal(page.items.length, 48);
    }
    out.queries[name] = { terms, ...stats(times) };
  }
  const song = (await api('tracks?limit=1')).items[0];
  const params = new URLSearchParams({ w: sys.workspaceId, id: song.id, v: song.version, source: 'host' });
  const reads = [];
  for (let i = 0; i < 25; i++) {
    const t = performance.now(),
      r = await fetch(address + '/api/music/media?' + params, { headers: { Range: 'bytes=0-1023' } });
    const bytes = await r.arrayBuffer();
    reads.push(performance.now() - t);
    assert.equal(r.status, 206);
    assert.equal(bytes.byteLength, 1024);
  }
  out.firstKiB = stats(reads);
  if (process.argv[4]) out.ui = await benchmarkBrowser(address, process.argv[4]);
  out.storeBytes = fs
    .readdirSync(data)
    .filter((f) => fs.statSync(path.join(data, f)).isFile())
    .reduce((n, f) => n + fs.statSync(path.join(data, f)).size, 0);
  fs.writeFileSync(report, JSON.stringify(out, null, 2) + '\n');
  console.log(report, JSON.stringify(out));
} finally {
  if (child && child.exitCode === null && child.pid) {
    const done = once(child, 'exit');
    child.kill();
    await done;
  }
  const own = fs.realpathSync(folder);
  assert.ok(
    own === folder && path.dirname(own) === parent && /^music-bench-[a-zA-Z0-9_-]{6}$/.test(path.basename(own)),
  );
  fs.rmSync(own, { recursive: true, force: false, maxRetries: 4, retryDelay: 250 });
}
