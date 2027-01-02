import type { Book, Chapter } from './api';
import { readEdition, editionStream } from './editionEpub';
import { writeLocalEpub } from './editionSink';
import { MAX_EDITION_BYTES } from './siteEdition';
import { textEncoding, textBatches } from './deviceText';
import { deviceStore, freshId, unlockPrivate, changeEvent, type DeviceCopy } from './deviceStore';
import { bookHeaders, saveStream, safeName } from './bookFiles';
import { apiUrl, request, readResponse } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import { checkFile } from './reading';

const active = new Map<string, AbortController>();
export const offlineHome = '/books/offline/';
export function runningCopy(id: string) {
  return active.has(id);
}
export function pauseCopy(id: string) {
  active.get(id)?.abort();
}
export const canCopy = (b: Book) =>
  b.format !== 'pdf' &&
  b.sections > 0 &&
  (!b.online ||
    (b.online.deviceCopy &&
      b.online.downloadAllowed &&
      !b.online.locked &&
      (b.online.enabled || b.online.saved === b.sections)));

// Scope the worker to the static offline page, never the workspace or /api.
// Desktop resources are bundled in the installed application.
export async function installOfflineReader() {
  if (getRuntime().desktop || !isSecureContext || !('serviceWorker' in navigator) || import.meta.env.DEV)
    return false;
  const registration = await navigator.serviceWorker.register(offlineHome + 'sw.js', {
    scope: offlineHome,
    updateViaCache: 'none',
  });
  if (registration.active) return true;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) return false;
  return new Promise<boolean>((resolve) => {
    const finish = () => {
      if (worker.state === 'activated' || worker.state === 'redundant') {
        worker.removeEventListener('statechange', finish);
        clearTimeout(timer);
        resolve(worker.state === 'activated');
      }
    };
    const timer = setTimeout(() => {
      worker.removeEventListener('statechange', finish);
      resolve(false);
    }, 15000);
    worker.addEventListener('statechange', finish);
    finish();
  });
}

function changed() {
  window.dispatchEvent(new Event(changeEvent));
}
async function track(id: string, work: (signal: AbortSignal) => Promise<DeviceCopy>) {
  if (active.has(id)) throw new Error('这本书正在保存');
  if (active.size >= 2) throw new Error('已有两本书正在保存，请稍后继续');
  const controller = new AbortController();
  active.set(id, controller);
  changed();
  void installOfflineReader().catch(() => false);
  try {
    return await work(controller.signal);
  } finally {
    active.delete(id);
    changed();
  }
}
async function runCopy(start: DeviceCopy) {
  return track(start.id, async (signal) => {
    let item = start;
    if (!item.hostId) throw new Error('缺少主机版本，请重新导入');
    const path = '/api/books/' + encodeURIComponent(item.hostId) + '/device';
    while (item.received < item.sections) {
      const res = await fetch(
        apiUrl(path, { start: item.received, sections: item.sections, revision: item.version }),
        { headers: bookHeaders(), cache: 'no-store', signal },
      );
      const page = await readResponse<Chapter[]>(res);
      item = await deviceStore.append(item, page, signal);
    }
    return item;
  });
}

export async function saveToDevice(book: Book, privateKey?: string) {
  if (!canCopy(book)) throw new Error('此版本暂时无法完整保存到本机');
  const copies = await deviceStore.list();
  const old = copies.find(
    (c) =>
      c.privateCopy === !!privateKey &&
      (!privateKey || c.originKey === privateKey) &&
      c.hostId === book.id &&
      c.version === (book.online?.sourceRevision ?? 0) &&
      c.sections === book.sections,
  );
  if (old) {
    if (privateKey) unlockPrivate(old.id);
    return old.complete ? old : runCopy(old);
  }
  // The reader flushes its pending scroll position before the download dialog.
  // Capture a new version stamp, without silently rebasing over another reader.
  const snapshot = await request<Book>('/api/books/' + encodeURIComponent(book.id));
  if (
    snapshot.sections !== book.sections ||
    snapshot.online?.sourceRevision !== book.online?.sourceRevision ||
    !canCopy(snapshot)
  )
    throw new Error('主机版本已变化，请重新打开作品');
  const samePosition =
    book.section === snapshot.section && Math.abs(book.fraction - snapshot.fraction) < 0.00001;
  const item: DeviceCopy = {
    id: freshId(),
    title: book.title,
    author: book.author,
    format: book.format === 'web' ? 'txt' : book.format,
    originalName: book.originalName,
    size: 0,
    online: null,
    groupId: null,
    encoding: 'UTF-8',
    addedAt: Date.now(),
    readAt: book.readAt,
    section: book.section,
    fraction: book.fraction,
    sections: book.sections,
    currentTitle: book.currentTitle,
    privateCopy: !!privateKey,
    originKey: privateKey,
    version: book.online?.sourceRevision ?? 0,
    hostId: book.id,
    baseReadAt: samePosition ? snapshot.readAt : book.readAt,
    dirty: false,
    received: 0,
    complete: false,
    allowTextExport: !book.online || book.online.exportTxt,
  };
  await deviceStore.create(item);
  return runCopy(item);
}
export async function resumeCopy(id: string) {
  const item = await deviceStore.get(id);
  return item.complete ? item : runCopy(item);
}
export async function syncCopy(copy: DeviceCopy, expected = copy.baseReadAt) {
  if (!copy.hostId || !copy.complete || !copy.dirty || copy.privateCopy) return;
  const at = await request<number>('/api/books/' + copy.hostId + '/sync-position', {
    method: 'PUT',
    body: {
      expectedReadAt: expected,
      position: { section: copy.section, sections: copy.sections, fraction: copy.fraction },
    },
  });
  await deviceStore.synced(copy.id, at, copy);
}

type Origin = { key: string; private: boolean; title: string; author: string };
export async function importLocalCopy(
  file: File,
  origin: Origin | undefined,
  signal: AbortSignal,
  hostConversion = false,
) {
  if (file.name.toLowerCase().endsWith('.epub')) {
    if (file.size > MAX_EDITION_BYTES + 128 * 1024 * 1024) throw new Error('图文电子书超出本机导入上限');
    const bundle = await readEdition(file, signal, !!origin?.private);
    if (bundle) {
      void installOfflineReader().catch(() => false);
      let item = bundle.copy;
      await deviceStore.create(item);
      try {
        // Batch small text entries but commit large image chapters individually.
        let batch: Chapter[] = [],
          characters = 0;
        const flush = async () => {
          if (!batch.length) return;
          item = await deviceStore.append(item, batch, signal);
          batch = [];
          characters = 0;
        };
        for await (const chapter of bundle.chapters()) {
          if (chapter.sheets.length || batch.length >= 32 || characters + chapter.text.length > 256 * 1024)
            await flush();
          batch.push(chapter);
          characters += chapter.text.length;
          if (chapter.sheets.length) await flush();
        }
        await flush();
        if (!item.complete) throw new Error('图文电子书不完整');
        return item;
      } catch (e) {
        await deviceStore.remove(item.id).catch(() => {});
        throw e;
      }
    }
    if (!hostConversion) throw new Error('离线入口仅支持本书架导出的原站 EPUB，其他 EPUB 请从主机书架导入。');
  }
  const issue = checkFile(file);
  if (issue) throw new Error(issue);
  const format = file.name.split('.').pop()?.toLowerCase();
  if (!format || format === 'pdf') throw new Error('请选择 TXT、EPUB、Markdown 或 DOCX');
  if (['txt', 'md', 'markdown'].includes(format)) {
    void installOfflineReader().catch(() => false);
    const encoding = await textEncoding(file, signal);
    let item: DeviceCopy = {
      id: freshId(),
      title: file.name.replace(/\.[^.]+$/u, '').slice(0, 200),
      author: '',
      format,
      originalName: file.name,
      section: 0,
      sections: 50000,
      fraction: 0,
      readAt: null,
      addedAt: Date.now(),
      size: 0,
      groupId: null,
      encoding,
      currentTitle: null,
      online: null,
      version: 0,
      baseReadAt: null,
      dirty: false,
      privateCopy: !!origin?.private,
      received: 0,
      complete: false,
      allowTextExport: true,
      fileImport: true,
      stagingText: true,
    };
    await deviceStore.create(item);
    try {
      for await (const batch of textBatches(file, encoding, signal)) {
        item = await deviceStore.append(item, batch, signal);
      }
      signal.throwIfAborted();
      return await deviceStore.finishText(item.id);
    } catch (e) {
      await deviceStore.remove(item.id).catch(() => {});
      if (e instanceof TypeError) throw new Error('文件编码不完整，请转成 UTF-8 后重试');
      throw e;
    }
  }
  if (!hostConversion) throw new Error('当前入口仅支持 TXT、Markdown 和原站图文 EPUB');
  const path = '/api/books/device/import/' + encodeURIComponent(format);
  const res = await fetch(apiUrl(path), {
    method: 'POST',
    body: file,
    headers: bookHeaders(),
    signal,
    cache: 'no-store',
  });
  if (!res.ok) await readResponse(res);
  if (!res.body) throw new Error('没有收到章节数据');
  const stream = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let item: DeviceCopy | undefined;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      signal.throwIfAborted();
      pending += decoder.decode(value, { stream: !done });
      if (pending.length > 8 * 1024 * 1024) throw new Error('读取章节时超出缓冲区限制');
      for (;;) {
        const end = pending.indexOf('\n');
        if (end < 0) break;
        const row = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (!item) {
          const title = String(row.title || '').slice(0, 200);
          item = {
            id: freshId(),
            title: title && title !== 'book' ? title : file.name.replace(/\.[^.]+$/u, ''),
            author: String(row.author || '').slice(0, 120),
            format,
            originalName: file.name,
            section: 0,
            sections: row.sections,
            fraction: 0,
            readAt: null,
            addedAt: Date.now(),
            size: 0,
            groupId: null,
            encoding: 'UTF-8',
            currentTitle: null,
            online: null,
            version: 0,
            baseReadAt: null,
            dirty: false,
            privateCopy: !!origin?.private,
            received: 0,
            complete: false,
            allowTextExport: true,
            fileImport: true,
          };
          await deviceStore.create(item);
        } else item = await deviceStore.append(item, row, signal);
      }
      if (done) break;
    }
    if (!item?.complete || pending.trim()) throw new Error('文件未完整载入，请重新选择');
    void installOfflineReader().catch(() => false);
    return item;
  } catch (e) {
    if (item) await deviceStore.remove(item.id).catch(() => {});
    throw e;
  } finally {
    await stream.cancel().catch(() => {});
  }
}

export async function exportDeviceText(copy: DeviceCopy) {
  if (!copy.complete || !copy.allowTextExport) throw new Error('该副本不可导出');
  let next = 0;
  const encoder = new TextEncoder();
  await saveStream(
    safeName(copy.title, 'txt'),
    async () =>
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const group = await deviceStore.batch(copy.id, next);
          if (!group.length) throw new Error('本机副本不完整');
          const text = group.map((c) => c.title + '\n\n' + c.text + '\n\n').join('');
          controller.enqueue(encoder.encode(text));
          next += group.length;
          if (next === copy.sections) controller.close();
        },
      }),
    'text/plain;charset=utf-8',
  );
}

export async function exportEdition(copy: DeviceCopy) {
  if (!copy.edition || !copy.complete) throw new Error('请先保存完整的所选章节');
  if (getRuntime().desktop) {
    const { invoke } = await import('@tauri-apps/api/core');
    return writeLocalEpub(copy.title, () => editionStream(copy), invoke);
  }
  return saveStream(safeName(copy.title, 'epub'), async () => editionStream(copy), 'application/epub+zip');
}
export const exportLocalBook = (copy: DeviceCopy) =>
  copy.edition ? exportEdition(copy) : exportDeviceText(copy);
