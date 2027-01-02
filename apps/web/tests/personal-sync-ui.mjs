// Optional integration test with Playwright. Bundle the real Web workspace in
// memory and intercept every request. Uses two disposable browser contexts.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
process.env.MERIDIAN_PACKAGE_FEATURES = 'files,books,videos,music';
const output = await build({ root, logLevel: 'error', build: { write: false, emptyOutDir: false } });
const assets = new Map(
  [output]
    .flat()
    .flatMap((o) => o.output)
    .map((x) => ['/' + x.fileName, x.code ?? x.source]),
);
const types = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };
const origin = 'http://meridian.test';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: true,
});
const failures = [];
const records = new Map();
const writes = [];
let revision = 0;

const book = {
  id: 'fixture-book',
  title: '测试书架',
  originalName: 'private.epub',
  format: 'epub',
  author: '作者',
  section: 2,
  sections: 3,
  fraction: 0.55,
  currentTitle: '设备公用章节',
  readAt: 987654321,
  groupId: null,
  size: 1000,
  addedAt: 100,
  online: null,
};
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function device(ordinal, width, theme) {
  const context = await browser.newContext({
    viewport: { width, height: 780 },
    colorScheme: theme,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => failures.push(e.message));
  const token = 'fixture-only-' + ordinal;
  let owner = {
    name: '小梅',
    profileId: '1'.repeat(32),
    spaceId: 'a'.repeat(32),
    bindingId: String(ordinal).repeat(32),
  };
  await page.addInitScript((token) => {
    localStorage.setItem('meridian.access_token', token);
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.onopen?.());
      }
      close() {}
    };
  }, token);
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest())
      return route.fulfill({ body: assets.get('/index.html'), contentType: 'text/html' });
    if (assets.has(path))
      return route.fulfill({ body: assets.get(path), contentType: types[path.split('.').at(-1)] });
    if (!path.startsWith('/api/')) return route.abort();
    const send = (json, status = 200) => route.fulfill({ json, status });
    if (path === '/api/system')
      return send({
        workspaceId: 'work',
        localAccess: false,
        shareRoot: '',
        shareRootName: '只读测试',
        version: 'test',
        os: 'windows',
        remoteRoots: [],
        tools: {},
        permissions: { write: false, delete: false },
      });
    if (path === '/api/capabilities')
      return send({ serverId: 'fixture', rootId: 'test', library: true, liveTv: true });
    if (path === '/api/live/catalog')
      return send({
        workspaceId: 'work',
        admin: false,
        recordings: [],
        settings: { software: false },
        channels: [
          {
            id: 'private-station',
            number: 1,
            name: '远山',
            group: '',
            logo: '',
            tvgId: '',
            lines: [{ id: 'line', name: '线路', protocol: 'hls', sourceId: 'live-fixture', enabled: true }],
          },
        ],
      });
    if (path === '/api/live/guide') return send({ programs: [] });
    if (path === '/api/media/videos')
      return send({
        items: [
          {
            id: 1,
            title: '星光片段',
            category: 'video',
            origin: 'archive',
            durationSecs: 120,
            localFiles: [
              {
                fileRel: 'private/videos/demo.mp4',
                fileName: 'demo.mp4',
                size: 1234,
                modifiedAt: 12345,
                exists: true,
              },
            ],
          },
        ],
        total: 1,
        scan: { running: false, revision: 0, contentRevision: 0, lastResult: null },
      });
    if (path === '/api/media/sources') return send({ sources: [], scan: { running: false } });
    if (path === '/api/share-groups') return send({ groups: [] });
    if (path === '/api/books')
      return send({ books: [book], resume: book, total: 1, all: 1, ungrouped: 1, groups: [] });
    if (path === '/api/books/' + book.id) return send(book);
    if (path.startsWith('/api/books/' + book.id + '/chapters/')) {
      const section = Number(path.split('/').pop());
      return send({ section, title: '私有章节' + section, text: '测试正文，仅在阅读页显示。'.repeat(100) });
    }
    if (path.endsWith('/position') || path.endsWith('/marks') || path.startsWith('/api/sync/profiles')) {
      failures.push('used shared data or admin interface ' + path);
    }
    if (path.startsWith('/api/sync/me')) {
      assert.equal(req.headers().authorization, 'Bearer ' + token);
      assert.equal(url.search, '');
      if (!owner) return send({}, 403);
      if (path === '/api/sync/me') return send({ ...owner, revision });
      assert.equal(req.headers()['x-meridian-workspace'], 'work');
      const body = req.postDataJSON();
      assert.equal(body.bindingId, owner.bindingId);
      if (path.endsWith('/push')) {
        writes.push(body);
        const applied = [],
          conflicts = [];
        for (const { kind, key, value, base } of body.changes) {
          const old = records.get(kind + key);
          if (base !== (old?.revision || 0)) conflicts.push(old);
          else {
            const row = { kind, key, value, revision: ++revision, updatedAt: Date.now() };
            records.set(kind + key, row);
            applied.push(row);
          }
        }
        return send({ applied, conflicts });
      }
      if (path.endsWith('/pull')) {
        const items = [...records.values()]
          .filter((r) => r.revision > body.after)
          .sort((a, b) => a.revision - b.revision);
        return send({ items, cursor: revision, more: false });
      }
    }
    return send({}, 404);
  });
  const go = (path) => page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  const enable = async () => {
    await go('/groups/sync?view=personal');
    await button(page, '确认并开启同步').click();
    await page.getByText('个人同步已开启', { exact: true }).waitFor();
    assert.equal(await page.getByText('添加成员', { exact: true }).count(), 0);
    assert.equal(await page.locator('.ps-area').evaluate((n) => n.scrollWidth <= n.clientWidth), true);
  };
  return {
    page,
    go,
    enable,
    unbind: () => {
      owner = undefined;
    },
  };
}

try {
  const tablet = await device(2, 940, 'light');
  await tablet.enable();
  await tablet.go('/books/' + book.id);
  await tablet.page.locator('.reader-name small').filter({ hasText: '私有章节0' }).waitFor();
  await button(tablet.page.locator('footer'), '下一节').click();
  await tablet.page.locator('.reader-name small').filter({ hasText: '私有章节1' }).waitFor();
  const checkpoint = tablet.page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/sync/me/push') &&
      r
        .request()
        .postDataJSON()
        .changes.some((c) => c.kind === 'bookmark'),
  );
  await button(tablet.page, '添加书签').click();
  await checkpoint;
  assert.ok([...records.values()].some((r) => r.kind === 'reading' && r.value.section === 1));
  assert.doesNotMatch(JSON.stringify(writes), /fixture-book|private\.epub|测试书架|章节|正文|fixture-only/);

  const phone = await device(3, 320, 'dark');
  await phone.enable();
  await phone.go('/books');
  const resume = phone.page.locator('.shelf-resume');
  await resume.getByText('继续阅读').waitFor();
  assert.match(await resume.innerText(), /第 2 节/);
  await resume.click();
  await phone.page.locator('.reader-name small').filter({ hasText: '私有章节1' }).waitFor();
  const deleted = phone.page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/sync/me/push') &&
      r
        .request()
        .postDataJSON()
        .changes.some((c) => c.kind === 'bookmark' && c.value === null),
  );
  await button(phone.page, '删除当前位置书签').click();
  await deleted;
  await tablet.go('/books/' + book.id);
  await button(tablet.page, '添加书签').waitFor();
  assert.ok([...records.values()].some((r) => r.kind === 'bookmark' && r.value === null));

  await tablet.go('/live');
  const station = tablet.page.locator('.live-rail');
  await button(station, '收藏远山').waitFor();
  const savingChannel = tablet.page.waitForResponse(
    (r) =>
      r.url().endsWith('/api/sync/me/push') &&
      r
        .request()
        .postDataJSON()
        .changes.some((c) => c.kind === 'favorite' && c.value?.media === 'live'),
  );
  await button(station, '收藏远山').click();
  await savingChannel;
  await phone.go('/live');
  await button(phone.page.locator('.live-rail'), '取消收藏远山').waitFor();
  await tablet.go('/videos');
  await tablet.page.locator('.video-shelf-card').first().hover();
  await Promise.all([
    tablet.page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/sync/me/push') &&
        r
          .request()
          .postDataJSON()
          .changes.some((c) => c.kind === 'favorite' && c.value?.media === 'video'),
    ),
    button(tablet.page, '收藏 星光片段').click(),
  ]);
  await phone.go('/videos');
  await button(phone.page, '取消收藏 星光片段').waitFor();
  assert.doesNotMatch(
    JSON.stringify(writes),
    /private-station|远山|demo\.mp4|星光片段|fixture-only|private\/videos/,
  );
  phone.unbind();
  await phone.go('/books/' + book.id);
  await phone.page.getByText('查看个人同步', { exact: true }).waitFor();
  assert.equal(await phone.page.locator('.reader-name').count(), 0);
  assert.deepEqual(failures, []);
  console.log(
    'PASS read-only books, cross-device resume, bookmark deletion, live/video favorites, narrow dark mode and revocation',
  );
} catch (error) {
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      console.error((await page.locator('body').innerText()).slice(0, 250));
    }
  console.error(failures);
  throw error;
} finally {
  await browser.close();
}
