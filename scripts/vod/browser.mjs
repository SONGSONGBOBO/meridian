import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { isolated, evidence, save } from './fixtures.mjs';
const { values } = parseArgs({
  options: {
    server: { type: 'string' },
    playwright: { type: 'string' },
    chromium: { type: 'string' },
    mse: { type: 'boolean' },
    public: { type: 'boolean' },
    examples: { type: 'string' },
  },
});
if (!values.server) throw Error('Use --server <meridian-server executable with videos>');
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright',
);
const label = values.examples ? 'examples' : values.public ? 'public' : values.mse ? 'mse' : 'native';
await isolated(
  values.server,
  async ({ token, server, add, catalog, origin, restart, env, controls }) => {
    const session = await chromium.launch({
      headless: true,
      env,
      executablePath: values.chromium || undefined,
      args: [
        '--no-first-run',
        '--disable-background-networking',
        '--disable-component-update',
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio',
      ],
    });
    const page = await session.newPage({
      locale: 'zh-CN',
      viewport: { width: 1370, height: 920 },
      acceptDownloads: false,
    });
    page.setDefaultTimeout(13000);
    const btn = (name) => page.getByRole('button', { name, exact: true });
    const heading = (name) => page.getByRole('heading', { name, exact: true });
    const shot = (name) =>
      page.screenshot({ path: join(evidence, label + '-' + name + '.png'), fullPage: true });
    const waitSearch = async () => {
      await btn('停止').waitFor({ state: 'hidden' });
    };
    const issues = [];
    const report = { when: new Date().toISOString(), label, passed: false, observed: [] };
    let breakOne = false,
      forced = 0;
    page.on('pageerror', (e) => issues.push(e.message.replace(/https?:\/\/\S+/g, '...').slice(0, 120)));
    await page.addInitScript(
      ({ token, mse }) => {
        localStorage.setItem('meridian.access_token', token);
        if (mse) {
          const original = HTMLMediaElement.prototype.canPlayType;
          HTMLMediaElement.prototype.canPlayType = function (type) {
            return /mpegurl/i.test(type) ? '' : original.call(this, type);
          };
        }
      },
      { token, mse: !!values.mse },
    );
    await page.route('**/*', (route) => {
      const request = route.request();
      const link = new URL(request.url());
      if (link.protocol === 'blob:') return route.continue();
      if (link.origin !== server()) {
        issues.push('outbound browser request');
        return route.abort();
      }
      if (link.pathname.startsWith('/api/vod/stream/')) {
        if (
          link.search ||
          request.headers().authorization ||
          request.headers()['x-meridian-workspace'] ||
          request.headers().cookie
        )
          issues.push('credentials on stream');
        if (breakOne && link.pathname.endsWith('.mp4')) {
          forced++;
          breakOne = false;
          return route.fulfill({ status: 410, body: '' });
        }
      }
      return route.continue();
    });
    async function width() {
      const details = await page.evaluate(() =>
        [...document.querySelectorAll('main,.online-films,[role=dialog]')]
          .filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 2)
          .map((n) => [n.tagName, n.clientWidth, n.scrollWidth]),
      );
      assert.deepEqual(details, [], 'overflow: ' + JSON.stringify(details));
    }
    async function open() {
      await page.goto(server() + '/videos', { waitUntil: 'domcontentloaded' });
      await page.getByRole('link', { name: '在线影视' }).click();
      await heading('在线影视').waitFor();
    }
    async function episode(n) {
      const target = page.locator('.cinema-episode-grid button').nth(n - 1);
      await target.click();
      assert.equal(await target.getAttribute('aria-pressed'), 'true');
    }
    async function observe(n, minimum = 0.25) {
      await page.waitForFunction(
        ({ n, minimum }) => {
          const v = document.querySelector('video');
          return (
            v &&
            document.querySelector('.watch-heading h1').textContent.includes('第' + n + '集') &&
            v.videoWidth === 640 &&
            v.currentTime > minimum &&
            !v.paused &&
            v.getVideoPlaybackQuality().totalVideoFrames > 1 &&
            v.webkitAudioDecodedByteCount > 0
          );
        },
        { n, minimum },
      );
      const stats = await page
        .locator('video')
        .first()
        .evaluate((v) => ({
          width: v.videoWidth,
          height: v.videoHeight,
          time: v.currentTime,
          frames: v.getVideoPlaybackQuality().totalVideoFrames,
          audio: v.webkitAudioDecodedByteCount,
          transport: v.currentSrc.startsWith('blob:') ? 'mse' : 'native',
        }));
      report.observed.push({ n, ...stats });
      console.log(label, 'episode', n, stats.frames, 'frames', stats.transport);
    }
    const seek = (seconds) =>
      page
        .locator('video')
        .first()
        .evaluate((v, t) => {
          v.currentTime = t;
        }, seconds);
    try {
      await open();
      await heading('添加你的第一个影视源').waitFor();
      await shot('empty');
      if (values.examples) {
        await btn('管理来源').click();
        await btn('批量导入').click();
        const modal = page.getByRole('dialog');
        await modal.locator('input[type=file]').setInputFiles(resolve(values.examples));
        await modal.getByText('已选 2 / 2').waitFor();
        await btn('导入选中项').click();
        await btn('完成').click();
        await btn('编辑 自然短片选').waitFor();
        assert.equal((await catalog()).sources.length, 2);
        await btn('返回片库').click();
        await page.getByRole('textbox', { name: '搜索在线影视' }).fill('自然短片');
        await btn('搜索').click();
        await btn('查看 花朵，自然短片选').waitFor();
        const film = btn('查看 从月球南极看地球与太阳，2 个来源');
        await film.waitFor();
        await film.locator('img').waitFor({ timeout: 20000 });
        await shot('results');
        await film.click();
        await modal.getByRole('checkbox').nth(1).check();
        await btn('确认同版并合并').click();
        await page.getByText('3 条线路').waitFor();
        await page.locator('.cinema-detail-hero img').waitFor({ timeout: 20000 });
        await shot('detail');
        for (const [line, width] of [
          ['自然短片选 · 720p', 1280],
          ['自然短片选 · 360p', 640],
          ['天文高清选 · 1080p', 1920],
        ]) {
          await btn(line).click();
          const play = (await btn('从头播放').count()) ? btn('从头播放') : btn('播放');
          await play.click();
          await page.waitForFunction(
            (w) => {
              const v = document.querySelector('video');
              return (
                v &&
                v.videoWidth === w &&
                v.currentTime > 0.4 &&
                v.getVideoPlaybackQuality().totalVideoFrames > 2
              );
            },
            width,
            { timeout: 40000 },
          );
          await seek(65);
          await page.waitForFunction(
            () => {
              const v = document.querySelector('video');
              return v && v.currentTime > 65.25 && !v.seeking && !v.paused;
            },
            null,
            { timeout: 30000 },
          );
          const sample = await page
            .locator('video')
            .first()
            .evaluate((v) => ({
              width: v.videoWidth,
              height: v.videoHeight,
              duration: v.duration,
              frames: v.getVideoPlaybackQuality().totalVideoFrames,
              time: v.currentTime,
            }));
          assert.equal(sample.width, width);
          assert.ok(Math.abs(sample.duration - 120) < 1);
          report.observed.push(sample);
          if (width === 1280) await shot('player');
          await btn('返回').click();
          await btn('返回结果').waitFor();
        }
        assert.deepEqual(issues, []);
        Object.assign(report, { passed: true, merged: true, sources: 2, search: true, poster: true });
        console.log(
          'PASS: optional example catalogues, server poster, merged silent MP4s and seeks',
          report.observed,
        );
        return;
      }
      if (values.public) {
        await btn('使用 MDN 样片').click();
        await btn('检查目录').click();
        await page.getByText('识别到 1 部作品', { exact: true }).waitFor();
        await btn('保存来源').click();
        await btn('查看 花朵，MDN 样片').click();
        await btn('播放').click();
        await page.waitForFunction(() => document.querySelector('video')?.ended, null, {
          timeout: 50000,
        });
        const stats = await page
          .locator('video')
          .first()
          .evaluate((v) => ({
            width: v.videoWidth,
            height: v.videoHeight,
            duration: v.duration,
            frames: v.getVideoPlaybackQuality().totalVideoFrames,
            audio: v.webkitAudioDecodedByteCount,
          }));
        assert.ok(stats.width === 960 && stats.frames > 5 && stats.audio > 0);
        report.observed.push(stats);
        await btn('返回').click();
        await page
          .getByText(/已出画/)
          .first()
          .waitFor();
        assert.deepEqual(issues, []);
        report.passed = true;
        console.log('PASS: real public MP4', stats);
        return;
      }
      await btn('添加影视源').click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'CMS · JSON' }).click();
      await dialog.getByLabel('来源名称').fill('长河影库');
      await dialog.getByLabel('接口地址').fill(origin + '/a');
      await dialog.getByText('网络与媒体域名').click();
      await dialog.getByLabel('允许指定内网 IP 和端口').check();
      await btn('检查目录').click();
      await page.getByText('接口响应正常').waitFor();
      assert.equal((await catalog()).sources.length, 0);
      await shot('editor');
      await btn('保存来源').click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByText('长河影库', { exact: true }).first().waitFor();
      for (const [name, path, kind] of [
        ['群山片库', 'b', 'xml'],
        ['远方影视', 'c', 'cms'],
        ['纪实订阅', 'subscribe', 'subscription'],
      ]) {
        await add({ name, kind, url: origin + '/' + path, lan: true, share: 'private' });
      }
      const before = await catalog();
      await restart();
      const after = await catalog();
      assert.notEqual(before.workspaceId, after.workspaceId);
      assert.deepEqual(
        before.sources.map((s) => s.id),
        after.sources.map((s) => s.id),
      );
      report.persisted = after.sources.length;
      await open();
      await btn('查看 晨昏之间，纪实订阅').waitFor();
      const field = page.getByRole('textbox', { name: '搜索在线影视' });
      controls.delayed = 700;
      controls.down = true;
      await field.fill('山海');
      await btn('搜索').click();
      await page.getByText('山海来信', { exact: true }).first().waitFor();
      await waitSearch();
      await btn('重试').first().waitFor();
      await shot('partial');
      controls.down = false;
      controls.delayed = 0;
      await btn('重试').first().click();
      await btn('查看 山海来信，3 个来源').waitFor();
      await btn('下一页').first().click();
      await btn('查看 山海来信 番外，长河影库').waitFor();
      await width();
      await shot('results');
      await btn('查看 山海来信，3 个来源').click();
      const picks = dialog.getByRole('checkbox');
      assert.equal(await picks.count(), 3);
      await picks.nth(1).check();
      assert.equal(await picks.nth(2).isDisabled(), true);
      await shot('versions');
      await btn('确认同版并合并').click();
      await btn('抽检关键集').waitFor();
      await btn('抽检关键集').click();
      await page.getByText(/项媒体可读/).waitFor();
      await episode(2);
      assert.ok(await btn('播放第 2 集').isDisabled());
      await episode(3);
      await btn('检测本集').click();
      await page.getByText(/已自动换到/).waitFor();
      assert.equal(await btn('群山片库 · 备用').getAttribute('aria-pressed'), 'true');
      await btn('逐集检测').click();
      await page.getByText(/3 项媒体可读，1 项缺少线路/).waitFor();
      assert.equal(await page.locator('.cinema-episode-grid button[data-result="read"]').count(), 3);
      assert.equal(await page.locator('.cinema-episode-grid button[data-result="missing"]').count(), 1);
      await width();
      await shot('detail');
      breakOne = true;
      await btn('播放第 3 集').click();
      await observe(3);
      assert.equal(forced, 1);
      await seek(4);
      await observe(3, 4.2);
      await shot('player');
      await btn('返回').click();
      await btn('继续第 3 集 · 0:04')
        .waitFor({ timeout: 2000 })
        .catch(() => {});
      await page.getByRole('button', { name: /继续第 3 集/ }).click();
      await observe(3, 4);
      await seek(9.35);
      await observe(4);
      await page.goBack();
      await btn('返回结果').click();
      await btn('查看 山海来信，3 个来源').waitFor();
      await btn('管理来源').click();
      await btn('编辑 纪实订阅').waitFor();
      await shot('manage');
      controls.failSubscription = true;
      await btn('更新 纪实订阅').click();
      await page
        .getByText(/更新失败|无法连接片源|暂时不可用/)
        .first()
        .waitFor();
      assert.ok((await catalog()).sources.find((s) => s.name === '纪实订阅').failedRefresh);
      await btn('返回片库').click();
      await field.fill('晨昏');
      await btn('搜索').click();
      await btn('查看 晨昏之间，纪实订阅').waitFor();
      await waitSearch();
      await field.fill('山海');
      await btn('搜索').click();
      await btn('查看 山海来信，3 个来源').waitFor();
      for (const [w, h] of [
        [390, 844],
        [320, 660],
        [820, 1040],
      ]) {
        await page.setViewportSize({ width: w, height: h });
        await width();
        if (w === 390) await shot('mobile');
      }
      assert.ok(!page.url().includes('山海'));
      assert.deepEqual(issues, []);
      assert.deepEqual(controls.leaks, []);
      Object.assign(report, {
        passed: true,
        merged: true,
        refreshFailureRetained: true,
        expiredRetry: forced,
        autoNext: true,
        mismatchedEditionBlocked: true,
        partialRetry: true,
        checkedPage: true,
      });
      console.log(
        'PASS: persisted source, aggregation, isolated failure, paging, version selection, gap, fallback, resume, next and refresh retention',
      );
    } catch (e) {
      console.error(
        'UI:',
        (await page.locator('body').innerText()).replace(/https?:\/\/\S+/g, '[origin]').slice(-650),
        issues,
      );
      await shot('error');
      throw e;
    } finally {
      await save(label + '.json', report);
      await session.close();
    }
  },
);
