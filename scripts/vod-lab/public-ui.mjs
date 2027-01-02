// Optional smoke: public catalogue only for Hongguo & Bilibili, and a
// complete in-player run of MDN's flower video. No account/profile or secrets.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { out, report, withLab } from './client.mjs';

const { values } = parseArgs({
  options: { public: { type: 'boolean' }, playwright: { type: 'string' }, chromium: { type: 'string' } },
});
if (!values.public) throw Error('This optional smoke requires --public');
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright',
);
const result = { date: new Date().toISOString(), passed: false };
await mkdir(out, { recursive: true });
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
    viewport: { width: 1280, height: 900 },
    acceptDownloads: false,
  });
  const issues = [];
  let standard = false;
  page.setDefaultTimeout(50000);
  page.on('pageerror', (err) => issues.push(err.name));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.protocol !== 'blob:' && url.origin !== base) {
      issues.push('external client request');
      return route.abort();
    }
    if (url.pathname.startsWith('/media/') && !standard) {
      issues.push('unexpected media');
      return route.abort();
    }
    return route.continue();
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const screenshot = (key) => page.screenshot({ path: join(out, key + '.png'), fullPage: true });
  const analyse = async (kind, name) => {
    await button(kind).click();
    await button('读取目录').click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await button('抽检关键集').click();
    await page.waitForFunction(
      () =>
        document.querySelector('.vod-log')?.innerText?.startsWith('检测第') &&
        !document.querySelector('.vod-log').innerText.includes(' · '),
      null,
      { timeout: 120000 },
    );
    return page.locator('.vod-log').innerText();
  };
  try {
    await page.goto(base);
    result.hongguo = await analyse('红果短剧', '我的女孩');
    await page.locator('.vod-grid button').nth(3).click();
    assert.equal(await button('播放本集').isEnabled(), false);
    await screenshot('hongguo');
    await button('下一页').click();
    await button('下一页').click();
    assert.equal(await page.locator('.vod-grid button').last().innerText(), '83');
    await page.locator('.vod-grid button').last().click();
    assert.ok(await button('播放本集').isDisabled());
    result.bili = await analyse('B 站番剧', '葬送的芙莉莲');
    await page.locator('.vod-grid button').nth(3).click();
    result.bili4 = await page.locator('.vod-phase').innerText();
    if (result.bili4 === '短于正片') assert.ok(await button('播放片段').isEnabled());
    await screenshot('bili');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await screenshot('bili-mobile');
    await page.setViewportSize({ width: 1280, height: 875 });
    standard = true;
    await button('标准影视源').click();
    await button('读取目录').click();
    await button('播放本集').click();
    const video = page.locator('video').first();
    await page.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && v.currentTime > 0.3 && v.videoWidth > 0 && v.duration > 4;
    });
    await video.evaluate((v) => {
      v.currentTime = 2.25;
    });
    await page.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && !v.seeking && v.currentTime > 2.5 && v.currentTime < 4;
    });
    await video.evaluate((v) => {
      v.currentTime = 0;
    });
    await page.waitForFunction(() => document.querySelector('video')?.ended);
    result.flower = await video.evaluate((v) => ({
      width: v.videoWidth,
      height: v.videoHeight,
      at: v.currentTime,
      duration: v.duration,
      ended: v.ended,
      frames: v.getVideoPlaybackQuality().totalVideoFrames,
      dropped: v.getVideoPlaybackQuality().droppedVideoFrames,
      audioDecodedBytes: v.webkitAudioDecodedByteCount,
      seek: true,
    }));
    assert.ok(result.flower.frames >= 50);
    await button('返回').click();
    assert.ok(await page.getByText('已到片尾', { exact: true }).isVisible());
    assert.deepEqual(issues, []);
    result.passed = true;
    console.log(result);
  } catch (err) {
    console.log('State:', (await page.locator('body').innerText()).slice(-380), issues);
    await screenshot('online-error');
    throw err;
  } finally {
    await report('public-ui.json', result);
    await browser.close();
  }
});
