import type { Recording } from './journal.ts';

export const ARCHIVE_COUNT = 8;
export const ARCHIVE_BYTES = 64 * 1024 * 1024;
const STORE = 'records';

export function archiveScope(workspace: string | undefined, project: string, adapter: string) {
  return JSON.stringify([workspace, project, adapter]);
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('meridian-vision-factory-history-v1', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: ['scope', 'id'] });
      store.createIndex('scope', 'scope');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export async function archive(scope: string, change?: { save: Recording } | { remove: string } | { restrict: string }): Promise<Recording[]> {
  const db = await open();
  try {
    return await new Promise<Recording[]>((resolve, reject) => {
      const tx = db.transaction(STORE, change ? 'readwrite' : 'readonly');
      const store = tx.objectStore(STORE);
      const read = store.index('scope').getAll(scope);
      let records: Recording[] = [];
      tx.onabort = () => reject(tx.error ?? new Error('本机记录操作失败'));
      tx.oncomplete = () => resolve(records.sort((a, b) => b.created - a.created));
      read.onsuccess = () => {
        records = read.result.map((row) => {
          if (change && 'restrict' in change && row.id === change.restrict) {
            // Quarantine previously saved content without silently deleting
            // the user's archive. Only explicit removal erases the entry.
            store.put({ ...row, restricted: true });
            row.restricted = true;
          }
          return row.restricted ? hideImages(row.record) : row.record;
        });
        if (change && 'restrict' in change) return;
        if (!change) return;
        const id = 'save' in change ? change.save.id : change.remove;
        records = records.filter((item) => item.id !== id);
        if ('save' in change) {
          records.push(change.save);
          const total = read.result.reduce((sum, row) => sum + (row.id === id ? 0 : row.record.imageBytes), change.save.imageBytes);
          if (records.length > ARCHIVE_COUNT || total > ARCHIVE_BYTES) {
            reject(new Error('归档上限为 8 轮、64 MiB 原帧，请先移除旧记录'));
            tx.abort();
            return;
          }
          store.put({ scope, id, record: change.save });
        } else store.delete([scope, id]);
      };
    });
  } finally { db.close(); }
}

export function hideImages(item: Recording): Recording {
  return { ...item, restricted: true, group: undefined, imageBytes: 0,
    frames: item.frames.map(({ image: _image, ...frame }) => frame) };
}

export async function removeProjectArchive(workspace: string | undefined, id: string) {
  if (typeof indexedDB === 'undefined') return;
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve();
      for (const adapter of ['target', 'dnf']) {
        const scope = archiveScope(workspace, id, adapter);
        tx.objectStore(STORE).delete(IDBKeyRange.bound([scope, ''], [scope, '\uffff']));
      }
    });
  } finally { db.close(); }
}
