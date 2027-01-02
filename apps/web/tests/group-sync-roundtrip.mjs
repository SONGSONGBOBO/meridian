// Launched by the ignored group_sync integration test. Only the web assets
// and Tauri bridge are supplied here. All HTTP, events, grants and storage
// belong to the three temporary Rust listeners.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const [home, peer, phone] = process.argv.slice(2);
for (const origin of [home, peer, phone]) assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(process.env.MERIDIAN_FIXTURE_MEMBER);
const root = fileURLToPath(new URL('..', import.meta.url));
process.env.MERIDIAN_PACKAGE_FEATURES = 'files,videos,music,books';
const built = await build({ root, logLevel: 'error', build: { write: false } });
const assets = new Map(
  [built]
    .flat()
    .flatMap((o) => o.output)
    .map((f) => ['/' + f.fileName, f.code ?? f.source]),
);
const types = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const errors = [];
const pages = [];
const button = (view, name) => view.getByRole('button', { name, exact: true });
const tab = (page, name) => button(page.getByRole('navigation', { name: '数据同步' }), name);
const dialog = (page) => page.getByRole('dialog');
const row = (page, name) => page.locator('.gs-row').filter({ hasText: name }).first();
const close = (page) => dialog(page).waitFor({ state: 'hidden' });
const action = async (page, name, click) => {
  const done = page.waitForResponse(
    (r) => r.url().endsWith('/api/sync/command') && r.request().postDataJSON()?.action === name,
  );
  await click();
  const response = await done;
  if (!response.ok()) throw Error(name + ' failed ' + response.status());
  return response;
};
const out = process.env.MERIDIAN_FIXTURE_SCREENSHOTS;
async function screenshot(page, label) {
  if (!out) return;
  await mkdir(out, { recursive: true });
  await page.locator('[data-sonner-toast]').first().waitFor({ state: 'detached', timeout: 9000 });
  await page.screenshot({ path: join(out, label + '.png') });
}
async function start(origin, desktop) {
  const context = await browser.newContext({
    viewport: desktop ? { width: 1280, height: 800 } : { width: 390, height: 844 },
  });
  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.origin !== origin) return route.abort();
    if (req.isNavigationRequest())
      return route.fulfill({ body: assets.get('/index.html'), contentType: 'text/html' });
    if (assets.has(u.pathname))
      return route.fulfill({ body: assets.get(u.pathname), contentType: types[u.pathname.split('.').pop()] });
    if (u.pathname.startsWith('/api/')) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(18000);
  page.on('pageerror', (error) => errors.push(error.name));
  await page.addInitScript(
    ({ desktop, token }) => {
      if (desktop)
        window.__TAURI_INTERNALS__ = {
          invoke: async (key) => {
            if (key === 'get_runtime') return { apiBase: '', token, desktop: true };
            if (key === 'get_network_share_state') return { enabled: true, urls: [] };
            return [];
          },
        };
      else localStorage.setItem('meridian.access_token', token);
    },
    { desktop, token: desktop ? 'loopback-secret' : process.env.MERIDIAN_FIXTURE_MEMBER },
  );
  pages.push(page);
  await page.goto(origin + '/groups/sync', { waitUntil: 'domcontentloaded' });
  await button(page, '组内来源').waitFor();
  return page;
}
try {
  const one = await start(home, true);
  const two = await start(peer, true);
  await tab(one, '配对与权限').click();
  await button(one, '生成配对码').click();
  await action(one, 'issue', () => button(dialog(one), '生成同步配对码').click());
  const code = await dialog(one).locator('input').inputValue();
  assert.ok(code.startsWith('ms1.'));
  await one.keyboard.press('Escape');
  await close(one);
  await tab(two, '配对与权限').click();
  await button(two, '输入配对码').click();
  await dialog(two).locator('input').fill(code);
  await action(two, 'accept', () => button(dialog(two), '确认配对').click());
  await close(two);
  await button(one, '设置权限').click();
  await dialog(one).getByRole('switch', { name: '下载副本' }).click();
  await action(one, 'policy', () => button(dialog(one), '保存权限').click());
  await close(one);
  await tab(one, '公共列表').click();
  await button(one, '新建列表').click();
  const title = '周末一起看';
  await dialog(one).getByLabel('列表名称').fill(title);
  await dialog(one).locator('textarea').fill('海上的日出\n月球背面');
  await action(one, 'listSave', () => button(dialog(one), '保存列表').click());
  await close(one);
  await button(row(one, title), '发布').click();
  await dialog(one)
    .getByRole('radio', { name: /^可复制/ })
    .check();
  await action(one, 'publish', () => button(dialog(one), '发布来源').click());
  await close(one);
  await tab(one, '组内来源').click();
  await row(one, title).waitFor();
  await screenshot(one, 'host');
  await tab(two, '组内来源').click();
  await action(two, 'sync', () => button(two, '立即同步').click());
  await button(row(two, title), '订阅来源').click();
  await action(two, 'subscribe', () => button(dialog(two), '订阅来源').click());
  await close(two);
  await tab(two, '公共列表').click();
  await button(row(two, title), '编辑列表').click();
  assert.equal(await dialog(two).locator('textarea').inputValue(), '海上的日出\n月球背面');
  await two.keyboard.press('Escape');
  await close(two);
  const mobile = await start(phone, false);
  await button(mobile, '展开列表').click();
  await mobile.getByText('月球背面', { exact: true }).waitFor();
  await screenshot(mobile, 'phone');
  for (const p of pages)
    assert.ok(!(await p.evaluate((code) => JSON.stringify(localStorage).includes(code), code)));
  assert.deepEqual(errors, []);
  console.log('PASS independent workspaces, actual pairing, approval, publishing, import and member reading');
} catch (err) {
  for (const p of pages) {
    const labels = await p
      .getByRole('button')
      .allTextContents()
      .catch(() => []);
    console.error(
      'visible actions',
      labels
        .join(' ')
        .replace(/ms1\.\S+/g, '')
        .slice(-300),
    );
  }
  throw err;
} finally {
  await browser.close();
}

// Optionally exercise Media3 with the same paired device and Rust host.
if (process.env.MERIDIAN_GROUP_TV_CHECK === '1') {
  const { isolated } = await import('../../../scripts/vod/fixtures.mjs');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  await isolated(null, async ({ origin }) => {
    const headers = { authorization: 'Bearer loopback-secret', 'content-type': 'application/json' };
    const workspace = await (await fetch(home + '/api/vod/sources', { headers })).json();
    const response = await fetch(home + '/api/vod/sources', {
      method: 'POST',
      headers: { ...headers, 'x-meridian-workspace': workspace.workspaceId },
      body: JSON.stringify({
        config: { kind: 'inline', name: '两个终端', lan: true, url: origin, share: 'all' },
        text: JSON.stringify({
          id: 'ocean',
          title: '海风',
          total: 4,
          year: 2026,
          category: '国产剧',
          episodes: [
            { number: 1, url: '/intro.mp4' },
            {
              number: 3,
              lines: [
                { name: '失效项', url: '/missing.mp4' },
                { name: '备用线路', url: '/intro.mp4?session=fixture_secret' },
              ],
            },
            { number: 4, url: '/master.m3u8' },
          ],
        }),
      }),
    });
    assert.ok(response.ok, 'test movie setup failed');
    const android = join(root, '../android-tv');
    const windows = process.platform === 'win32';
    const gradle = process.env.MERIDIAN_TEST_GRADLE || join(android, windows ? 'gradlew.bat' : 'gradlew');
    const tv = spawn(
      windows ? 'powershell.exe' : gradle,
      windows
        ? [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "& $env:MERIDIAN_TEST_GRADLE :app:testDebugUnitTest --tests '*VodTest.pairedServerRoundtrip' --console=plain; exit $LASTEXITCODE",
          ]
        : [':app:testDebugUnitTest', '--tests', '*VodTest.pairedServerRoundtrip', '--console=plain'],
      {
        cwd: android,
        windowsHide: true,
        stdio: 'inherit',
        env: {
          ...process.env,
          MERIDIAN_TEST_GRADLE: gradle,
          MERIDIAN_VOD_FIXTURE: phone,
          MERIDIAN_VOD_TV_KEY: process.env.MERIDIAN_FIXTURE_MEMBER,
        },
      },
    );
    assert.equal((await once(tv, 'exit'))[0], 0, 'Android TV VOD integration');
    console.log('PASS Android TV fallback MP4, HLS, episode and playback state');
  });
}
