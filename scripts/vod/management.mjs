// Host edits, declarative import/export, cancellation and edition handling.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { isolated, evidence, save } from './fixtures.mjs';

const { values } = parseArgs({
  options: { server: { type: 'string' }, playwright: { type: 'string' }, chromium: { type: 'string' } },
});
assert.ok(values.server);
const { chromium } = createRequire(import.meta.url)(
  values.playwright ? resolve(values.playwright) : 'playwright',
);
await isolated(values.server, async ({ token, server, catalog, env, controls, origin, add }) => {
  const session = await chromium.launch({
    headless: true,
    env,
    executablePath: values.chromium || undefined,
    args: ['--disable-background-networking', '--disable-component-update', '--mute-audio'],
  });
  const page = await session.newPage({
    locale: 'zh-CN',
    viewport: { width: 1250, height: 880 },
    acceptDownloads: false,
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const shot = (name) =>
    page.screenshot({ path: join(evidence, 'management-' + name + '.png'), fullPage: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  page.setDefaultTimeout(10000);
  await page.addInitScript((token) => {
    localStorage.setItem('meridian.access_token', token);
    const original = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      if (blob instanceof Blob && blob.type === 'application/json') window.testBackup = blob.text();
      return original(blob);
    };
  }, token);
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== server() && url.protocol !== 'blob:') {
      errors.push('external browser request');
      return route.abort();
    }
    return route.continue();
  });
  try {
    await page.goto(server() + '/videos/online');
    await button('管理来源').click();
    await button('批量导入').click();
    const preset = {
      sources: [
        {
          name: '薄雾片库',
          list: [{ title: '雾中花', url: 'https://example.org/a.mp4' }],
          share: 'all',
          devices: ['viewer'],
        },
        { name: '拾影片单', kind: 'inline', text: '小路,https://example.org/b.mp4' },
        { name: '不支持脚本', api: 'csp_Local', type: 3 },
        { name: '不可信项目', endpoint: 'http://127.0.0.1:1234/internal' },
        { name: '拾影片单', kind: 'inline', text: '不应覆盖,https://example.org/other.mp4' },
        { name: '手动选择', endpoint: 'https://data.example.org/api.php/provide/vod/' },
      ],
    };
    await dialog.getByLabel('来源配置').fill(JSON.stringify(preset));
    await button('检查配置').click();
    const boxes = dialog.getByRole('checkbox');
    await boxes.first().waitFor();
    assert.equal(await boxes.count(), 6);
    assert.equal(await boxes.first().isChecked(), true);
    assert.equal(await boxes.last().isChecked(), false);
    for (const i of [2, 3, 4]) assert.ok(await boxes.nth(i).isDisabled());
    await shot('import');
    await button('导入选中项').click();
    await button('完成').click();
    await button('编辑 拾影片单').waitFor();
    const sources = (await catalog()).sources;
    assert.equal(sources.length, 2);
    assert.ok(sources.every((s) => s.share === 'private'));
    await button('导出配置').click();
    await button('确认导出').click();
    await dialog.getByText(/已导出 2 个来源/).waitFor();
    const saved = await page.evaluate(() => window.testBackup);
    assert.equal(JSON.parse(saved).sources.length, 2);
    assert.doesNotMatch(saved, /devices|viewer|cookie|"share"|不可信项目|手动选择/);
    await dialog.getByRole('button', { name: '关闭' }).last().click();
    await page.getByRole('switch', { name: '停用 拾影片单' }).click();
    await page.getByRole('switch', { name: '启用 拾影片单' }).waitFor();
    await button('编辑 薄雾片库').click();
    await dialog.getByLabel('来源名称').fill('自用片单');
    await dialog.getByLabel(/优先级/).fill('5');
    await dialog.getByLabel('片单内容').fill('新片,https://example.org/file.mp4');
    await button('保存来源').click();
    await button('编辑 自用片单').waitFor();
    const changed = (await catalog()).sources;
    assert.equal(changed[0].priority, 5);
    assert.ok(!changed[1].enabled);
    await button('移除 拾影片单').click();
    await button('确认移除').click();
    await button('编辑 拾影片单').waitFor({ state: 'detached' });
    assert.equal((await catalog()).sources.length, 1);
    await button('返回片库').click();
    await button('查看 新片，自用片单').waitFor();
    await add({ kind: 'xml', name: '慢片库', url: origin + '/b', lan: true });
    await button('刷新来源').click();
    await button('慢片库').waitFor();
    controls.delayed = 1800;
    const box = page.getByRole('textbox', { name: '搜索在线影视' });
    await box.fill('山海');
    await button('搜索').click();
    await button('停止').click();
    await box.fill('新片');
    await button('自用片单').click();
    await button('查看 新片，自用片单').waitFor();
    await page.waitForTimeout(2100);
    assert.equal(await page.getByText('山海来信', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    await save('management.json', {
      passed: true,
      when: new Date().toISOString(),
      added: 2,
      blocked: 3,
      remoteUnselected: 1,
      noInheritedGrants: true,
      export: true,
      updated: true,
      disabled: true,
      removed: true,
      abortedStaleSearch: true,
    });
    console.log(
      'PASS: batch preview, private import, export, edit, disable, remove and search cancellation',
    );
  } catch (e) {
    console.error((await page.locator('body').innerText()).slice(-450), errors);
    await shot('error');
    throw e;
  } finally {
    await session.close();
  }
});
