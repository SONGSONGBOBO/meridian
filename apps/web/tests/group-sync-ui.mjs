// Optional isolated browser test. Requires Playwright and Chromium (or set
// PLAYWRIGHT_PATH and CHROMIUM_PATH). No web server, LAN or Tauri process is used.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const pictures = process.argv.includes('--screenshots') && mkdtempSync(join(tmpdir(), 'meridian-sync-ui-'));
if (pictures) console.log('Screenshots', pictures);
process.env.MERIDIAN_PACKAGE_FEATURES = 'files,videos,music,books';
const output = await build({ root, logLevel: 'error', build: { write: false, emptyOutDir: false } });
const assets = new Map([output].flat().flatMap(o => o.output).map(file => ['/' + file.fileName, file.code ?? file.source]));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
const types = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml' };
const home = 'http://meridian.test';
const remote = 'http://192.0.2.10:8300';
const access = 'mg1.' + 'b'.repeat(32) + '.' + 'e'.repeat(64);
const code = 'group-sync-secret-never-persist';
const now = Date.UTC(2027, 0, 2, 12);
const policy = { publish: true, download: true, collaborate: true };
const peer = { id: 'server', name: '书房电脑', origin: remote, policy, paired: true };
const groups = [{ id: 'home', name: '家庭影音', host: '客厅主机', members: [], servers: [peer] }];
const local = (kind, name, id = kind) => ({ kind, id, name, uuid: 'uuid-' + id, count: 18, version: 'v-1',
  enabled: true, proxy: true, imported: false, blocked: null, health: null });
const sources = [
  local('live', '客厅电视'), local('guide', '本周节目单'), local('book', '公共书库'), local('music', '原声音乐'),
  local('vod', '高清剧场'), local('list', '周末推荐'), local('collection', '家庭收藏'), local('tag', '流派标记'),
  { ...local('playlist', '古典歌单'), imported: true }, { ...local('book', '本机政策', 'hidden'), blocked: '需要登录' },
];
const entry = (kind, name, id, props) => ({
  id, kind, name, owner: peer.name, node: peer.id, peer: peer.id, mode: 'copy', localId: null,
  revision: 4, base: 0, auto: false, count: 12, health: null, status: 'new', mine: false,
  available: false, supported: true, error: null, versions: [], updatedAt: now, ...props,
});
const entries = [
  entry('book', '家用书库', 'c', { status: 'conflict', base: 2, localId: 'sub', available: true }),
  entry('playlist', '古典歌单', 'p', { status: 'edited', mode: 'collab', base: 4, localId: 'playlist' }),
  entry('music', '流行音乐', 's', { status: 'update', base: 1, localId: 'sub-song' }),
  entry('live', '客厅电视', 'l', { status: 'published', localId: 'live', node: 'host', owner: '本机',
    mine: true, mode: 'collab', available: true, versions: [2, 1, 3] }),
  entry('vod', '家庭影院', 'v'),
  entry('guide', '节目单样本', 'g', { status: 'blocked', error: 'https://never-display.invalid?token=bad' }),
  entry('tag', '测试' + 'A'.repeat(24) + '超长条目名称'.repeat(14), 'long', { status: 'pending' }),
  ...Array.from({ length: 1250 }, (_, n) => entry(['live', 'book', 'vod', 'list', 'music', 'collection'][n % 6],
    '授权来源 ' + (n + 1), 'item-' + n)),
];
const state = {
  workspaceId: 'work', online: true, sources, warnings: [],
  groups: [
    { ...groups[0], node: 'host', owner: true, policy, auto: false, paired: true, lastSync: now, error: null,
      entries, proposals: [{ id: 'idea', publication: 'l', name: '客厅电视', author: peer.name, base: 4,
        createdAt: now, note: '新增纪录片频道' }],
      peers: [peer, { ...peer, id: 'spare', name: '备用电脑', paired: false }] },
    { id: 'joined', name: '工作室', host: '工作室电脑', node: 'joined', owner: false, policy, paired: false,
      auto: false, entries: [], peers: [], proposals: [], lastSync: null, error: null },
  ],
  history: [{ at: now, group: groups[0].name, name: '客厅电视', ok: true, action: '更新发布', detail: '已发布 v4' },
    { at: now - 1000, group: '工作室', name: '影片', ok: false, action: '同步', detail: 'Authorization: hidden' }],
};
const directory = { groups: [{ ...groups[0], entries: [
  entry('playlist', '古典歌单', 'p', { mode: 'collab', count: 75 }),
  entry('tag', '影片分类', 't'), entry('collection', '家庭合集', 'col'), entry('list', '本周精选', 'list'),
  entry('vod', '家庭影院', 'v', { mode: 'proxy', available: true, localId: 'vod',
    alternates: [{ owner: groups[0].host, peer: null, localId: 'backup' }] }),
  entry('live', '客厅电视', 'l', { peer: null, owner: groups[0].host, available: true, localId: 'live' }),
  entry('music', '原声音乐', 'song', { peer: null, owner: groups[0].host, available: true, localId: 'music' }),
  entry('guide', '本周节目单', 'guide', { peer: null, owner: groups[0].host, available: true, localId: 'guide' }),
  entry('book', '公共书库', 'book', { peer: null, owner: groups[0].host, available: true, localId: 'book' }),
] }] };
const button = (page, name) => page.getByRole('button', { name, exact: true });
const row = (page, name) => page.locator('.gs-row').filter({ hasText: name }).first();
const dialog = page => page.getByRole('dialog');
const waitClosed = page => dialog(page).waitFor({ state: 'hidden' });

async function setup(mode, width, height, theme = 'light') {
  const desktop = mode === 'desktop';
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce', serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  const requests = [];
  const commands = [];
  const fixture = structuredClone(state);
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.addInitScript(({ desktop, remote, groups }) => {
    const events = new Set();
    window.EventSource = class extends EventTarget {
      constructor() { super(); events.add(this); queueMicrotask(() => this.onopen?.()); }
      close() { events.delete(this); }
    };
    window.changed = () => events.forEach(e => e.dispatchEvent(new MessageEvent('change', { data: '{"kind":"sync"}' })));
    if (desktop) window.__TAURI_INTERNALS__ = { invoke: async (key) => {
      if (key === 'get_runtime') return { apiBase: '', token: 'desktop-fixture', desktop: true };
      if (key === 'get_network_share_state') return { enabled: true, urls: ['http://192.0.2.1:8300'] };
      if (key === 'share_groups') return { groups, joined: [] };
      return [];
    }};
    else localStorage.setItem('meridian.access_token', location.origin === remote ? 'independent' : 'paired');
  }, { desktop, remote, groups });
  await context.route('**/*', async route => {
    const req = route.request();
    const { pathname: path, origin } = new URL(req.url());
    if (origin !== home && origin !== remote) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ body: assets.get('/index.html'), contentType: 'text/html' });
    if (assets.has(path)) return route.fulfill({ body: assets.get(path), contentType: types[path.split('.').at(-1)] });
    if (!path.startsWith('/api/')) return route.abort();
    const body = req.postDataJSON();
    requests.push({ path, origin, body, auth: req.headers().authorization });
    const send = (json, status = 200) => route.fulfill({ json, status });
    if (path === '/api/system') return send({ workspaceId: 'work', localAccess: desktop || mode === 'browser-host',
      permissions: desktop ? undefined : { write: false, downloads: false, clipboard: false, delete: false },
      shareRoot: '', shareRootName: '测试空间', version: 'fixture', os: 'windows', remoteRoots: [], tools: {} });
    if (path === '/api/share-groups') return send({ groups: mode === 'revoked' ? [] : groups,
      ...(origin === remote && { home, active: peer.id }) });
    if (path === '/api/share-groups/launch') return send({ origin: remote, token: access });
    if (path === '/api/sync/state') return send(fixture);
    if (path === '/api/sync/directory') return mode === 'legacy' ? send({}, 404) : send(directory);
    if (path.startsWith('/api/sync/directory/home/')) {
      const list = directory.groups[0].entries.find(e => e.id === path.split('/').at(-1));
      return send({ id: list.id, kind: list.kind, name: list.name, revision: list.revision,
        lines: Array.from({ length: list.count }, (_, i) => '作品第' + (i + 1) + '号') });
    }
    if (path === '/api/sync/me') return send({ name: '测试用户', profileId: 'a', bindingId: 'b', spaceId: 'c', revision: 1 });
    if (path === '/api/sync/command') {
      if (req.headers()['x-meridian-workspace'] !== 'work' || !desktop) errors.push('unscoped command');
      commands.push(body);
      if (body.action === 'issue') return send({ message: '已生成', code });
      if (body.action === 'listRead') return send({ message: '已读取', data: {
        name: '周末推荐', kind: 'list', lines: ['标题一', '标题二'], version: 'current-list-version' } });
      if (body.action === 'preview') {
        const e = entries.find(entry => entry.id === body.id);
        return send({ message: '预览', preview: { name: e.name, revision: body.target || e.revision, kind: e.kind,
          summary: ['仅显示摘要', 'https://never-display.invalid/password'], changes: ['增加 2 项'] } });
      }
      if (body.action === 'enable') fixture.groups[0].auto = body.auto;
      return send({ message: '操作成功' });
    }
    if (path === '/api/capabilities') return send({ liveTv: true, serverId: 'server', rootId: 'test' });
    if (path === '/api/live/catalog') return send({
      admin: desktop, workspaceId: 'work', recordings: [], devices: [], settings: { software: false },
      channels: ['live', 'other'].map((id, n) => ({ id: 'tv' + n, number: n + 1, name: '频道' + n,
        group: '', tvgId: '', logo: '', lines: [{ id: 'channel' + n, name: '线路', sourceId: id, protocol: 'hls' }] })),
      sources: [{ id: 'live', kind: 'list', name: '客厅电视' }, { id: 'guide', kind: 'guide', name: '本周节目单' }]
        .map(s => ({ ...s, enabled: true, count: 100, share: 'all', devices: [] })),
    });
    if (path === '/api/live/guide') return send({ programs: [] });
    if (path === '/api/vod/sources') return send({ admin: desktop, workspaceId: 'work', devices: [],
      sources: ['vod', 'backup'].map((id, i) => ({ id, kind: 'inline', share: 'all', name: i ? '备用片单' : '高清剧场',
        version: 'one', enabled: true, count: 1, priority: i })) });
    if (path === '/api/vod/shelf') return send({ enabled: false, items: [] });
    if (path === '/api/vod/search') return send({ hits: [], batch: 'none', page: 1, hasMore: false, skipped: 0, unmatched: 0 });
    if (path === '/api/books') return send({ total: 0, books: [], groups: [], recent: [], count: 0 });
    if (path === '/api/books/source-examples') return send([{
      key: 'wiki', address: 'https://example.invalid/book-template', private: false,
      ...(desktop && { raw: '{"name":"本地模板示例"}' }),
    }]);
    if (path === '/api/books/sources') return send([{ id: 'book', name: '公共书库', address: '', enabled: true,
      group: '', capabilities: { channels: 0, private: false }, books: 0, revision: 2 }]);
    if (path === '/api/music/library') return send({ admin: desktop, collection: { key: 'tracks', count: 0, folders: [] },
      watch: { enabled: false }, scan: { running: false }, sources: [{ id: 'music', name: '原声音乐', enabled: true,
        shared: true, kind: 'catalog', needsKey: false, aggregate: false, revision: 'one' }] });
    if (path.startsWith('/api/music/')) return send({ items: [], more: false });
    return send({}, 404);
  });
  const go = async path => {
    await page.goto(home + path, { waitUntil: 'domcontentloaded' });
  };
  const check = async name => {
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() => {
      const targets = document.querySelectorAll('.gs-center, .gs-modal, .gs-row, .gs-fields, .gs-tools, .gs-actions, .gs-history li, .gs-title, .gs-detail, .gs-peer');
      return [...targets].filter(n => n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 1)
        .map(n => [n.className, n.clientWidth, n.scrollWidth]);
    });
    if (pictures) await page.screenshot({ path: join(pictures, name + '.png') });
    assert.deepEqual(overflow, [], name);
    assert.deepEqual(errors, [], name);
    assert.ok(!(await page.locator('body').innerText()).includes('never-display.invalid'));
  };
  const finish = async () => {
    assert.deepEqual(errors, []);
    if (!desktop) assert.ok(!requests.some(r => ['/api/sync/command', '/api/sync/state'].includes(r.path)));
    if (desktop) assert.ok(!requests.some(r => r.path === '/api/sync/directory'));
    await context.close();
  };
  return { page, fixture, requests, commands, go, check, finish };
}

async function desktopFlow() {
  const { page, fixture, requests, commands, go, check, finish } = await setup('desktop', 1440, 960);
  await go('/groups');
  await page.getByRole('link', { name: '数据同步' }).click();
  await page.locator('.gs-row').first().waitFor();
  assert.equal(await page.locator('.gs-row').count(), 36);
  await check('desktop');
  const reads = requests.filter(r => r.path === '/api/sync/state').length;
  await Promise.all([page.waitForResponse('**/api/sync/state'), page.evaluate(() => window.changed())]);
  assert.ok(requests.filter(r => r.path === '/api/sync/state').length > reads);
  await button(page, '下一页').first().click();
  assert.equal(await page.getByLabel('跳到指定页').first().inputValue(), '1');
  const search = page.getByRole('searchbox');
  await search.fill('书房 1250');
  assert.equal(await page.locator('.gs-row').count(), 1);
  await search.fill('');
  await button(row(page, '家用书库'), '处理冲突').press('Enter');
  await dialog(page).getByText('增加 2 项').waitFor();
  assert.ok(await button(dialog(page), '确认处理').isDisabled());
  await check('conflict');
  await dialog(page).getByText('保留本机修改').click();
  await button(dialog(page), '保留本机修改').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'resolve', group: 'home', id: 'c', revision: 4, choice: 'local' });

  await button(page, '预览并审核').click();
  await dialog(page).getByText('增加 2 项').waitFor();
  await dialog(page).getByRole('radio', { name: /采纳建议/ }).check();
  await button(dialog(page), '采纳建议').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'decide', group: 'home', proposal: 'idea', accept: true });
  await search.fill('客厅电视');
  await button(page, '查看详情 客厅电视').click();
  await button(dialog(page), '恢复备份').click();
  await dialog(page).getByRole('combobox').selectOption('1');
  await dialog(page).getByText('增加 2 项').waitFor();
  await button(dialog(page), '恢复备份').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'rollback', group: 'home', id: 'l', revision: 4, target: 1 });

  const details = async (name, label) => {
    await search.fill(name);
    await button(page, '查看详情 ' + name).click();
    await button(dialog(page), label).click();
  };
  const submit = async (label, expected) => {
    await button(dialog(page), label).click();
    await waitClosed(page);
    assert.deepEqual(commands.at(-1), { group: 'home', ...expected });
  };
  const published = { id: 'l', revision: 4 };
  await details('客厅电视', '更新发布');
  await submit('更新发布', { action: 'update', ...published });
  await details('客厅电视', '更改发布方式');
  await dialog(page).getByRole('radio', { name: /^仅代理/ }).check();
  await submit('确认更改', { action: 'mode', ...published, mode: 'proxy' });
  await details('客厅电视', '撤回发布');
  await submit('撤回发布', { action: 'withdraw', ...published });
  await details('客厅电视', '检查来源');
  await submit('检查来源', { action: 'check', ...published });
  await details('流行音乐', '获取更新');
  await submit('获取更新', { action: 'pull', id: 's', revision: 4 });
  await details('流行音乐', '开启自动更新');
  await submit('开启自动更新', { action: 'watch', id: 's', auto: true });
  await details('流行音乐', '取消订阅');
  await submit('取消订阅', { action: 'unsubscribe', id: 's' });
  await details('古典歌单', '提交修改建议');
  await dialog(page).getByRole('textbox').fill('https://private.invalid');
  assert.ok(await button(dialog(page), '提交修改建议').isDisabled());
  await dialog(page).getByRole('textbox').fill('补充第三首曲目');
  await submit('提交修改建议', { action: 'propose', id: 'p', revision: 4, note: '补充第三首曲目' });

  await search.fill('家庭影院');
  await button(page, '订阅来源').click();
  await dialog(page).getByText('增加 2 项').waitFor();
  await dialog(page).getByRole('switch').click();
  await button(dialog(page), '订阅来源').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'subscribe', group: 'home', id: 'v', revision: 4, auto: true });
  await button(page, '订阅来源').click();
  await dialog(page).getByText('增加 2 项').waitFor();
  fixture.groups[0].entries.find(e => e.id === 'v').revision++;
  await page.evaluate(() => window.changed());
  await dialog(page).getByText(/来源、同步权限或版本已变化/).waitFor();
  assert.equal(await button(dialog(page), '订阅来源').count(), 0);
  await page.keyboard.press('Escape');
  await waitClosed(page);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), '订阅来源');
  await button(page, '立即同步').click();
  await page.getByRole('switch', { name: '组自动同步' }).click();
  await page.locator('[aria-label="组自动同步"][aria-checked=true]').waitFor();
  assert.deepEqual(commands.slice(-2), [{ action: 'sync', group: 'home' }, { action: 'enable', auto: true, group: 'home' }]);

  await button(page, '配对与权限').click();
  await button(page, '生成配对码').click();
  await button(dialog(page), '生成同步配对码').click();
  const secret = dialog(page).locator('input');
  await secret.waitFor();
  assert.equal(await secret.getAttribute('type'), 'password');
  assert.deepEqual(commands.at(-1), { action: 'issue', group: 'home', peer: 'spare' });
  await button(dialog(page), '显示配对码').click();
  assert.equal(await secret.inputValue(), code);
  await page.keyboard.press('Escape');
  await waitClosed(page);
  assert.ok(!JSON.stringify(await page.evaluate(() => [localStorage, sessionStorage, location.href])).includes(code));
  await button(page, '设置权限').click();
  await dialog(page).getByRole('switch', { name: '下载副本' }).click();
  await button(dialog(page), '保存权限').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'policy', group: 'home', peer: 'server', policy: { ...policy, download: false } });
  await button(page, '解除配对').click();
  await submit('解除同步配对', { action: 'revoke', peer: 'server' });

  await page.getByRole('combobox', { name: '选择共享组' }).selectOption('joined');
  await button(page, '输入配对码').click();
  await dialog(page).locator('input').fill(code);
  await button(dialog(page), '确认配对').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'accept', group: 'joined', code });
  fixture.groups[1].paired = true;
  await page.evaluate(() => window.changed());
  await button(page, '解除配对').click();
  await submit('解除同步配对', { action: 'revoke', peer: 'joined', group: 'joined' });
  await button(page, '公共列表').click();
  await button(page, '新建列表').click();
  await dialog(page).getByLabel('列表名称').fill('阅读推荐');
  await dialog(page).locator('textarea').fill('标题一\nhttps://bad.invalid');
  await button(dialog(page), '保存列表').click();
  await dialog(page).getByRole('alert').waitFor();
  await dialog(page).locator('textarea').fill('标题一\n标题二');
  await button(dialog(page), '保存列表').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'listSave', kind: 'collection', name: '阅读推荐', lines: ['标题一', '标题二'] });
  await button(row(page, '周末推荐'), '编辑列表').click();
  await dialog(page).locator('textarea').fill('更新后');
  assert.deepEqual(commands.at(-1), { action: 'listRead', localId: 'list' });
  await button(dialog(page), '保存列表').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'listSave', kind: 'list', localId: 'list',
    version: 'current-list-version', name: '周末推荐', lines: ['更新后'] });
  await button(row(page, '周末推荐'), '编辑列表').click();
  await button(dialog(page), '删除列表').click();
  await button(dialog(page), '确认删除').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'listDelete', localId: 'list', version: 'current-list-version' });
  await button(page, '同步记录').click();
  await page.getByLabel('按结果筛选记录').selectOption('error');
  assert.equal(await page.locator('.gs-history li').count(), 1);
  assert.ok(!(await page.locator('.gs-history').innerText()).includes('Authorization'));

  await go('/groups/sync?view=local&kind=book&localId=book');
  await page.locator('.gs-selected').waitFor();
  await check('selected-source');
  await button(page, '发布').click();
  await dialog(page).getByText(/「家庭影音」的成员将能通过本机使用此来源/).waitFor();
  await dialog(page).getByRole('radio', { name: /^可复制/ }).check();
  await button(dialog(page), '发布来源').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'publish', group: 'home', kind: 'book', localId: 'book', mode: 'copy' });
  await button(page, '查看全部').click();
  await page.locator('.gs-row').nth(sources.length - 1).waitFor();
  assert.equal(await page.locator('.gs-row').count(), sources.length);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 760, height: 880 });
  await check('tablet-dark');
  await page.setViewportSize({ width: 360, height: 780 });
  await check('host-compact-dark');
  await button(row(page, '公共书库'), '发布').click();
  await check('publish-dark');
  await page.keyboard.press('Escape');
  await waitClosed(page);
  const expectedActions = ['issue', 'accept', 'revoke', 'policy', 'enable', 'sync', 'publish', 'withdraw',
    'update', 'mode', 'rollback', 'preview', 'subscribe', 'pull', 'resolve', 'unsubscribe', 'watch', 'propose',
    'decide', 'check', 'listSave', 'listRead', 'listDelete'];
  assert.deepEqual([...new Set(commands.map(c => c.action))].sort(), expectedActions.sort());
  await go('/groups/sync?group=removed');
  await page.getByText('原共享组已不可用，请重新选择共享组。').waitFor();
  assert.equal(await button(page, '立即同步').count(), 0);
  await page.getByLabel('选择共享组').selectOption('home');
  await button(page, '立即同步').waitFor();
  fixture.workspaceId = 'changed';
  await page.evaluate(() => window.changed());
  await page.getByText(/已切换工作区/).first().waitFor();
  assert.equal(await button(page, '立即同步').count(), 0);
  await finish();
  console.log('desktop administration, SSE, previews, permissions, lists and workspaces OK');
}

async function deviceFlow() {
  const { page, go, check, finish, requests } = await setup('device', 390, 844, 'dark');
  const url = '/groups/sync';
  await go(url);
  await page.locator('.gs-row').first().waitFor();
  await check('device-dark');
  await button(page, '筛选').click();
  await page.getByLabel('来源类型').selectOption('playlist');
  assert.equal(await page.locator('.gs-row').count(), 1);
  await check('device-filters');
  await button(page, '清除筛选').click();
  await button(page, '收起').click();
  assert.equal(await button(page, '本机来源').count(), 0);
  const list = row(page, '古典歌单');
  await button(list, '展开列表').click();
  await list.getByText('作品第1号').waitFor();
  await list.getByRole('searchbox').fill('第71号');
  await list.getByText('作品第71号').waitFor();
  await check('device-expanded');
  assert.equal(requests.filter(r => r.path === '/api/share-groups/launch').length, 0);
  await button(list, '收起列表').click();
  await page.setViewportSize({ width: 320, height: 700 });
  await check('device-320');
  const vod = row(page, '家庭影院');
  await vod.getByRole('combobox').selectOption('1');
  await Promise.all([page.waitForResponse('**/api/vod/search'), button(vod, '打开 家庭影院').click()]);
  await page.locator('.cinema-targets button[aria-pressed=true]').filter({ hasText: '备用片单' }).waitFor();
  assert.deepEqual([...new Set(requests.filter(r => r.path === '/api/vod/search').map(r => r.body.sourceId))], ['backup']);
  await go(url);
  await button(page, '打开 客厅电视').click();
  await page.getByText('频道0', { exact: true }).first().waitFor();
  assert.equal(await page.getByText('频道1', { exact: true }).count(), 0);
  await go(url);
  await button(page, '打开 本周节目单').click();
  await page.locator('.live-rail-tabs [aria-pressed=true]').filter({ hasText: '节目单' }).waitFor();
  await go(url);
  await button(page, '打开 原声音乐').click();
  await page.getByLabel('搜索范围').waitFor({ state: 'attached' });
  assert.equal(await page.getByLabel('搜索范围').inputValue(), 'music');
  await go(url);
  await button(page, '打开 公共书库').click();
  await page.locator('.site-strip button[aria-pressed=true]').filter({ hasText: '公共书库' }).waitFor();
  await go(url);
  await button(page, '打开 家庭影院').click();
  await page.waitForURL(remote + '/videos/online');
  await page.locator('.cinema-targets button[aria-pressed=true]').filter({ hasText: '高清剧场' }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('meridian.access_token')), 'independent');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('meridian.group.session')), access);
  assert.ok(!page.url().includes(access));
  await page.goto(remote + '/groups/sync?view=personal');
  await page.getByRole('navigation', { name: '数据同步' }).waitFor();
  await page.getByText('组内来源', { exact: true }).click();
  await page.getByText('请从配对的组主机查看组内来源').waitFor();
  assert.ok(!requests.some(r => r.origin === remote && r.path === '/api/sync/directory'));
  await finish();
  console.log('device directory, public titles, actual business filters, backup and delegated session OK');
}

async function shortcuts() {
  const { page, go, finish } = await setup('desktop', 1280, 900);
  for (const [path, manage, name, kind] of [
    ['/live', '管理', '客厅电视', 'live'], ['/live', '管理', '本周节目单', 'guide'],
    ['/videos/online', '管理来源', '高清剧场', 'vod'], ['/books?view=sources', '', '公共书库', 'book'],
    ['/music', '管理音乐源', '原声音乐', 'music'],
  ]) {
    await go(path);
    if (manage) await button(page, manage).click();
    if (kind === 'book') await button(page, '查看示例规则').waitFor();
    const link = page.getByRole('link', { name: '数据同步 ' + name });
    assert.equal(await link.getAttribute('href'), '/groups/sync?view=local&kind=' + kind + '&localId=' + kind);
    await link.click();
    await row(page, name).waitFor();
    assert.equal(await page.locator('.gs-row').count(), 1);
    assert.doesNotMatch(await page.locator('.gs-center').innerText(), /example\.invalid|本地模板示例/);
  }
  await finish();
  console.log('all five source manager shortcuts select only the intended source OK');
}

async function fallback() {
  for (const mode of ['legacy', 'browser-host']) {
    const { page, go, finish, requests } = await setup(mode, 375, 800);
    await go('/groups/sync?view=local&kind=live&localId=live');
    if (mode === 'legacy') {
      await page.getByText('当前主机暂不提供来源目录').waitFor();
      await page.getByRole('link', { name: '查看共享组' }).click();
      await page.getByRole('heading', { name: '共享组', exact: true }).waitFor();
    } else {
      await page.locator('.gs-row').first().waitFor();
      assert.equal(await button(page, '配对与权限').count(), 0);
    }
    assert.ok(requests.some(r => r.path === '/api/sync/directory'));
    await finish();
  }
  console.log('legacy host and browser with host-level file access OK');
}

async function edgeCases() {
  const device = await setup('revoked', 375, 810);
  await device.go('/groups/sync');
  const film = row(device.page, '家庭影院');
  await button(film, '打开 家庭影院').click();
  await film.getByRole('alert').waitFor();
  assert.ok(!device.requests.some(r => r.path === '/api/share-groups/launch'));
  await device.check('revoked-peer');
  await device.finish();

  const { page, go, fixture, commands, finish } = await setup('desktop', 960, 780);
  await page.clock.install({ time: now });
  await go('/groups/sync?view=peers');
  await button(page, '生成配对码').click();
  await button(dialog(page), '生成同步配对码').click();
  await dialog(page).locator('input').waitFor();
  await page.clock.fastForward(10 * 60_000 + 1_000);
  await dialog(page).getByText(/同步配对码已过期/).waitFor();
  assert.equal(await dialog(page).locator('input').count(), 0);
  await page.keyboard.press('Escape');
  await waitClosed(page);
  fixture.groups = [];
  fixture.online = false;
  await go('/groups/sync?view=lists');
  await page.getByText('还没有共享组').waitFor();
  await button(page, '新建列表').click();
  await dialog(page).getByRole('combobox').selectOption('tag');
  await dialog(page).getByLabel('列表名称').fill('离线标签');
  await dialog(page).locator('textarea').fill('科普');
  await button(dialog(page), '保存列表').click();
  await waitClosed(page);
  assert.deepEqual(commands.at(-1), { action: 'listSave', kind: 'tag', name: '离线标签', lines: ['科普'] });
  await finish();
  console.log('revoked peer, code expiry and lists without group membership OK');
}

try {
  await desktopFlow();
  await deviceFlow();
  await shortcuts();
  await fallback();
  await edgeCases();
} catch (error) {
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      console.error((await page.locator('body').innerText()).slice(0, 850));
      if (pictures) await page.screenshot({ path: join(pictures, 'failure.png') });
    }
  }
  throw error;
} finally { await browser.close(); }
