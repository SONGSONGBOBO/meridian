// Device copies are separate from shared shelf rows. Each committed batch
// advances the cursor in the SAME transaction as the text and heading index.
import type { Book, Chapter, Heading, Mark, Position } from './api';
import {
  crcBytes,
  MAX_EDITION_BYTES,
  MAX_CHAPTER_BYTES,
  MAX_PAGES,
  MAX_ZIP_FILES,
  type Edition,
  type PrintSheet,
} from './siteEdition.ts';
import { normalize } from './sourcePolicy.ts';

export type DeviceCopy = Book & {
  originKey?: string;
  edition?: Edition;
  privateCopy: boolean;
  version: number;
  hostId?: string;
  baseReadAt: number | null;
  dirty: boolean;
  received: number;
  complete: boolean;
  allowTextExport: boolean;
  fileImport?: boolean;
  stagingText?: boolean;
  lastSync?: number;
};
type LocalChapter = {
  sheets?: PrintSheet[];
  originalNumber?: number;
  id: string;
  section: number;
  title: string;
  text: string;
  checksum: number;
};
const tables = ['books', 'headings', 'chapters', 'marks'] as const;
type Table = (typeof tables)[number];
const allowed = new Set<string>();
export function isDevice(id: string) {
  return /^device-[a-f0-9]{32}$/.test(id);
}
export function unlockPrivate(id: string) {
  allowed.add(id);
}
export function lockPrivate() {
  allowed.clear();
}
let database: Promise<IDBDatabase> | undefined;
export const changeEvent = 'meridian-books-device';
export function freshId() {
  return (
    'device-' +
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
  );
}

function db() {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      if (!globalThis.indexedDB) {
        reject(new Error('浏览器未开放本机离线存储'));
        return;
      }
      const request = indexedDB.open('meridian.books.local', 1);
      request.onupgradeneeded = () => {
        const store = request.result;
        store.createObjectStore('books', { keyPath: 'id' }).createIndex('byHost', 'hostId');
        const heads = store.createObjectStore('headings', { keyPath: ['id', 'section'] });
        heads.createIndex('byTitle', ['id', 'key']);
        store.createObjectStore('chapters', { keyPath: ['id', 'section'] });
        store.createObjectStore('marks', { keyPath: ['id', 'section', 'fraction'] });
      };
      request.onsuccess = () => {
        const value = request.result;
        value.onversionchange = () => {
          value.close();
          database = undefined;
        };
        resolve(value);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('请先关闭其他旧版离线阅读页面'));
    });
    database.catch(() => {
      database = undefined;
    });
  }
  return database;
}
function read<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function transaction<T>(
  names: readonly Table[],
  write: boolean,
  process: (store: (name: Table) => IDBObjectStore) => Promise<T>,
  notify = true,
) {
  const conn = await db();
  const tx = conn.transaction([...names], write ? 'readwrite' : 'readonly');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('本机存储事务已中断'));
  });
  try {
    const result = await process((name) => tx.objectStore(name));
    await done;
    if (write && notify) window.dispatchEvent(new Event(changeEvent));
    return result;
  } catch (e) {
    try {
      tx.abort();
    } catch {
      /* transaction is already resolved */
    }
    await done.catch(() => {});
    if (e instanceof DOMException && e.name === 'QuotaExceededError')
      throw new Error('本机空间不足，请释放空间后继续');
    throw e;
  }
}
function visible(value: DeviceCopy | undefined) {
  if (!value || !isDevice(value.id)) throw new Error('本机副本不存在');
  if (value.privateCopy && !allowed.has(value.id)) throw new Error('私密副本需从本机书架确认后打开');
  return value;
}
function span(id: string, start = 0) {
  return IDBKeyRange.bound([id, start], [id, Number.MAX_SAFE_INTEGER, 1]);
}
// CRC is a local I/O error detector. It is not an authorization mechanism.
const crcTable = Uint32Array.from({ length: 256 }, (_, x) => {
  for (let i = 0; i < 8; i++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1;
  return x;
});
export function checksum(text: string) {
  let crc = -1;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    crc = crcTable[(crc ^ unit) & 255] ^ (crc >>> 8);
    crc = crcTable[(crc ^ (unit >>> 8)) & 255] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}
export function validBatch(copy: DeviceCopy, items: Chapter[]) {
  return (
    items.length > 0 &&
    items.length <= 64 &&
    copy.received + items.length <= copy.sections &&
    items.every(
      (ch, index) =>
        ch.section === copy.received + index &&
        typeof ch.title === 'string' &&
        typeof ch.text === 'string' &&
        ch.text.length <= 524288,
    )
  );
}
async function update(id: string, edit: (item: DeviceCopy) => void) {
  return transaction(['books'], true, async (store) => {
    const target = store('books');
    const copy = visible(await read(target.get(id)));
    edit(copy);
    await read(target.put(copy));
    return copy;
  });
}
export const deviceStore = {
  list: () =>
    transaction(['books'], false, async (store) =>
      (await read<DeviceCopy[]>(store('books').getAll())).sort(
        (a, b) => (b.readAt ?? b.addedAt) - (a.readAt ?? a.addedAt),
      ),
    ),
  get: (id: string) =>
    transaction(['books'], false, async (store) => visible(await read(store('books').get(id)))),
  create: async (item: DeviceCopy) => {
    if (
      !isDevice(item.id) ||
      item.sections <= 0 ||
      item.sections > 50000 ||
      !Number.isInteger(item.sections) ||
      item.received
    )
      throw new Error('目录无效，未开始保存');
    if (item.privateCopy) unlockPrivate(item.id);
    await transaction(['books'], true, async (store) => {
      await read(store('books').add(item));
    });
  },
  append: async (
    copy: DeviceCopy,
    items: Chapter[],
    signal: AbortSignal,
    create = false,
    notify = true,
  ) => {
    signal.throwIfAborted();
    if (!validBatch(copy, items)) throw new Error('章节顺序或数量有变化，请核对版本');
    const extra = items.reduce((n, c) => n + (c.sheets?.reduce((s, p) => s + p.data.size, 0) || 0), 0);
    const images = items.reduce((n, c) => n + (c.sheets?.length || 0), 0);
    if (
      images &&
      (!copy.edition || items.length !== 1 || items[0].text || images > MAX_PAGES || extra > MAX_CHAPTER_BYTES)
    )
      throw new Error('本章版面无效或超过 24 MiB');
    if (copy.edition) {
      if (
        copy.size + extra + items.reduce((n, c) => n + c.text.length * 4, 0) > MAX_EDITION_BYTES ||
        copy.sections + copy.edition.sheets + images > MAX_ZIP_FILES
      )
        throw new Error('超出单本容量，请按范围分卷保存');
      if (items.some((c) => !c.text.trim() && !c.sheets?.length)) throw new Error('本章没有可保存的正文');
    }
    const data = items.map((c) => ({
      sheets: c.sheets,
      originalNumber: c.originalNumber,
      id: copy.id,
      section: c.section,
      title: c.title,
      text: c.text,
      checksum: checksum(c.text),
    }));
    const bytes = items.reduce((n, c) => n + new TextEncoder().encode(c.text).length, 0);
    return transaction(['books', 'headings', 'chapters'], true, async (store) => {
      // A new public copy and its first chapter become visible atomically.
      if (create) {
        if (
          !isDevice(copy.id) ||
          !copy.edition?.siteId ||
          copy.received ||
          copy.sections < 1 ||
          copy.sections > 30000
        )
          throw new Error('本机书目无效');
        if (copy.privateCopy) unlockPrivate(copy.id);
        await read(store('books').add(copy));
      }
      const fresh = visible(await read(store('books').get(copy.id)));
      if (
        fresh.received !== copy.received ||
        fresh.sections !== copy.sections ||
        fresh.version !== copy.version
      )
        throw new Error('下载已由其他页面更新，请刷新');
      signal.throwIfAborted();
      for (const [index, chapter] of data.entries()) {
        store('chapters').add(chapter);
        store('headings').add({
          id: copy.id,
          section: chapter.section,
          title: chapter.title,
          fingerprint: items[index].fingerprint,
          key: normalize(chapter.title),
        });
      }
      fresh.received += data.length;
      fresh.complete = !fresh.stagingText && fresh.received === fresh.sections;
      fresh.size += bytes + extra;
      if (fresh.edition) {
        fresh.edition.sheets += images;
        if (images) fresh.allowTextExport = false;
        if (fresh.complete && fresh.edition.scope === 'whole' && fresh.edition.siteId && fresh.edition.workUrl)
          fresh.originKey = fresh.edition.siteId + '|' + fresh.edition.workUrl;
      }
      await read(store('books').put(fresh));
      return fresh;
    }, notify);
  },
  // Restore duplicate detection by scanning only compact heading records.
  // The optional field requires no schema upgrade or chapter blob reads.
  fingerprints: (copy: DeviceCopy, signal: AbortSignal) =>
    transaction(['books', 'headings'], false, async (store) => {
      const fresh = visible(await read(store('books').get(copy.id)));
      if (fresh.received !== copy.received || !fresh.edition) throw new Error('副本已变化，请重新检查');
      const result = new Map<string, number>();
      for (let start = 0; start < fresh.received; start += 512) {
        signal.throwIfAborted();
        const count = Math.min(512, fresh.received - start);
        const page = await read(store('headings').getAll(span(copy.id, start), count));
        if (page.length !== count || page.some((h, i) => h.section !== start + i))
          throw new Error('已保存的目录不完整，无法继续');
        for (const row of page) if (row.fingerprint) result.set(row.fingerprint, row.section);
      }
      return result;
    }),
  remove: async (id: string) => {
    await transaction(tables, true, async (store) => {
      visible(await read(store('books').get(id)));
      for (const t of tables) store(t).delete(t === 'books' ? id : span(id));
    });
    allowed.delete(id);
  },
  chapter: async (id: string, n: number): Promise<Chapter> => {
    const ch = await transaction(['books', 'chapters'], false, async (store) => {
      const b = visible(await read(store('books').get(id)));
      const ch: LocalChapter | undefined = await read(store('chapters').get([id, n]));
      if (!ch || n >= b.received) throw new Error('本章尚未保存，请回到本机书架继续下载');
      if (checksum(ch.text) !== ch.checksum) throw new Error('本章校验失败，请重新下载副本');
      if (ch.sheets?.length && ch.text.trim()) throw new Error('本章同时包含文字和图文版面');
      if (b.edition && !ch.text && !ch.sheets?.length) throw new Error('本章版面缺失');
      return ch;
    });
    for (const sheet of ch.sheets ?? []) {
      if (crcBytes(new Uint8Array(await sheet.data.arrayBuffer())) !== sheet.crc)
        throw new Error('本章版面已损坏，请重新保存');
    }
    return { section: n, title: ch.title, text: ch.text, sheets: ch.sheets, originalNumber: ch.originalNumber };
  },
  contents: (id: string, start: number, q: string) =>
    transaction(['books', 'headings'], false, async (store) => {
      visible(await read(store('books').get(id)));
      const term = normalize(q);
      const results: Heading[] = [];
      let from = start;
      while (results.length < 101) {
        const rows = await read(store('headings').getAll(span(id, from), term ? 512 : 101));
        if (!rows.length) break;
        for (const h of rows) {
          if (!term || h.key.includes(term)) results.push({ title: h.title, section: h.section });
          if (results.length === 101) break;
        }
        from = rows[rows.length - 1].section + 1;
      }
      return results;
    }),
  findTitle: (id: string, title: string) =>
    transaction(['books', 'headings'], false, async (store) => {
      visible(await read(store('books').get(id)));
      const rows = await read(
        store('headings')
          .index('byTitle')
          .getAll([id, normalize(title)], 2),
      );
      return rows.length === 1 ? Number(rows[0].section) : undefined;
    }),
  batch: (id: string, start: number) =>
    transaction(['books', 'chapters'], false, async (store) => {
      const b = visible(await read(store('books').get(id)));
      if (!b.complete || !b.allowTextExport) throw new Error('无法导出此副本');
      if (b.edition?.sheets) throw new Error('含图文版面，不能导出 TXT');
      const group = await read<LocalChapter[]>(store('chapters').getAll(span(id, start), 24));
      if (
        group.length !== Math.min(24, b.sections - start) ||
        group.some(
          (ch, i) =>
            ch.section !== start + i ||
            checksum(ch.text) !== ch.checksum ||
            !!ch.sheets?.length ||
            !ch.text.trim(),
        )
      )
        throw new Error('本机文字版章节缺失、为空或已损坏');
      return group;
    }),
  finishText: (id: string) =>
    update(id, (item) => {
      if (!item.stagingText || !item.received) throw new Error('文本没有完整保存');
      item.sections = item.received;
      item.complete = true;
      item.stagingText = false;
    }),
  associate: (id: string, originKey?: string) =>
    update(id, (row) => {
      row.originKey = originKey;
    }),
  // Clearing an association touches metadata only and never exposes private text.
  detach: (id: string) =>
    transaction(['books'], true, async (store) => {
      const target = store('books');
      const copy: DeviceCopy | undefined = await read(target.get(id));
      if (!copy || !isDevice(copy.id)) throw new Error('本机副本不存在');
      if (copy.originKey === undefined) return;
      delete copy.originKey;
      await read(target.put(copy));
    }),
  position: (id: string, pos: Position) =>
    update(id, (b) => {
      if (
        pos.section < 0 ||
        pos.section >= b.received ||
        (pos.sections !== b.sections && !(b.edition && pos.sections <= b.received))
      )
        return;
      if (pos.section === b.section && Math.abs(b.fraction - pos.fraction) < 0.00001) return;
      b.section = pos.section;
      b.fraction = pos.fraction;
      b.readAt = Date.now();
      b.dirty = !!b.hostId;
    }),
  synced: (id: string, readAt: number, version: DeviceCopy) =>
    update(id, (b) => {
      b.baseReadAt = readAt;
      b.lastSync = Date.now();
      if (b.section === version.section && b.fraction === version.fraction) b.dirty = false;
    }),
  marks: (id: string) =>
    transaction(['books', 'marks'], false, async (store) => {
      visible(await read(store('books').get(id)));
      return await read<Mark[]>(store('marks').getAll(span(id)));
    }),
  mark: (id: string, mark: Mark, remove: boolean) =>
    transaction(['books', 'marks'], true, async (store) => {
      visible(await read(store('books').get(id)));
      const bookmarks = store('marks');
      if (remove) await read(bookmarks.delete([id, mark.section, mark.fraction]));
      else await read(bookmarks.put({ ...mark, id }));
    }),
};
