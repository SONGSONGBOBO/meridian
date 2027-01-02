#!/usr/bin/env node
// Optional end-to-end regression for a packaged videos build. The two HTTP
// listeners only serve temporary test data over loopback. No external feed,
// installed browser profile, existing Meridian workspace or audio is used.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({ options: {
  server: { type: 'string' }, playwright: { type: 'string' }, chromium: { type: 'string' },
  ffmpeg: { type: 'string', default: 'ffmpeg' }, mse: { type: 'boolean' },
} });
if (!options.server) throw new Error('Supply --server <release executable> and optionally --playwright <module> --chromium <browser>');
const { chromium } = createRequire(import.meta.url)(options.playwright ? resolve(options.playwright) : 'playwright');
const parent = await realpath(tmpdir());
const base = await mkdtemp(join(parent, 'meridian-tv-test-'));
const secret = randomUUID();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MERIDIAN_|WEBVIEW2_)/i.test(key)));
Object.assign(env, { MERIDIAN_TOKEN: secret, MERIDIAN_DISABLE_LEGACY_IMPORT: '1' });

let browser, child, epoch;
const seen = new Set();
const issues = [];
const origin = createServer(async (req, res) => {
  const path = req.url.split('?')[0].slice(1);
  if (req.headers.authorization || req.headers.cookie || req.headers['x-meridian-token'] ||
      req.headers['x-meridian-workspace'] || req.url.includes(secret)) issues.push('origin received client credentials');
  seen.add(path);
  res.setHeader('Cache-Control', 'no-store');
  if (path === 'live.m3u8') {
    // Short rolling input makes the remuxer publish one fragment at a time.
    // A finite VOD fixture alone cannot exercise this HLS startup failure.
    epoch ??= Date.now();
    const start = Math.min(48, Math.floor((Date.now() - epoch) / 1000));
    const parts = Array.from({ length: 7 }, (_, n) => '#EXTINF:1,\np' + (start + n) + '.ts\n').join('');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    return res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:' + start + '\n' + parts);
  }
  if (/^p\d{1,2}\.ts$/.test(path)) {
    const bytes = await readFile(join(base, path)).catch(() => null);
    if (bytes) { res.setHeader('Content-Type', 'video/mp2t'); return res.end(bytes); }
  }
  res.writeHead(404).end();
});

try {
  execFileSync(options.ffmpeg, [
    '-nostdin', '-v', 'error', '-filter_threads', '1', '-f', 'lavfi',
    '-i', 'testsrc2=size=480x270:rate=25:duration=55', '-an', '-threads', '2',
    '-c:v', 'libx264', '-g', '25', '-sc_threshold', '0', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
    '-hls_segment_filename', 'p%d.ts', 'fixture.m3u8',
  ], { cwd: base, env, timeout: 60_000, windowsHide: true });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const provider = 'http://127.0.0.1:' + origin.address().port;
  if (options.ffmpeg !== 'ffmpeg') env.MERIDIAN_FFMPEG = resolve(options.ffmpeg);
  child = spawn(resolve(options.server), [
    '--root', join(base, 'share'), '--data-dir', join(base, 'db'), '--host', '127.0.0.1', '--port', '0',
  ], { cwd: base, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  let startupError;
  child.on('error', e => { startupError = e; });
  child.stdout.on('data', data => { text = (text + data).slice(-4096); });
  for (let i = 0; i < 160 && !text.includes('http://127.0.0.1:'); i++) {
    if (startupError) throw startupError;
    assert.equal(child.exitCode, null, 'packaged server exited early');
    await wait(125);
  }
  const url = text.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url, 'server did not report a loopback listener');
  let workspace;
  async function api(endpoint, body) {
    const response = await fetch(url + '/api/live/' + endpoint, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json',
        ...(workspace ? { 'x-meridian-workspace': workspace } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(response.ok, endpoint + ' returned ' + response.status);
    return response.json();
  }
  const initial = await api('catalog');
  workspace = initial.workspaceId;
  assert.ok(initial.admin && initial.ffmpeg && workspace, 'requires a videos build and local FFmpeg');
  await api('sources', { kind: 'list', name: '合成线路', lan: true,
    text: '回环测试,' + provider + '/absent.m3u8\n回环测试,' + provider + '/live.m3u8' });
  browser = await chromium.launch({ headless: true, env,
    ...(options.chromium ? { executablePath: resolve(options.chromium) } : {}),
    args: ['--disable-background-networking', '--disable-component-update', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage({ locale: 'zh-CN', acceptDownloads: false });
  page.setDefaultTimeout(20_000);
  await page.route('**/*', route => {
    const request = route.request();
    const resource = new URL(request.url());
    if (resource.origin !== url && resource.protocol !== 'blob:') {
      issues.push('unexpected outbound request');
      return route.abort();
    }
    if (resource.pathname.startsWith('/api/live/stream/') && (resource.search || request.headers().authorization)) {
      issues.push('long-lived token on media');
    }
    return route.continue();
  });
  // The generated token belongs solely to the isolated test origin.
  await page.addInitScript(({ token, forceMse }) => {
    localStorage.setItem('meridian.access_token', token);
    if (!forceMse) return;
    const original = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function(type) {
      return /mpegurl/i.test(type) ? '' : original.call(this, type);
    };
  }, { token: secret, forceMse: options.mse });
  page.on('pageerror', () => issues.push('unhandled page error'));
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(url + '/live', { waitUntil: 'domcontentloaded' });
  await button('01 回环测试').click();
  const video = page.locator('video').first();
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return v && v.videoWidth === 480 && !v.paused && v.currentTime > 0.25;
  });
  assert.ok(seen.has('absent.m3u8') && seen.has('live.m3u8'), 'backup line was not selected');
  await button('时移').click();
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return v?.videoWidth === 480 && v.currentTime > 4 && v.seekable.length && v.seekable.end(0) > 4;
  }, null, { timeout: 45_000 });
  const before = await video.evaluate(v => v.currentTime);
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(time => document.querySelector('video').currentTime < time - 1, before);
  await button('直播点').click({ force: true });
  await page.waitForFunction(time => document.querySelector('video').currentTime > time - 1, before);
  const frames = await video.evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames);
  assert.ok(frames > 1);
  const stopped = page.waitForResponse(r => r.url() === url + '/api/live/stop' && r.status() === 200);
  await button('停止').click({ force: true });
  await stopped;
  assert.deepEqual(issues, []);
  console.log('PASS: fallback, real frames, live window, rewind, return, release and credential isolation');
} finally {
  await browser?.close().catch(() => {});
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([once(child, 'exit').catch(() => {}), wait(1800)]);
  }
  origin.closeAllConnections();
  origin.close();
  const own = await realpath(base);
  if (dirname(own) === parent && own === base && basename(own).startsWith('meridian-tv-test-')) {
    await rm(own, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}
