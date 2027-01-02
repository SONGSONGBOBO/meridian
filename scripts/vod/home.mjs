// Workbench acceptance with retained personal state and changing sources.
// Networking to public catalogues is opt-in. The default runs on loopback.
import { isolated, save, evidence } from './fixtures.mjs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const { values: opt } = parseArgs({
  options: {
    server: { type: 'string' },
    chromium: { type: 'string' },
    playwright: { type: 'string' },
    online: { type: 'boolean' },
  },
});
assert.ok(opt.server);
const { chromium } = createRequire(import.meta.url)(
  opt.playwright ? resolve(opt.playwright) : 'playwright',
);
const label = opt.online ? 'collection-home' : 'home';
await isolated(opt.server, async ({ server, env, token, origin, catalog, add, restart }) => {
  const report = { when: new Date().toISOString(), passed: false, viewports: [] };
  const instance = await chromium.launch({
    headless: true,
    env,
    executablePath: opt.chromium,
    args: ['--disable-background-networking', '--disable-component-update', '--mute-audio'],
  });
  const page = await instance.newPage({ locale: 'zh-CN', viewport: { width: 1380, height: 920 } });
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const click = (name) => btn(name).click();
  const shot = (s) => page.screenshot({ path: join(evidence, label + '-' + s + '.png') });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.addInitScript((t) => localStorage.setItem('meridian.access_token', t), token);
  await page.route('**/*', (r) => {
    const u = new URL(r.request().url());
    if (u.protocol === 'blob:') return r.continue();
    if (u.origin !== server()) {
      errors.push('external request');
      return r.abort();
    }
    return r.continue();
  });
  page.setDefaultTimeout(16000);
  const go = async () => {
    await page.goto(server() + '/videos/online');
    await page.getByRole('heading', { name: '在线影视', exact: true }).waitFor();
  };
  async function width(w, h, name) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(180);
    const bad = await page.evaluate(() =>
      [...document.querySelectorAll('main,.online-films,[role=dialog],.film-personal,.cinema-detail')]
        .filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 2)
        .map((n) => [n.tagName, n.clientWidth, n.scrollWidth]),
    );
    await shot(name);
    assert.deepEqual(bad, []);
    report.viewports.push(w);
  }
  try {
    await go();
    await click('公开片库');
    const dialog = page.getByRole('dialog');
    await dialog.getByText('选择公开片库', { exact: true }).waitFor();
    const boxes = dialog.getByRole('checkbox');
    assert.equal(await boxes.count(), 6);
    await click('全选可添加项');
    await shot('choose');
    await width(360, 800, 'choose-small');
    await page.setViewportSize({ width: 1380, height: 920 });
    if (opt.online) {
      await click('添加到片库');
      await btn('完成').waitFor({ timeout: 165000 });
      const before = (await catalog()).sources.length;
      if (
        before < 6 &&
        (await btn('添加到片库').isEnabled()) &&
        !(await dialog.innerText()).includes('频繁')
      ) {
        report.retryMissing = 6 - before;
        await page.waitForTimeout(2000);
        await click('添加到片库');
        await btn('完成').waitFor({ timeout: 165000 });
      }
      await click('完成');
      const rows = (await catalog()).sources;
      report.counts = rows.map((x) => x.count);
      assert.equal(rows.length, 6);
      assert.ok(rows.every((s) => s.share === 'private' && s.collectionId));
      await page.locator('.film-feature img').waitFor({ timeout: 30000 });
      await page.locator('.cinema-poster img').first().waitFor({ timeout: 30000 });
      const genres = page.getByRole('group', { name: '影视分类' });
      await genres.getByRole('button', { name: /^电视剧/ }).click();
      await page.getByRole('button', { name: /^查看 吸血鬼，/ }).waitFor();
      assert.equal(await page.locator('.cinema-film').count(), 1);
      await genres.getByRole('button', { name: '全部', exact: true }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('.cinema-poster img')].filter((i) => i.naturalWidth > 0)
            .length >= 3,
        null,
        { timeout: 34000 },
      );
      await shot('desktop');
      await width(390, 848, 'mobile');
      await width(320, 724, 'small');
      await width(820, 1040, 'tablet');
      await width(1440, 990, 'wide');
      await page.getByRole('textbox', { name: '搜索在线影视' }).fill('Les Vampires');
      await click('搜索');
      await page.getByRole('button', { name: /^查看 吸血鬼，/ }).click();
      await btn('返回结果').waitFor();
      await btn('追剧').click();
      await btn('追剧中').waitFor();
      assert.equal(await page.locator('.cinema-episode-grid button').count(), 10);
      await page.locator('.cinema-detail-hero img').waitFor({ timeout: 24000 });
      await shot('serial');
      await click('返回结果');
      await click('追剧');
      await btn('打开记录 吸血鬼').waitFor();
      report.revisit = true;
    } else {
      await dialog.getByText('关闭', { exact: true }).click();
      const config = { kind: 'inline', name: '验收片库', lan: true, url: origin };
      const text = (extra = false) =>
        JSON.stringify({
          id: 'id-52',
          title: '归途',
          year: 2026,
          category: '国产剧',
          total: 4,
          episodes: [1, 3, 4, ...(extra ? [2] : [])].map((n) => ({
            number: n,
            url: n === 3 ? '/master.m3u8' : '/intro.mp4',
          })),
        });
      const source = await add(config, text());
      await click('刷新来源');
      await click('查看 归途，验收片库');
      await btn('返回结果').waitFor();
      await click('收藏');
      await btn('已收藏').waitFor();
      await click('追剧');
      await btn('追剧中').waitFor();
      await click('标为已看');
      await btn('标为未看').waitFor();
      await shot('watched');
      await page.locator('.cinema-episode-grid button').nth(2).click();
      await click('播放第 3 集');
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5);
      await page
        .locator('video')
        .first()
        .evaluate((v) => {
          v.currentTime = 4;
        });
      await page.waitForFunction(() => document.querySelector('video')?.currentTime > 4.25);
      await click('返回');
      await click('返回结果');
      await page.locator('.film-resume-list button').first().waitFor();
      await shot('continue');
      await click('收藏');
      await click('打开记录 归途');
      await page.getByRole('button', { name: /继续第 3 集/ }).waitFor();
      await btn('追剧中').waitFor();
      await click('返回结果');
      const { workspaceId } = await catalog();
      const update = await fetch(server() + '/api/vod/sources/' + source.id, {
        method: 'PUT',
        headers: {
          authorization: 'Bearer ' + token,
          'x-meridian-workspace': workspaceId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ version: source.version, config, text: text(true) }),
      });
      assert.ok(update.ok);
      await click('刷新来源');
      await page.locator('.film-nav button').nth(1).click();
      await page.getByText('新增第 2 集', { exact: true }).waitFor();
      await shot('new');
      await width(320, 760, 'updates-mobile');
      await width(390, 840, 'updates-phone');
      await page.setViewportSize({ width: 1380, height: 920 });
      await click('打开记录 归途');
      await page.getByRole('button', { name: /新增第 2 集 · 标为已读/ }).click();
      await page.getByRole('button', { name: /新增第 2 集 · 标为已读/ }).waitFor({ state: 'detached' });
      await click('返回结果');
      await click('检查更新');
      await page.getByText(/已检查，暂无新集/).waitFor();
      await click('管理来源');
      await page.locator('.cinema-health summary').first().click();
      await page.getByText(/实际出画 · 1\/1 成功/).waitFor();
      await shot('health');
      await restart();
      await go();
      await click('追剧');
      await click('打开记录 归途');
      await btn('返回结果').waitFor();
      assert.equal(await page.locator('.cinema-episode-grid button[data-watched=true]').count(), 1);
      assert.equal(await page.locator('.cinema-episode-grid button[data-new=true]').count(), 0);
      await click('返回结果');
      await click('移除记录 归途');
      await click('确认移除');
      await btn('打开记录 归途').waitFor({ state: 'detached' });
      const next = { kind: 'inline', name: '返回测试', lan: true, url: origin };
      await add(
        next,
        JSON.stringify({
          list: [
            { title: '远途', url: '/intro.mp4' },
            { title: '回家', url: '/intro.mp4' },
          ],
        }),
      );
      await go();
      const playMovie = async (title) => {
        await click('查看 ' + title + '，返回测试');
        await btn('返回结果').waitFor();
        await click('播放');
        await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.15);
      };
      await playMovie('远途');
      await page.reload();
      await playMovie('回家');
      await click('返回');
      await click('返回结果');
      await btn('查看 远途，返回测试').waitFor();
      await page.waitForTimeout(900);
      assert.equal(await page.locator('video').count(), 0);
      assert.equal(await btn('查看 回家，返回测试').isVisible(), true);
      Object.assign(report, {
        reloadDuringPlayback: true,
        gaps: true,
        watched: true,
        acknowledged: true,
        quality: true,
        resume: true,
        restart: true,
        forget: true,
      });
    }
    assert.deepEqual(errors, []);
    report.passed = true;
    console.log('PASS', label, report);
  } catch (e) {
    await shot('issue');
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      )
        .replace(/https?:\/\/\S+/g, '[origin]')
        .slice(-520),
      errors,
    );
    throw e;
  } finally {
    await save(label + '.json', report);
    await instance.close();
  }
});
