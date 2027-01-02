// Isolated browser regression on generated clips only. No normal Meridian
// workspace, external web page, browser profile or source credentials.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { out, report, withLab } from './client.mjs';

const { values } = parseArgs({
  options: {
    playwright: { type: 'string' },
    chromium: { type: 'string' },
    native: { type: 'boolean' },
  },
});
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright',
);
await mkdir(out, { recursive: true });
const label = values.native ? 'native' : 'mse';
const trace = { when: new Date().toISOString(), mode: label, played: [], passed: false };

await withLab(async ({ base }) => {
  const issues = [];
  const browser = await chromium.launch({
    executablePath: values.chromium || undefined,
    headless: true,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  });
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1360, height: 870 },
    acceptDownloads: false,
  });
  page.setDefaultTimeout(15000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const shot = async (file) =>
    page.screenshot({ path: join(out, label + '-' + file + '.png'), fullPage: true });
  let forced = false,
    dropNext = false;
  const stopped = new Set(),
    tickets = new Set();
  page.on('pageerror', (e) => issues.push('page error: ' + e.message.slice(0, 130)));
  page.on('console', (m) => {
    if (m.type() === 'error')
      console.warn(
        'console',
        m
          .text()
          .replace(/http\S+/g, '[local]')
          .slice(0, 180),
      );
  });
  page.on('response', async (res) => {
    const p = new URL(res.url()).pathname;
    if (p === '/api/stop' && res.status() === 204) stopped.add(res.request().postDataJSON().ticket);
    if (p === '/api/play' && res.ok()) {
      try {
        tickets.add((await res.json()).ticket);
      } catch {
        issues.push('missing play response');
      }
    }
  });
  await page.route('**/*', (route) => {
    const req = route.request(),
      u = new URL(req.url());
    if (u.origin !== base && u.protocol !== 'blob:') {
      issues.push('external request');
      return route.abort();
    }
    if (u.pathname.startsWith('/media/')) {
      if (
        u.search ||
        req.headers().authorization ||
        req.headers().cookie ||
        req.headers()['x-meridian-vod']
      ) {
        issues.push('credential on media');
      }
      if (dropNext && u.pathname.endsWith('.mp4')) {
        forced = true;
        dropNext = false;
        return route.fulfill({ status: 410, body: '' });
      }
    }
    return route.continue();
  });
  if (!values.native)
    await page.addInitScript(() => {
      const canPlay = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (mime) {
        return /mpegurl/i.test(mime) ? '' : canPlay.call(this, mime);
      };
    });
  const observe = async (i, wait = 0.45) => {
    await page.waitForFunction(
      ({ i, wait }) => {
        const v = document.querySelector('video');
        return (
          document
            .querySelector('.watch-heading h1')
            ?.textContent.replaceAll(' ', '')
            .includes('第' + i + '集') &&
          !!v &&
          v.videoWidth === 640 &&
          v.videoHeight === 360 &&
          v.currentTime > wait &&
          v.currentTime < 10.5 &&
          (v.webkitAudioDecodedByteCount || 0) > 0 &&
          !v.paused &&
          v.getVideoPlaybackQuality().totalVideoFrames > 2
        );
      },
      { i, wait },
    );
    const detail = await page
      .locator('video')
      .first()
      .evaluate((v) => ({
        time: v.currentTime,
        duration: v.duration,
        width: v.videoWidth,
        height: v.videoHeight,
        frames: v.getVideoPlaybackQuality().totalVideoFrames,
        dropped: v.getVideoPlaybackQuality().droppedVideoFrames,
        audioDecoded: v.webkitAudioDecodedByteCount,
        transport: v.currentSrc.startsWith('blob:') ? 'MSE' : 'native',
      }));
    trace.played.push({ index: i, ...detail });
    assert.ok(detail.duration > 9.65 && detail.duration < 10.5);
    console.log(i, 'frames', detail.frames, 'audio bytes', detail.audioDecoded, detail.transport);
  };
  const seek = async (seconds) => {
    await page
      .locator('video')
      .first()
      .evaluate((v, t) => {
        v.currentTime = t;
      }, seconds);
    await page.waitForFunction((t) => {
      const v = document.querySelector('video');
      return v && !v.seeking && v.currentTime > t + 0.1 && v.currentTime < t + 1.5;
    }, seconds);
  };
  const verifyWidth = async () =>
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'horizontal scroll',
    );
  try {
    await page.goto(base);
    await button('播放本集').waitFor();
    await verifyWidth();
    await button('抽检关键集').click();
    await page.waitForFunction(() =>
      document.querySelector('.vod-log')?.textContent.includes('3 项媒体可读'),
    );
    await shot('desktop');
    await button('播放本集').click();
    await observe(1);
    await page.getByText(/已换到线路 2/).waitFor();
    assert.equal(await button('自动连播').getAttribute('aria-pressed'), 'true');
    await seek(6);
    await seek(1.4);
    await button('暂停').click();
    await page.waitForFunction(() => document.querySelector('video')?.paused);
    await button('播放').click();
    await seek(9.25);
    await observe(2);
    await seek(6.5);
    await seek(1.4);
    await seek(9.2);
    await observe(3);
    await seek(5.1);
    await seek(1.2);
    await button('播放信息').click();
    await page.getByText('本机解码', { exact: true }).waitFor();
    await shot('player');
    await page.keyboard.press('Escape');
    await button('返回').click();
    await page.waitForFunction(
      () => document.querySelectorAll('.vod-grid button[data-state=frame]').length === 3,
    );
    await shot('results');
    // Capture only the diagnostics blob, never file inputs or media URLs.
    await page.evaluate(() => {
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (value) => {
        if (value instanceof Blob && value.type === 'application/json') {
          window.lastDiagnostic = value.text();
        }
        return create(value);
      };
    });
    await button('导出结果').click();
    const exported = await page.evaluate(() => window.lastDiagnostic);
    assert.equal(JSON.parse(exported).coverage.byStatus.frame, 3);
    assert.doesNotMatch(exported, /https?:|\/media\/|ticket|[a-f0-9]{32}/);
    await page.getByRole('button', { name: /第 1 集 · MP4/ }).click();
    dropNext = true;
    await button('播放本集').click();
    await observe(1);
    assert.ok(forced, 'expiry injection was not used');
    await button('返回').click();
    await button('标准影视源').click();
    await button('JSON 示例').click();
    await button('读取目录').click();
    await page.getByRole('button', { name: /待补片源/ }).click();
    assert.ok(await button('播放本集').isDisabled());
    await button('读取目录').waitFor();
    await page.getByRole('textbox').fill('https://127.0.0.1/rejected.mp4');
    await button('读取目录').click();
    await page.getByText('无法读取片源').waitFor();
    await button('聚合搜索').click();
    await button('搜索片库').click();
    const versions = page.locator('.vod-hit input');
    await versions.first().check();
    assert.ok(await versions.nth(2).isDisabled(), 'unrelated edition must remain isolated');
    await versions.nth(1).check();
    await shot('catalogues');
    await button('确认同版并合并').click();
    await page.locator('.vod-grid button').nth(2).click();
    await button('播放本集').click();
    await observe(3);
    await page.getByText(/已换到线路 2/).waitFor();
    await seek(9.25);
    await observe(4);
    await button('返回').click();
    await button('返回搜索结果').click();
    await button('单部作品').click();
    for (const [width, height] of [
      [390, 844],
      [320, 640],
      [834, 1024],
      [1280, 720],
    ]) {
      await page.setViewportSize({ width, height });
      await button('本机校准').click();
      await button('播放本集').waitFor();
      await verifyWidth();
      if (width === 390) await shot('mobile');
      await button('标准影视源').click();
      await verifyWidth();
    }
    await page.waitForTimeout(250);
    assert.ok(tickets.size >= 7);
    assert.equal(stopped.size, tickets.size, 'all tickets must be released');
    assert.deepEqual(issues, []);
    Object.assign(trace, {
      released: stopped.size,
      autoNext: true,
      searchAndMerge: true,
      transition3to4: true,
      seek: true,
      expiredRetry: forced,
      passed: true,
    });
    console.log(
      'PASS: real player, automatic transitions including 3 to 4 across libraries, seeking, decoded A/V, retry, gaps, small screens and session release',
    );
  } catch (error) {
    console.error('UI:', (await page.locator('body').innerText()).slice(0, 580), issues);
    await shot('error');
    throw error;
  } finally {
    await report(label + '-browser.json', trace);
    await browser.close();
  }
});
