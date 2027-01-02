import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseChapters,
  crcBytes,
  createEdition,
} from '../src/modules/books/siteEdition.ts';

const counters = {};
let events = 0;
let database;
let deviceStore;
let helpers;

function field(value, keyPath) {
  if (Array.isArray(keyPath)) return keyPath.map((part) => value?.[part]);
  return value?.[keyPath];
}
function compare(a, b) {
  if (a === b) return 0;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
}
function compareKeys(a, b) {
  const left = Array.isArray(a) ? a : [a];
  const right = Array.isArray(b) ? b : [b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = compare(left[i], right[i]);
    if (order) return order;
  }
  return left.length - right.length;
}
function keyOf(key) {
  return JSON.stringify(key);
}
function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}
function request(run) {
  const result = { result: undefined, error: null };
  queueMicrotask(() => {
    try {
      result.result = run();
      result.onsuccess?.();
    } catch (error) {
      result.error = error;
      result.onerror?.();
    }
  });
  return result;
}
function inside(query, key) {
  if (!query) return true;
  return compareKeys(key, query.lower) >= 0 && compareKeys(key, query.upper) <= 0;
}

class FakeIndex {
  constructor(store, definition) {
    this.store = store;
    this.definition = definition;
  }
  getAll(query, count = Infinity) {
    counters[this.store.definition.name + '.index'] =
      (counters[this.store.definition.name + '.index'] || 0) + 1;
    const rows = [...this.store.definition.records.values()]
      .filter((item) => query === undefined || compareKeys(field(item, this.definition.keyPath), query) === 0)
      .sort((a, b) => compareKeys(this.store.key(a), this.store.key(b)))
      .slice(0, count)
      .map(clone);
    return request(() => rows);
  }
}

class FakeObjectStore {
  constructor(definition, tx = null) {
    this.definition = definition;
    this.tx = tx;
  }
  key(value) {
    return field(value, this.definition.keyPath);
  }
  assertWritable() {
    if (this.tx?.mode !== 'readwrite') throw new Error('只读事务不能写入');
  }
  add(value) {
    this.assertWritable();
    counters[this.definition.name + '.add'] = (counters[this.definition.name + '.add'] || 0) + 1;
    return request(() => {
      const key = this.key(value);
      const code = keyOf(key);
      if (this.definition.records.has(code)) throw new DOMException('key exists', 'ConstraintError');
      this.definition.records.set(code, clone(value));
      return key;
    });
  }
  put(value) {
    this.assertWritable();
    counters[this.definition.name + '.put'] = (counters[this.definition.name + '.put'] || 0) + 1;
    return request(() => {
      const key = this.key(value);
      this.definition.records.set(keyOf(key), clone(value));
      return key;
    });
  }
  get(key) {
    counters[this.definition.name + '.get'] = (counters[this.definition.name + '.get'] || 0) + 1;
    return request(() => {
      const value = this.definition.records.get(keyOf(key));
      return value === undefined ? undefined : clone(value);
    });
  }
  getAll(query, count = Infinity) {
    counters[this.definition.name + '.getAll'] =
      (counters[this.definition.name + '.getAll'] || 0) + 1;
    return request(() =>
      [...this.definition.records.values()]
        .filter((value) => inside(query, this.key(value)))
        .sort((a, b) => compareKeys(this.key(a), this.key(b)))
        .slice(0, count)
        .map(clone),
    );
  }
  delete(query) {
    this.assertWritable();
    counters[this.definition.name + '.delete'] =
      (counters[this.definition.name + '.delete'] || 0) + 1;
    return request(() => {
      for (const [code, value] of this.definition.records) {
        if (typeof query === 'object' && query?.lower !== undefined) {
          if (inside(query, this.key(value))) this.definition.records.delete(code);
        } else if (code === keyOf(query)) {
          this.definition.records.delete(code);
        }
      }
      return undefined;
    });
  }
  createIndex(name, keyPath) {
    const definition = { name, keyPath };
    this.definition.indexes.set(name, definition);
    return new FakeIndex(this, definition);
  }
  index(name) {
    const definition = this.definition.indexes.get(name);
    if (!definition) throw new Error('missing index');
    return new FakeIndex(this, definition);
  }
}

class FakeDatabase {
  constructor() {
    this.stores = new Map();
  }
  createObjectStore(name, options) {
    const definition = {
      name,
      keyPath: options.keyPath,
      indexes: new Map(),
      records: new Map(),
    };
    this.stores.set(name, definition);
    return new FakeObjectStore(definition);
  }
  transaction(names, mode) {
    const snapshots = new Map(
      names.map((name) => {
        const definition = this.stores.get(name);
        return [name, new Map(definition.records)];
      }),
    );
    const tx = {
      mode,
      oncomplete: null,
      onabort: null,
      error: null,
      aborted: false,
      completed: false,
      objectStore(name) {
        return new FakeObjectStore(this.database.stores.get(name), tx);
      },
      abort() {
        if (tx.completed || tx.aborted) return;
        tx.aborted = true;
        for (const [name, snapshot] of snapshots) this.database.stores.get(name).records = snapshot;
        queueMicrotask(() => tx.onabort?.());
      },
    };
    tx.database = this;
    setTimeout(() => {
      if (tx.aborted) return;
      tx.completed = true;
      tx.oncomplete?.();
    }, 0);
    return tx;
  }
  close() {}
}

function installFakeIndexedDB() {
  const db = new FakeDatabase();
  database = db;
  globalThis.IDBKeyRange = {
    bound: (lower, upper) => ({ lower, upper }),
  };
  globalThis.indexedDB = {
    open() {
      const opened = { result: undefined, error: null };
      queueMicrotask(() => {
        opened.result = db;
        opened.onupgradeneeded?.();
        opened.onsuccess?.();
      });
      return opened;
    },
  };
  globalThis.window = {
    dispatchEvent() {
      events++;
    },
  };
  if (!globalThis.Event) {
    globalThis.Event = class {
      constructor(type) {
        this.type = type;
      }
    };
  }
}

async function setup() {
  if (deviceStore) return;
  installFakeIndexedDB();
  helpers = await import('../src/modules/books/deviceStore.ts');
  deviceStore = helpers.deviceStore;
}

function fixture() {
  const site = {
    id: 'red-store',
    name: '红袖招',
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
    title: '山河旧事',
    author: '林间',
    latest: '',
    intro: '',
    url: 'https://chun18.com/book/store/novel',
  };
  const catalog = { ticket: 'ticket', startPage: 1, total: 2, pageSize: 2, pages: 1 };
  const sections = [1, 2].map((number) => ({
    number,
    page: 1,
    searchKey: '第' + number + '章',
    locked: false,
    title: '第 ' + number + ' 章 中文正文',
    url: book.url + '/c' + number,
  }));
  return { site, book, catalog, sections };
}

async function edition() {
  const value = fixture();
  const plan = await chooseChapters(value.sections, value.catalog, 'whole', new AbortController().signal);
  return {
    ...value,
    plan,
    copy: createEdition(helpers.freshId(), value.site, value.book, plan),
  };
}

test('设备副本原子提交文字、校验可读性，摘要恢复不读取章节正文', async () => {
  await setup();
  const { copy, plan } = await edition();
  const firstText = '山间清风明月照人间。'.repeat(20) + '\n';
  const first = {
    section: 0,
    originalNumber: plan.chapters[0].number,
    title: plan.chapters[0].title,
    text: firstText,
    fingerprint: '摘要-一',
  };
  events = 0;
  let current = await deviceStore.append(copy, [first], new AbortController().signal, true);
  assert.equal(events, 1);
  assert.equal(current.received, 1);
  assert.equal(current.complete, false);
  assert.equal((await deviceStore.chapter(current.id, 0)).text, firstText);

  const image = new Uint8Array([1, 2, 3, 4]);
  const sheet = {
    width: 960,
    height: 108,
    data: new Blob([image], { type: 'image/png' }),
    crc: crcBytes(image),
  };
  await assert.rejects(
    deviceStore.append(
      current,
      [
        {
          section: 1,
          originalNumber: plan.chapters[1].number,
          title: plan.chapters[1].title,
          text: '不应与版面混存',
          sheets: [sheet],
        },
      ],
      new AbortController().signal,
    ),
    /版面无效/,
  );
  assert.equal((await deviceStore.get(current.id)).received, 1);

  current = await deviceStore.append(
    current,
    [
      {
        section: 1,
        originalNumber: plan.chapters[1].number,
        title: plan.chapters[1].title,
        text: '',
        sheets: [sheet],
        fingerprint: '摘要-二',
      },
    ],
    new AbortController().signal,
  );
  assert.equal(current.complete, true);
  assert.equal(current.allowTextExport, false);
  assert.equal(current.edition.sheets, 1);
  assert.equal((await deviceStore.chapter(current.id, 1)).sheets.length, 1);

  for (const name of Object.keys(counters)) delete counters[name];
  const fingerprints = await deviceStore.fingerprints(current, new AbortController().signal);
  assert.equal(fingerprints.get('摘要-一'), 0);
  assert.equal(fingerprints.get('摘要-二'), 1);
  assert.equal(counters['chapters.get'] || 0, 0);
  assert.equal(counters['chapters.getAll'] || 0, 0);
  assert.ok((counters['headings.getAll'] || 0) > 0);
});

test('私密副本默认不可读，含图文副本和旧文字标记都不能生成伪 TXT', async () => {
  await setup();
  const { copy, plan } = await edition();
  let current = await deviceStore.append(
    copy,
    [
      {
        section: 0,
        originalNumber: plan.chapters[0].number,
        title: plan.chapters[0].title,
        text: '中文正文。'.repeat(30),
      },
    ],
    new AbortController().signal,
    true,
  );
  current = await deviceStore.append(
    current,
    [
      {
        section: 1,
        originalNumber: plan.chapters[1].number,
        title: plan.chapters[1].title,
        text: '',
        sheets: [
          {
            width: 960,
            height: 108,
            data: new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' }),
            crc: crcBytes(new Uint8Array([9, 8, 7])),
          },
        ],
      },
    ],
    new AbortController().signal,
  );
  helpers.lockPrivate();
  await assert.rejects(deviceStore.get(current.id), /私密/);
  await assert.rejects(deviceStore.chapter(current.id, 0), /私密/);
  helpers.unlockPrivate(current.id);
  assert.equal((await deviceStore.get(current.id)).id, current.id);
  await deviceStore.associate(current.id, 'red-store|https://chun18.com/book/store/novel');
  helpers.lockPrivate();
  await deviceStore.detach(current.id);
  assert.equal((await deviceStore.list()).find((copy) => copy.id === current.id)?.originKey, undefined);
  await assert.rejects(deviceStore.chapter(current.id, 0), /私密/);
  helpers.unlockPrivate(current.id);
  await assert.rejects(deviceStore.batch(current.id, 0), /无法导出/);

  const stored = database.stores.get('books').records.get(JSON.stringify(current.id));
  assert.ok(stored);
  stored.allowTextExport = true;
  await assert.rejects(deviceStore.batch(current.id, 0), /图文/);
  const chapter = database.stores.get('chapters').records.get(JSON.stringify([current.id, 0]));
  chapter.sheets = [{}];
  chapter.text = '残留文字';
  chapter.checksum = helpers.checksum(chapter.text);
  await assert.rejects(deviceStore.chapter(current.id, 0), /同时包含/);
  delete chapter.sheets;
  chapter.text = '被篡改';
  await assert.rejects(deviceStore.chapter(current.id, 0), /校验/);
  await deviceStore.remove(current.id);
});

test('不触发整库刷新的追加仍原子推进游标，默认追加保留事件通知', async () => {
  await setup();
  const { copy, plan } = await edition();
  events = 0;
  let current = await deviceStore.append(
    copy,
    [
      {
        section: 0,
        originalNumber: 1,
        title: plan.chapters[0].title,
        text: '静默写入。'.repeat(40),
      },
    ],
    new AbortController().signal,
    true,
    false,
  );
  assert.equal(events, 0);
  assert.equal(current.received, 1);
  await assert.rejects(
    deviceStore.append(
      current,
      [
        {
          section: 0,
          originalNumber: 1,
          title: plan.chapters[0].title,
          text: '重复序号',
        },
      ],
      new AbortController().signal,
      false,
      false,
    ),
    /顺序/,
  );
  assert.equal((await deviceStore.get(current.id)).received, 1);
  current = await deviceStore.append(
    current,
    [
      {
        section: 1,
        originalNumber: 2,
        title: plan.chapters[1].title,
        text: '正常写入。'.repeat(40),
      },
    ],
    new AbortController().signal,
    false,
    false,
  );
  assert.equal(current.complete, true);
  assert.equal(events, 0);
  const another = await edition();
  await deviceStore.append(
    another.copy,
    [
      {
        section: 0,
        originalNumber: 1,
        title: another.plan.chapters[0].title,
        text: '默认通知。'.repeat(40),
      },
    ],
    new AbortController().signal,
    true,
  );
  assert.equal(events, 1);
});
