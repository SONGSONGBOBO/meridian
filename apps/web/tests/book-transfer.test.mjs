import test from 'node:test';
import assert from 'node:assert/strict';
import { OriginDirectory } from '../src/modules/books/originDirectory.ts';
import { freshId } from '../src/modules/books/deviceStore.ts';
import {
  articleText,
  chapterFingerprint,
  chooseChapters,
  createEdition,
} from '../src/modules/books/siteEdition.ts';
import {
  createCommitNotice,
  runSiteTransfer,
  TransferCleanupError,
} from '../src/modules/books/siteTransferRun.ts';

const red = {
  name: '红袖招',
  id: 'red-private',
  revision: 7,
  enabled: true,
  capabilities: {
    home: 'https://chun18.com/',
    publicArticle: true,
    articleTxt: true,
    private: true,
  },
};
const book = {
  title: '长夜山河',
  author: '林间',
  latest: '',
  intro: '',
  url: 'https://chun18.com/book/abc/novel',
};
const signal = new AbortController().signal;

function novel(total, pageSize, locked = []) {
  const blocked = new Set(locked);
  const catalog = {
    ticket: 'ticket-0',
    startPage: 1,
    total,
    pageSize,
    pages: Math.ceil(total / pageSize),
  };
  const links = Array.from({ length: total }, (_, i) => {
    const number = i + 1;
    return {
      number,
      title: '第 ' + number + ' 章 山间灯火',
      url: book.url + '/c' + number,
      locked: blocked.has(number),
      page: Math.ceil(number / pageSize),
    };
  });
  const directory = new OriginDirectory(red, book.url, catalog, links.slice(0, pageSize));
  for (let page = 2; page <= catalog.pages; page++)
    directory.add(page, links.slice((page - 1) * pageSize, page * pageSize));
  assert.equal(directory.complete, true);
  return { catalog, links, sections: directory.all() };
}

function bodyText(number, family = '') {
  const first = ('山间清风明月照人间，第' + number + '章，' + family + '。').repeat(10);
  const second = '石桥流水灯火长明，雨落屋檐，舟行江上。'.repeat(10);
  return first + '\n' + second + '\n';
}

function textArticle(link, body = bodyText(link.number)) {
  const text = body.endsWith('\n') ? body : body + '\n';
  return {
    title: link.title,
    paragraphs: text.split('\n').filter((line) => line.trim()).length,
    characters: Array.from(text.replace(/\s/gu, '')).length,
    requiresLayout: false,
    text,
  };
}

function visualArticle(link) {
  return {
    title: link.title,
    paragraphs: 6,
    characters: 220,
    requiresLayout: true,
  };
}

function sheet(crc) {
  return {
    width: 960,
    height: 108,
    data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
    crc,
  };
}

function memoryStore() {
  let current = null;
  let afterAppend;
  const rows = [];
  const calls = { appends: 0, bodyReads: 0 };
  const copyState = (copy) => ({ ...copy, edition: copy.edition ? { ...copy.edition } : undefined });
  function charge(copy, chapters) {
    let size = 0,
      sheets = 0;
    for (const chapter of chapters) {
      size += chapter.text.length + (chapter.sheets?.reduce((sum, page) => sum + page.data.size, 0) || 0);
      sheets += chapter.sheets?.length || 0;
    }
    copy.size += size;
    if (copy.edition) copy.edition.sheets += sheets;
    if (sheets) copy.allowTextExport = false;
  }
  return {
    get current() {
      return current ? copyState(current) : null;
    },
    get rows() {
      return rows;
    },
    get calls() {
      return calls;
    },
    readBody() {
      calls.bodyReads++;
    },
    onAppend(callback) {
      afterAppend = callback;
    },
    seed(copy, chapters) {
      current = copyState(copy);
      const prepared = chapters.map((chapter) => ({ ...chapter }));
      rows.push(...prepared);
      current.received = prepared.length;
      charge(current, prepared);
      current.complete = current.received === current.sections;
    },
    async append(copy, items, abort, create) {
      calls.appends++;
      abort.throwIfAborted();
      if (create) {
        if (current) throw new Error('副本已存在');
        current = copyState(copy);
      } else if (!current || current.id !== copy.id || current.received !== copy.received) {
        throw new Error('副本游标已变化');
      }
      for (const item of items) {
        if (item.section !== current.received) throw new Error('章节顺序无效');
        rows.push(item);
        current.received++;
        charge(current, [item]);
      }
      current.complete = current.received === current.sections;
      afterAppend?.(current);
      return copyState(current);
    },
  };
}

function createSource({
  catalog,
  links,
  clock,
  article,
  previewLinks = () => links,
  menuState = () => ({ revision: red.revision }),
}) {
  let ticket = catalog.ticket;
  let serial = 0;
  const events = [];
  const calls = { menu: 0, preview: 0, catalog: [], articles: [], tickets: [] };
  const source = {
    async menu(abort) {
      calls.menu++;
      events.push('menu');
      abort.throwIfAborted();
      return menuState();
    },
    async preview(hit) {
      calls.preview++;
      ticket = 'ticket-' + ++serial;
      calls.tickets.push(ticket);
      events.push('preview:' + ticket);
      return {
        book: { ...book, url: hit.url },
        siteCatalog: { ...catalog, ticket },
        siteLinks: previewLinks().slice(0, catalog.pageSize),
      };
    },
    async catalog(key, page, abort) {
      abort.throwIfAborted();
      calls.catalog.push({ ticket: key, page });
      events.push('catalog:' + page);
      const all = previewLinks();
      return {
        page,
        chapters: all.slice((page - 1) * catalog.pageSize, page * catalog.pageSize),
      };
    },
    async publicArticle(request, abort) {
      calls.articles.push({ ...request });
      events.push('article:' + request.number + ':' + request.ticket);
      const result = await article(request, abort);
      if (clock) clock.value += 1200;
      return result;
    },
  };
  return { source, calls, events };
}

function createPanel(options = {}) {
  const calls = { renders: [], closes: 0 };
  return {
    calls,
    panel: {
      async render(request, expected, progress) {
        calls.renders.push(request.number);
        if (options.failure?.(request, expected)) {
          progress('等待站点字体');
          throw options.failure(request, expected);
        }
        progress('正在核对原版');
        const pages = options.pages?.(request) ?? 1;
        for (let i = 0; i < pages; i++) progress('正在保存图文 · 第 ' + (i + 1) + ' / ' + pages + ' 页');
        return Array.from({ length: pages }, (_, i) => sheet(request.number * 10 + i + 1));
      },
      async close() {
        calls.closes++;
      },
    },
  };
}

async function run(options) {
  return runSiteTransfer({
    site: red,
    book,
    signal: options.signal ?? signal,
    seen: options.seen ?? new Map(),
    create: false,
    onProgress: () => {},
    ...options,
  });
}

test('长篇提交通知按时间合并，暂停或结束时立即补发最后一次', () => {
  let clock = 0,
    sent = 0;
  const notice = createCommitNotice(() => sent++, () => clock);
  for (let i = 0; i < 100; i++) {
    clock = i * 100;
    notice.commit();
  }
  assert.equal(sent, 0);
  clock = 15000;
  notice.commit();
  assert.equal(sent, 1);
  clock = 16000;
  notice.commit();
  notice.commit();
  assert.equal(sent, 1);
  notice.flush();
  assert.equal(sent, 2);
  notice.flush();
  assert.equal(sent, 2);
});

test('1675 章 9 页的长篇公开版混合文字与图文，24 分钟定时续期不重扫已存正文', async () => {
  const locked = new Set(Array.from({ length: 13 }, (_, i) => 125 * (i + 1)));
  const { catalog, links, sections } = novel(1675, 200, locked);
  const plan = await chooseChapters(sections, catalog, 'public', signal);
  assert.equal(plan.chapters.length, 1675 - locked.size);
  const visual = new Set([5, 1003, 1670]);
  const byNumber = new Map(links.map((link) => [link.number, link]));
  const clock = { value: 0 };
  const store = memoryStore();
  const { source, calls } = createSource({
    catalog,
    links,
    clock,
    article: async (request) =>
      visual.has(request.number)
        ? visualArticle(byNumber.get(request.number))
        : textArticle(byNumber.get(request.number)),
  });
  const panel = createPanel({ pages: (request) => (request.number === 1003 ? 2 : 1) });
  const progress = [];
  const copy = createEdition(freshId(), red, book, plan);
  const result = await run({
    catalog,
    plan,
    copy,
    create: true,
    store,
    source,
    panel: panel.panel,
    now: () => clock.value,
    onProgress: (item) => progress.push(item),
  });
  assert.equal(result.complete, true);
  assert.equal(result.received, plan.chapters.length);
  assert.equal(result.edition.sheets, visual.size + 1);
  assert.equal(result.allowTextExport, false);
  assert.equal(store.calls.appends, plan.chapters.length);
  assert.equal(store.calls.bodyReads, 0);
  assert.equal(panel.calls.closes, 1);
  assert.deepEqual(panel.calls.renders, [...visual]);
  assert.equal(calls.preview, 1);
  assert.equal(calls.menu, 2);
  assert.deepEqual(
    calls.catalog.map((item) => item.page),
    [2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.ok(calls.catalog.every((item) => item.ticket === 'ticket-1'));
  assert.equal(calls.articles.filter((item) => item.ticket === 'ticket-0').length, 1200);
  assert.ok(calls.articles.slice(1200).every((item) => item.ticket === 'ticket-1'));
  assert.ok(calls.articles.every((item) => item.confirmed === true));
  assert.deepEqual(
    new Set(progress.map((item) => item.originalNumber)),
    new Set(plan.chapters.map((item) => item.number)),
  );
  assert.equal(progress[0].originalNumber, 1);
  assert.equal(progress.at(-1).stage, '保存完成');
  assert.equal(progress.at(-1).committed, plan.chapters.length);
  assert.equal(progress.at(-1).total, plan.chapters.length);
  assert.equal(progress.at(-1).originalNumber, 1675);
  assert.ok(progress.some((item) => item.visual && item.originalNumber === 1003));
  assert.equal(
    progress.filter((item) => item.stage === '核对公开正文').length,
    plan.chapters.length,
  );
});

test('字体等待失败不推进游标，关闭访客区后可从原书章号续传；暂停保留已写章节', async () => {
  const { catalog, links, sections } = novel(6, 2, [4]);
  const plan = await chooseChapters(sections, catalog, 'public', signal);
  const copy = createEdition(freshId(), red, book, plan);
  const store = memoryStore();
  const clock = { value: 0 };
  const { source, calls } = createSource({
    catalog,
    links,
    clock,
    article: async (request) => {
      const link = links[request.number - 1];
      return request.number === 3 ? visualArticle(link) : textArticle(link);
    },
  });
  const failedPanel = createPanel({
    failure: (request) =>
      request.number === 3 ? new Error('原站正文或字体未完整载入，已停止在本章。') : undefined,
  });
  await assert.rejects(
    run({
      catalog,
      plan,
      copy,
      create: true,
      store,
      source,
      panel: failedPanel.panel,
      now: () => clock.value,
    }),
    /字体未完整载入/,
  );
  assert.equal(store.current.received, 2);
  assert.equal(store.current.complete, false);
  assert.deepEqual(
    store.rows.map((item) => item.originalNumber),
    [1, 2],
  );
  assert.equal(failedPanel.calls.closes, 1);

  const seen = new Map(store.rows.map((item) => [item.fingerprint, item.section]).filter(([key]) => key));
  const resumedPanel = createPanel({ pages: (request) => (request.number === 3 ? 2 : 1) });
  const resumedProgress = [];
  const resumed = await run({
    catalog,
    plan,
    copy: store.current,
    create: false,
    seen,
    store,
    source,
    panel: resumedPanel.panel,
    now: () => clock.value,
    onProgress: (item) => resumedProgress.push(item),
  });
  assert.equal(resumed.complete, true);
  assert.deepEqual(
    store.rows.map((item) => item.originalNumber),
    [1, 2, 3, 5, 6],
  );
  assert.deepEqual(
    calls.articles.slice(3).map((item) => item.number),
    [3, 5, 6],
  );
  assert.equal(resumedProgress.at(-1).originalNumber, 6);
  assert.equal(resumedProgress.at(-1).committed, 5);
  assert.equal(resumedProgress.at(-1).total, 5);
  assert.equal(resumedPanel.calls.closes, 1);

  const plain = novel(5, 2);
  const whole = await chooseChapters(plain.sections, plain.catalog, 'whole', signal);
  const plainCopy = createEdition(freshId(), red, book, whole);
  const pausedStore = memoryStore();
  const controller = new AbortController();
  pausedStore.onAppend((state) => {
    if (state.received === 2) controller.abort();
  });
  const pausedSource = createSource({
    catalog: plain.catalog,
    links: plain.links,
    clock: { value: 0 },
    article: async (request) => textArticle(plain.links[request.number - 1]),
  });
  const pausedPanel = createPanel();
  const pausedProgress = [];
  await assert.rejects(
    run({
      catalog: plain.catalog,
      plan: whole,
      copy: plainCopy,
      create: true,
      store: pausedStore,
      source: pausedSource.source,
      panel: pausedPanel.panel,
      signal: controller.signal,
      onProgress: (item) => pausedProgress.push(item),
    }),
    { name: 'AbortError' },
  );
  assert.equal(pausedStore.current.received, 2);
  assert.equal(pausedPanel.calls.closes, 1);
  assert.equal(pausedProgress.at(-1).stage, '已写入本机');
  assert.equal(pausedProgress.at(-1).committed, 2);
  assert.equal(pausedProgress.at(-1).originalNumber, 2);
  const pausedSeen = new Map(
    pausedStore.rows.map((item) => [item.fingerprint, item.section]).filter(([key]) => key),
  );
  const remaining = await run({
    catalog: plain.catalog,
    plan: whole,
    copy: pausedStore.current,
    seen: pausedSeen,
    store: pausedStore,
    source: pausedSource.source,
    panel: createPanel().panel,
  });
  assert.equal(remaining.complete, true);
  assert.equal(pausedStore.calls.appends, 5);
  assert.deepEqual(
    pausedStore.rows.map((item) => item.section),
    [0, 1, 2, 3, 4],
  );
});

test('最后一章落盘后仅关闭访客区失败时保留完成副本并单独报告清理错误', async () => {
  const { catalog, links, sections } = novel(1, 1);
  const plan = await chooseChapters(sections, catalog, 'whole', signal);
  const store = memoryStore();
  const source = createSource({
    catalog,
    links,
    article: async (request) => textArticle(links[request.number - 1]),
  });
  const panel = createPanel();
  panel.panel.close = async () => {
    panel.calls.closes++;
    throw new Error('关闭阅读区域失败');
  };
  await assert.rejects(
    run({
      catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store,
      source: source.source,
      panel: panel.panel,
    }),
    (error) => {
      assert.ok(error instanceof TransferCleanupError);
      assert.equal(error.copy.complete, true);
      assert.match(error.message, /关闭阅读区域失败/);
      return true;
    },
  );
  assert.equal(store.current.complete, true);
  assert.equal(store.current.received, 1);
  assert.equal(panel.calls.closes, 1);

  const original = new Error('原站正文不完整');
  const failedStore = memoryStore();
  const failedPanel = createPanel();
  failedPanel.panel.close = async () => {
    failedPanel.calls.closes++;
    throw new Error('关闭阅读区域失败');
  };
  await assert.rejects(
    run({
      catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store: failedStore,
      source: createSource({
        catalog,
        links,
        article: async () => {
          throw original;
        },
      }).source,
      panel: failedPanel.panel,
    }),
    (error) => error === original,
  );
  assert.equal(failedStore.current, null);
  assert.equal(failedPanel.calls.closes, 1);
});

test('恢复时只使用已存章节摘要去重，重复正文不推进游标', async () => {
  const { catalog, links, sections } = novel(3, 2);
  const plan = await chooseChapters(sections, catalog, 'whole', signal);
  const original = createEdition(freshId(), red, book, plan);
  const first = textArticle(links[0]);
  const firstText = articleText(first, links[0]);
  const firstFingerprint = chapterFingerprint(first.characters, firstText, undefined);
  assert.ok(firstFingerprint);
  const store = memoryStore();
  store.seed(original, [
    {
      section: 0,
      originalNumber: 1,
      title: links[0].title,
      text: firstText,
      fingerprint: firstFingerprint,
    },
  ]);
  const repeated = textArticle(links[1], bodyText(1));
  const { source } = createSource({
    catalog,
    links,
    article: async () => repeated,
  });
  const panel = createPanel();
  await assert.rejects(
    run({
      catalog,
      plan,
      copy: store.current,
      seen: new Map([[firstFingerprint, 0]]),
      store,
      source,
      panel: panel.panel,
    }),
    /第 1 章/,
  );
  assert.equal(store.current.received, 1);
  assert.equal(store.calls.appends, 0);
  assert.equal(panel.calls.closes, 1);
});

test('旧票据提前返回 409 时只续期一次，先核对同一目录再请求正文', async () => {
  const { catalog, links, sections } = novel(5, 2);
  const plan = await chooseChapters(sections, catalog, 'whole', signal);
  const store = memoryStore();
  let failed = false;
  const bundle = createSource({
    catalog,
    links,
    article: async (request) => {
      if (request.number !== 1)
        throw Object.assign(new Error('原站拒绝访问（403）'), { status: 403 });
      if (!failed) {
        failed = true;
        throw Object.assign(new Error('目录已过期或书源已更新，请重新打开作品'), { status: 409 });
      }
      return textArticle(links[request.number - 1]);
    },
  });
  const panel = createPanel();
  await assert.rejects(
    run({
      catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store,
      source: bundle.source,
      panel: panel.panel,
    }),
    /403/,
  );
  assert.equal(store.current.received, 1);
  assert.equal(store.current.complete, false);
  assert.deepEqual(
    bundle.calls.articles.map((item) => [item.ticket, item.number, item.confirmed]),
    [
      ['ticket-0', 1, true],
      ['ticket-1', 1, true],
      ['ticket-1', 2, true],
    ],
  );
  assert.equal(bundle.calls.menu, 2);
  assert.equal(bundle.calls.preview, 1);
  assert.deepEqual(
    bundle.calls.catalog.map((item) => item.page),
    [2, 3],
  );
  assert.ok(bundle.events.indexOf('article:1:ticket-0') < bundle.events.indexOf('preview:ticket-1'));
  assert.ok(bundle.events.indexOf('catalog:3') < bundle.events.indexOf('article:2:ticket-1'));
  assert.equal(bundle.events.filter((item) => item === 'menu').length, 2);
  assert.equal(panel.calls.closes, 1);
});

test('同长度替换目录、二次 409、401/403/429/验证失败均不重试正文', async () => {
  const base = novel(5, 2);
  const plan = await chooseChapters(base.sections, base.catalog, 'whole', signal);
  const replaced = base.links.map((item) => ({ ...item }));
  replaced[4].title = '末章已替换';
  let stale = true;
  const replacement = createSource({
    catalog: base.catalog,
    links: base.links,
    previewLinks: () => replaced,
    article: async () => {
      if (stale) {
        stale = false;
        throw Object.assign(new Error('目录已过期或书源已更新，请重新打开作品'), { status: 409 });
      }
      return textArticle(base.links[0]);
    },
  });
  const replacementStore = memoryStore();
  const replacementPanel = createPanel();
  await assert.rejects(
    run({
      catalog: base.catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store: replacementStore,
      source: replacement.source,
      panel: replacementPanel.panel,
    }),
    /目录/,
  );
  assert.equal(replacement.calls.articles.length, 1);
  assert.equal(replacement.calls.preview, 1);
  assert.equal(replacementStore.current, null);
  assert.equal(replacementPanel.calls.closes, 1);

  let attempts = 0;
  const twice = createSource({
    catalog: base.catalog,
    links: base.links,
    article: async () => {
      attempts++;
      throw Object.assign(new Error('目录已过期或书源已更新，请重新打开作品'), { status: 409 });
    },
  });
  const twiceStore = memoryStore();
  const twicePanel = createPanel();
  await assert.rejects(
    run({
      catalog: base.catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store: twiceStore,
      source: twice.source,
      panel: twicePanel.panel,
    }),
    /目录已过期/,
  );
  assert.equal(attempts, 2);
  assert.equal(twice.calls.preview, 1);
  assert.deepEqual(
    twice.calls.catalog.map((item) => item.page),
    [2, 3],
  );
  assert.equal(twiceStore.current, null);
  assert.equal(twicePanel.calls.closes, 1);

  for (const failure of [
    Object.assign(new Error('未登录'), { status: 401 }),
    Object.assign(new Error('原站拒绝访问（403）'), { status: 403 }),
    Object.assign(new Error('原站暂时限制访问频率（429）'), { status: 429 }),
    Object.assign(new Error('原站公开章节验证已失效，请重新载入'), { status: 409 }),
    Object.assign(new Error('目录已发生变化，请刷新后再试'), { status: 409 }),
  ]) {
    const denied = createSource({
      catalog: base.catalog,
      links: base.links,
      article: async () => {
        throw failure;
      },
    });
    const deniedStore = memoryStore();
    const deniedPanel = createPanel();
    await assert.rejects(
      run({
        catalog: base.catalog,
        plan,
        copy: createEdition(freshId(), red, book, plan),
        create: true,
        store: deniedStore,
        source: denied.source,
        panel: deniedPanel.panel,
      }),
      (error) => error === failure,
    );
    assert.equal(denied.calls.articles.length, 1);
    assert.equal(denied.calls.preview, 0);
    assert.equal(denied.calls.menu, 0);
    assert.equal(deniedStore.current, null);
    assert.equal(deniedPanel.calls.closes, 1);
  }
});

test('停用来源与版本变化不会触发目录刷新或正文重试', async () => {
  const base = novel(3, 2);
  const plan = await chooseChapters(base.sections, base.catalog, 'whole', signal);
  for (const current of [
    {
      menuState: () => {
        throw new Error('书源不存在或已停用');
      },
      expected: /停用/,
    },
    {
      menuState: () => ({ revision: red.revision + 1 }),
      expected: /版本已变化/,
    },
  ]) {
    const expired = createSource({
      catalog: base.catalog,
      links: base.links,
      menuState: current.menuState,
      article: async () => {
        throw Object.assign(new Error('目录已过期或书源已更新，请重新打开作品'), { status: 409 });
      },
    });
    const store = memoryStore();
    const panel = createPanel();
    await assert.rejects(
      run({
        catalog: base.catalog,
        plan,
        copy: createEdition(freshId(), red, book, plan),
        create: true,
        store,
        source: expired.source,
        panel: panel.panel,
      }),
      current.expected,
    );
    assert.equal(expired.calls.articles.length, 1);
    assert.equal(expired.calls.menu, 1);
    assert.equal(expired.calls.preview, 0);
    assert.equal(store.current, null);
    assert.equal(panel.calls.closes, 1);
  }

  const clock = { value: 0 };
  const scheduled = createSource({
    catalog: base.catalog,
    links: base.links,
    menuState: () => ({ revision: red.revision + 1 }),
    article: async (request) => {
      if (request.number === 1) clock.value = 24 * 60 * 1000;
      return textArticle(base.links[request.number - 1]);
    },
  });
  const store = memoryStore();
  await assert.rejects(
    run({
      catalog: base.catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store,
      source: scheduled.source,
      panel: createPanel().panel,
      now: () => clock.value,
    }),
    /版本已变化/,
  );
  assert.equal(scheduled.calls.articles.length, 1);
  assert.equal(scheduled.calls.preview, 0);
  assert.equal(store.current.received, 1);
  assert.equal(store.current.complete, false);
});

test('来源核对尚未返回时取消会立即中止并关闭访客区', async () => {
  const base = novel(2, 2);
  const plan = await chooseChapters(base.sections, base.catalog, 'whole', signal);
  const controller = new AbortController();
  const bundle = createSource({
    catalog: base.catalog,
    links: base.links,
    article: async () => {
      throw Object.assign(new Error('目录已过期或书源已更新，请重新打开作品'), { status: 409 });
    },
  });
  bundle.source.menu = () => {
    queueMicrotask(() => controller.abort());
    return new Promise(() => {});
  };
  const store = memoryStore();
  const panel = createPanel();
  await assert.rejects(
    run({
      catalog: base.catalog,
      plan,
      copy: createEdition(freshId(), red, book, plan),
      create: true,
      store,
      source: bundle.source,
      panel: panel.panel,
      signal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  assert.equal(bundle.calls.articles.length, 1);
  assert.equal(bundle.calls.preview, 0);
  assert.equal(store.current, null);
  assert.equal(panel.calls.closes, 1);
});
