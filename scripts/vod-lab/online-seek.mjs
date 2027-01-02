// Bounded video-only test. In the disposable browser replace the master
// with its *existing* video rendition. No audio requests or A/V claims.
// Observe startup, a seek and a rendition change in the actual WatchPlayer.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { report, withLab } from './client.mjs';

const { values } = parseArgs({
  options: { public: { type: 'boolean' }, playwright: { type: 'string' }, chromium: { type: 'string' } },
});
if (!values.public) throw Error('Opt in to video-only testing with --public');
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright',
);
const result = {
  when: new Date().toISOString(),
  sample: 'ep779775',
  scope: 'video rendition only, capped request count, no external audio',
  frames: [],
  passed: false,
};

await withLab(async ({ base }) => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: values.chromium,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  });
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1280, height: 860 },
    acceptDownloads: false,
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const allow = new Set();
  const issues = [];
  let count = 0;
  page.setDefaultTimeout(36000);
  await page.addInitScript(() => {
    const original = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (m) {
      return /mpegurl/i.test(m) ? '' : original.call(this, m);
    };
  });
  page.on('pageerror', () => issues.push('page error'));
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.protocol === 'blob:') return route.continue();
    if (u.origin !== base || u.search || u.hash) {
      issues.push('unexpected outbound URL');
      return route.abort();
    }
    if (!u.pathname.startsWith('/media/')) return route.continue();
    if (u.pathname.endsWith('/0.m3u8')) {
      const response = await route.fetch({ maxRedirects: 0 });
      const master = await response.text();
      const leaf = master.trim().split('\n').at(-1);
      if (!master.includes('TYPE=AUDIO') || !/^\d+\.m3u8$/.test(leaf)) return route.abort();
      const list = await route.fetch({ url: new URL(leaf, u).href, maxRedirects: 0 });
      const body = await list.text();
      if (!body.includes('#EXT-X-ENDLIST') || body.includes('AUDIO')) return route.abort();
      for (const match of body.matchAll(/\b(\d+\.m4s)\b/g)) allow.add(new URL(match[1], u).href);
      return route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', body });
    }
    if (!allow.has(u.href)) {
      issues.push('non-video fragment');
      return route.abort();
    }
    if (++count > 18) return route.abort();
    return route.continue();
  });
  try {
    await page.goto(base);
    await button('B 站番剧').click();
    await button('第 1 集').click();
    await button('读取目录').click();
    await button('播放本集').click();
    const take = async (height, position) => {
      await page.waitForFunction(
        ({ height, position }) => {
          const v = document.querySelector('video');
          return (
            v &&
            v.videoHeight === height &&
            v.currentTime > position &&
            v.currentTime < position + 12 &&
            !v.paused &&
            !v.seeking &&
            v.getVideoPlaybackQuality().totalVideoFrames > 2
          );
        },
        { height, position },
      );
      const details = await page.locator('video').evaluate((v) => ({
        position: v.currentTime,
        duration: v.duration,
        width: v.videoWidth,
        height: v.videoHeight,
        frames: v.getVideoPlaybackQuality().totalVideoFrames,
        decodedAudioBytes: v.webkitAudioDecodedByteCount || 0,
      }));
      assert.equal(details.decodedAudioBytes, 0);
      result.frames.push(details);
      console.log('public video only', details);
    };
    await take(480, 0.1);
    await page.locator('video').evaluate((v) => {
      v.currentTime = 1045;
    });
    await take(480, 1045.1);
    await page.getByLabel('清晰度', { exact: true }).selectOption('360');
    await take(360, 1045);
    await button('返回').click();
    assert.deepEqual(issues, []);
    result.passed = true;
  } catch (e) {
    console.warn('UI', (await page.locator('body').innerText()).slice(-350), issues);
    throw e;
  } finally {
    await report('public-video-seek.json', result);
    await browser.close();
  }
});
