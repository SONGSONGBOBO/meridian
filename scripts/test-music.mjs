// Optional Chromium acceptance test. Uses a new loopback-only workspace, two
// temporary authorized catalogue fixtures, and a generated silent PCM file.
// node scripts/test-music.mjs <path to server> [path to playwright-core] [--stress]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const require = createRequire(import.meta.url);
assert.ok(process.argv[2], 'Provide a Meridian server built with music, downloads and books.');
const exe = fs.realpathSync(process.argv[2]);
const { chromium } = require(
  process.argv[3] && process.argv[3] !== '--stress' ? path.resolve(process.argv[3]) : 'playwright-core',
);
const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = path.join(root, '.scratch');
fs.mkdirSync(scratch, { recursive: true });
const parent = fs.realpathSync(scratch);
const tmp = fs.mkdtempSync(path.join(parent, 'music-accept-'));
const share = path.join(tmp, 'share'),
  data = path.join(tmp, 'data');
fs.mkdirSync(path.join(share, 'songs'), { recursive: true });
const wave = Buffer.alloc(44 + 120 * 16000);
wave.write('RIFF');
wave.writeUInt32LE(wave.length - 8, 4);
wave.write('WAVEfmt ', 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(8000, 24);
wave.writeUInt32LE(16000, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write('data', 36);
wave.writeUInt32LE(wave.length - 44, 40);
fs.writeFileSync(path.join(share, 'songs', '本地样本.wav'), wave);
fs.writeFileSync(path.join(share, 'songs', '本地样本.lrc'), '[00:00]起点\n[00:05]同步位置');
const fixture = http.createServer((req, res) => {
  const p = req.url;
  if (p === '/a.json' || p === '/b.json') {
    const first = p === '/a.json';
    res.setHeader('Content-Type', 'application/json');
    setTimeout(
      () =>
        res.end(
          JSON.stringify({
            tracks: [
              {
                id: 'online',
                title: '联调样本',
                artist: '合成',
                album: 'Test',
                duration: 120,
                recording: 'same',
                stream: 'silent.wav',
                download: first ? 'silent.wav' : '',
                quality: 'WAV',
                section: '新歌',
              },
              { id: 'separate', title: '其他录音', stream: 'silent.wav' },
            ],
          }),
        ),
      first ? 40 : 580,
    );
    return;
  }
  if (p !== '/silent.wav') {
    res.writeHead(404).end();
    return;
  }
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Accept-Ranges', 'bytes');
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (range) {
    const start = Number(range[1]),
      end = range[2] ? Math.min(Number(range[2]), wave.length - 1) : wave.length - 1;
    if (start > end) {
      res.writeHead(416).end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + wave.length,
      'Content-Length': end - start + 1,
    });
    res.end(wave.subarray(start, end + 1));
    return;
  }
  res.writeHead(200, { 'Content-Length': wave.length });
  res.end(wave);
});
let server, browser;
try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const endpoint = 'http://127.0.0.1:' + fixture.address().port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MERIDIAN_')));
  server = spawn(exe, ['--host', '127.0.0.1', '--root', share, '--data-dir', data, '--port', '0'], {
    windowsHide: true,
    env: { ...env, MERIDIAN_DISABLE_LEGACY_IMPORT: '1' },
  });
  server.stderr.resume();
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server start timed out')), 30000);
    let output = '';
    server.stdout.on('data', (buf) => {
      output += buf;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    server.once('error', reject);
    server.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Server exited before startup'));
    });
  });
  const system = await (await fetch(url + '/api/system')).json();
  let reading;
  if (process.argv.includes('--stress')) {
    const sample = await fetch(url + '/api/books?name=' + encodeURIComponent('播放联调样本.txt'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Meridian-Workspace': system.workspaceId },
      body: '第一章　播放测试\n同一个播放器在翻页时仍保持播放。\n\n第二章　返回书架\n检查当前歌曲和进度。',
    });
    assert.ok(sample.ok, 'could not import the temporary reader fixture');
    reading = await sample.json();
  }
  const call = async (p, body) => {
    const r = await fetch(
      url + '/api/music/' + p,
      body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Meridian-Workspace': system.workspaceId },
            body: JSON.stringify(body),
          }
        : {},
    );
    assert.equal(r.status, 200, p);
    return r.json();
  };
  await call('folders', { path: 'songs' });
  for (const name of ['a', 'b'])
    await call('sources', {
      name,
      kind: 'catalog',
      endpoint: endpoint + '/' + name + '.json',
      enabled: true,
      shared: true,
      aggregate: true,
      downloads: true,
      priority: name === 'a' ? 1 : 0,
    });
  for (let i = 0; i < 100 && (await call('library')).scan.running; i++) await wait(100);
  assert.equal((await call('library')).collection.count, 1);
  browser = await chromium.launch({
    headless: true,
    channel: process.env.MERIDIAN_CHROMIUM_CHANNEL || 'chrome',
    args: ['--mute-audio', '--disable-background-networking'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const errors = [],
    requests = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.route(/^https?:/, (r) =>
    r
      .request()
      .url()
      .startsWith(url + '/')
      ? r.continue()
      : r.abort(),
  );
  await page.addInitScript(() => {
    const Feed = window.EventSource;
    window.EventSource = class extends Feed {
      constructor(...args) {
        super(...args);
        window.currentFeed = this;
      }
    };
    const play = HTMLMediaElement.prototype.play;
    window.started = [];
    window.interruptions = [];
    HTMLMediaElement.prototype.play = function (...args) {
      if (!this.isConnected && !window.started.includes(this)) {
        window.started.push(this);
        for (const ev of ['error', 'pause', 'emptied', 'abort'])
          this.addEventListener(ev, () => window.interruptions.push(ev));
      }
      return play.apply(this, args);
    };
  });
  const click = (s) => page.locator(s).first().click();
  const text = (p, label) => p.getByText(label, { exact: true }).filter({ visible: true }).first();
  const sound = () =>
    page.evaluate(() => ({
      time: window.started[0]?.currentTime,
      playing: !window.started[0]?.paused,
      count: window.started.length,
      breaks: window.interruptions,
      y: document.querySelector('.mu-play')?.getBoundingClientRect().y,
    }));
  page.setDefaultTimeout(15000);
  await page.goto(url);
  await page.getByText('songs', { exact: true }).first().waitFor();
  assert.ok(!requests.some((p) => p.startsWith('/api/music/') || p.includes('MusicPage-')));
  await click('aside a[href="/music"]');
  await click('.mu-row-main');
  await page.waitForFunction(() => window.started[0]?.currentTime > 0);
  await click('.mu-tools [aria-label="歌词"]');
  await text(page, '同步位置').click();
  await page.waitForFunction(() => window.started[0]?.currentTime >= 5);
  await click('.mu-tools [aria-label="歌词"]');
  const before = await sound();
  await page.locator('.mu-search input').fill('联调样本');
  const firstHit = page.getByRole('button', { name: '播放 联调样本', exact: true });
  await firstHit.waitFor();
  await firstHit.focus();
  await firstHit.evaluate((el) => (window.firstHit = el));
  await page.waitForFunction(() => document.querySelector('.mu-row small')?.textContent.includes('2 个来源'));
  assert.ok(
    await page
      .locator('.mu-row-main')
      .first()
      .evaluate((el) => el === document.activeElement && el === window.firstHit),
  );
  await click('.mu-row [title="更多操作"]');
  await click('.mu-drawer [aria-label="下载 a 版本"]');
  await text(page, '下载到主机').click();
  await page.waitForFunction(() => document.querySelector('.mu-job')?.innerText.includes('已保存到主机'));
  const [job] = await call('jobs');
  assert.equal(job.state, 'done');
  assert.deepEqual(fs.readFileSync(path.join(share, job.path)), wave);
  const after = await sound();
  assert.equal(before.y, after.y);
  assert.ok(after.playing && after.time > before.time);
  assert.deepEqual(after.breaks, []);
  assert.equal(after.count, 1);
  let stress;
  if (process.argv.includes('--stress')) {
    const visibleQueue = async () => {
      await click('.mu-tools [aria-label="播放队列"]');
      await page.waitForSelector('.mu-queue-song');
      const titles = await page.locator('.mu-queue-song').allTextContents();
      await click('.mu-tools [aria-label="播放队列"]');
      return titles;
    };
    const queue = await visibleQueue();
    const media = await page.evaluate(() => {
      const audio = window.started[0];
      audio.addEventListener('seeking', () => window.interruptions.push('seeking'));
      audio.addEventListener('loadstart', () => window.interruptions.push('loadstart'));
      const { x, y } = document.querySelector('.mu-play').getBoundingClientRect();
      return { src: audio.currentSrc, x, y, time: audio.currentTime };
    });
    const origins = (await call('library')).sources;
    const station = (name) => origins.find((s) => s.name === name).id;
    let switches = 0;
    let maxShift = 0;
    const step = async (action) => {
      await action();
      ++switches;
      const frame = await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => {
              const { x, y } = document.querySelector('.mu-play').getBoundingClientRect();
              resolve({ x, y, src: window.started[0].currentSrc, playing: !window.started[0].paused });
            }),
          ),
      );
      assert.equal(frame.src, media.src);
      assert.ok(frame.playing);
      maxShift = Math.max(maxShift, Math.abs(frame.x - media.x), Math.abs(frame.y - media.y));
    };
    const switchTab = (name) => step(() => text(page.locator('.mu-tabs'), name).click());
    const scope = (value) => step(() => page.locator('[aria-label="搜索范围"]').selectOption(value));
    const section = (name) => step(() => text(page.locator('.mu-scroll'), name).click());
    for (let i = 0; i < 10; i++) {
      await switchTab('发现');
      await scope(station('a'));
      await scope(station('b'));
      await scope('host');
      await scope('all');
      await switchTab('音乐库');
      await section('专辑');
      await section('艺人');
      await section('收藏');
      await switchTab('下载');
    }
    assert.equal(switches, 100);
    assert.equal(maxShift, 0);
    assert.deepEqual(await visibleQueue(), queue);
    const result = await sound();
    assert.equal(result.count, 1);
    assert.ok(result.playing && result.time > media.time);
    assert.deepEqual(result.breaks, []);
    stress = {
      switches,
      maxShift,
      elapsedPlayback: result.time - media.time,
      interruptions: result.breaks,
      queueUnchanged: true,
    };
  }
  // A muted preview should not interrupt the queue. If it becomes audible
  // later, yield audio focus and resume only after that element ends normally.
  await page.evaluate(async () => {
    const preview = document.createElement('video');
    preview.id = 'music-test-preview';
    preview.muted = true;
    preview.playsInline = true;
    preview.hidden = true;
    preview.src = window.started[0].currentSrc;
    document.body.append(preview);
    await preview.play();
  });
  await page.waitForFunction(() => document.getElementById('music-test-preview').currentTime > 0.15);
  assert.ok((await sound()).playing);
  await page.evaluate(() => {
    document.getElementById('music-test-preview').muted = false;
  });
  await page.waitForFunction(() => window.started[0].paused);
  await page.evaluate(() => {
    const preview = document.getElementById('music-test-preview');
    preview.currentTime = preview.duration - 0.25;
  });
  await page.waitForFunction(
    () => document.getElementById('music-test-preview').ended && !window.started[0].paused,
  );
  await page.evaluate(() => document.getElementById('music-test-preview').remove());
  await click('aside a[href="/books"]');
  await page.waitForURL(url + '/books');
  await page.locator('.mu-dock-main').waitFor();
  if (reading) {
    const atBook = await sound();
    await click('a[href^="/books/' + reading.id + '"]');
    const back = page.locator('[aria-label="返回书架"]').first();
    await back.waitFor();
    await page.getByText('同一个播放器在翻页时仍保持播放。', { exact: false }).first().waitFor();
    assert.equal(await page.locator('.mu-dock').count(), 0);
    await page.keyboard.press('ArrowRight');
    await back.click();
    await page.locator('.mu-dock-main').waitFor();
    const afterBook = await sound();
    assert.equal(afterBook.count, atBook.count);
    assert.ok(afterBook.playing && afterBook.time > atBook.time);
    assert.deepEqual(afterBook.breaks, atBook.breaks);
    stress.readerUninterrupted = true;
  }
  await click('.mu-dock-main');
  await page.waitForURL(url + '/music');
  await page.waitForSelector('.mu-play');
  assert.equal((await sound()).count, 1);
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  phone.on('pageerror', (e) => errors.push(e.message));
  await phone.goto(url + '/music');
  await phone.waitForSelector('.mu-add');
  await page.bringToFront();
  await click('.mu-tools [aria-label="播放设置"]');
  await page.waitForSelector('.mu-tools [aria-label="播放设置"][aria-pressed="true"]');
  await text(page, '在其他设备继续').click();
  const code = (await page.locator('.mu-code b').textContent()).replaceAll(' ', '');
  await phone.bringToFront();
  await phone.locator('.mu-add').click();
  await text(phone, '接收播放').click();
  await phone.locator('.mu-drawer input').fill(code);
  await text(phone, '读取歌曲').click();
  await phone.locator('.mu-summary').waitFor();
  assert.ok((await sound()).playing);
  await text(phone, '在这台设备播放').click();
  await phone.waitForSelector('.mu-dock [aria-label="暂停"]');
  await page.waitForFunction(() => window.started[0].paused);
  await phone.locator('.mu-dock-main').click();
  await phone.waitForSelector('.mu-expanded');
  await phone.goBack();
  await phone.waitForSelector('.mu-expanded', { state: 'detached' });
  assert.equal(new URL(phone.url()).pathname, '/music');
  await phone.waitForSelector('.mu-dock [aria-label="暂停"]');
  await phone.goForward();
  await phone.waitForSelector('.mu-expanded');
  assert.ok(Number(await phone.locator('[aria-label="播放进度"]').inputValue()) >= 5);
  await phone.close();

  // Distinguish an interruption in transport from an explicit revocation.
  await page.bringToFront();
  await page.locator('input[aria-label="选择音频"]').setInputFiles({
    name: '设备样本.wav',
    mimeType: 'audio/wav',
    buffer: wave,
  });
  await page.waitForFunction(() =>
    window.started.some((audio) => audio.src.startsWith('blob:') && !audio.paused && audio.currentTime > 0.1),
  );
  const position = await page.evaluate(() => {
    window.localSample = window.started.find((audio) => audio.src.startsWith('blob:') && !audio.paused);
    return window.localSample.currentTime;
  });
  let connection = 'loss';
  await page.route(/\/api\/system(?:\?|$)/, (route) => {
    if (connection === 'loss') return route.abort('failed');
    if (connection === 'restore') return route.continue();
    return route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: '{"code":"unauthorized","message":"revoked"}',
    });
  });
  const interrupt = () => page.evaluate(() => window.currentFeed.dispatchEvent(new Event('error')));
  await interrupt();
  await page.waitForSelector('.mu-disconnected');
  assert.equal(await page.locator('.app-shell').count(), 0);
  assert.ok((await page.locator('.mu-disconnected').innerText()).includes('设备样本'));
  await page.waitForFunction(
    (start) => !window.localSample.paused && window.localSample.currentTime > start + 0.3,
    position,
  );
  connection = 'restore';
  await text(page, '重新连接').click();
  await page.waitForSelector('.mu-root');
  assert.ok(await page.evaluate(() => !window.localSample.paused));
  connection = 'revoked';
  await interrupt();
  await page.waitForFunction(() => !document.querySelector('.mu-root') && window.localSample.paused);
  assert.equal(await page.locator('.mu-disconnected,.mu-dock').count(), 0);
  assert.ok(!(await page.locator('body').innerText()).includes('设备样本'));
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      before,
      after,
      stress,
      verified: [
        'lazy',
        'play',
        'lyrics',
        'fanout',
        'focus',
        'download',
        'books',
        'handoff',
        'mobileBack',
        'audioFocus',
        'outage',
        'restore',
        'revoke',
      ],
    }),
  );
} finally {
  if (browser) await browser.close();
  fixture.closeAllConnections();
  fixture.close();
  if (server && server.exitCode === null && server.pid) {
    const done = once(server, 'exit');
    server.kill();
    await done;
  }
  const own = fs.realpathSync(tmp);
  assert.ok(
    own === tmp && path.dirname(own) === parent && /^music-accept-[a-zA-Z0-9_-]{6}$/.test(path.basename(own)),
  );
  fs.rmSync(own, { recursive: true, force: false, maxRetries: 4, retryDelay: 250 });
}
