import { createStore } from 'zustand/vanilla';
import { toast } from 'sonner';
import { isPersistent, isTrack, trackKey, type Track } from './model';
import { musicKey } from '../groups/personal/protocol';
import { resolveMusic } from '../groups/personal/music';
import type { Replica } from '../groups/personal/replica';

export interface Playlist {
  id: string;
  name: string;
  items: Track[];
}
export interface Personal {
  liked: Track[];
  recent: Track[];
  lists: Playlist[];
  local: Track[];
  offline: Track[];
  searches: string[];
}
export type Preferences = {
  queue: Track[];
  index: number;
  time: number;
  volume: number;
  rate: number;
  repeat: 'off' | 'one' | 'all';
  shuffle: boolean;
  muted: boolean;
};
const clean = (items: unknown, n = 1000) => (Array.isArray(items) ? items.filter(isTrack).slice(0, n) : []);
export const withoutFile = (t: Track): Track => {
  const { file, picture, lyric, lyricFile, translationFile, ...rest } = t;
  return rest;
};
const compact = (tracks: Track[]) => tracks.filter(isPersistent).map(withoutFile);
function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null') || {};
  } catch {
    return {};
  }
}
let warned = false;
function write(key: string, data: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    if (!warned) {
      warned = true;
      toast.warning('设备存储不足或不可用，本次更改仅在页面内保留');
    }
  }
}
export function loadPreferences(key: string): Preferences {
  const p = read(key + '.session');
  const queue = clean(read(key + '.queue'), 3000);
  return {
    queue,
    index:
      queue.length && Number.isInteger(p.index) && p.index >= 0 && p.index < queue.length
        ? p.index
        : queue.length
          ? 0
          : -1,
    time: Number.isFinite(p.time) ? Math.max(0, p.time) : 0,
    volume: Number.isFinite(p.volume) ? Math.max(0, Math.min(1, p.volume)) : 0.8,
    rate: typeof p.rate === 'number' && p.rate >= 0.5 && p.rate <= 2 ? p.rate : 1,
    repeat: p.repeat === 'one' || p.repeat === 'all' ? p.repeat : 'off',
    shuffle: p.shuffle === true,
    muted: p.muted === true,
  };
}
export function savePreferences(key: string, p: Preferences, changed: boolean) {
  // Position updates are tiny. Never serialize a multi-thousand-item queue on every seek.
  const { queue, ...values } = p;
  if (changed) write(key + '.queue', compact(queue));
  const current = queue[p.index];
  let index = 0;
  if (current && isPersistent(current)) {
    for (let i = 0; i < p.index; i++) if (isPersistent(queue[i])) index++;
  }
  write(key + '.session', { ...values, index, time: current && isPersistent(current) ? p.time : 0 });
}
export function createPersonal(key: string, data?: Replica) {
  const p = {
    liked: read(key + '.liked'),
    recent: read(key + '.recent'),
    lists: read(key + '.lists'),
    searches: read(key + '.searches'),
  };
  const lists: Playlist[] = Array.isArray(p.lists)
    ? p.lists
        .filter((l: Playlist) => l && typeof l.id === 'string' && typeof l.name === 'string')
        .slice(0, 100)
        .map((l: Playlist) => ({ id: l.id, name: l.name, items: clean(l.items, 3000) }))
    : [];
  const store = createStore<Personal>(() => ({
    liked: clean(p.liked, 3000),
    recent: clean(p.recent, 150),
    lists,
    searches: Array.isArray(p.searches)
      ? p.searches.filter((s: unknown) => typeof s === 'string').slice(0, 20)
      : [],
    local: [],
    offline: [],
  }));
  const known = new Map<string, Track>();
  const match = (items: Track[] = []) => {
    if (!data) return;
    for (const track of items) {
      const id = musicKey(track);
      if (id && (data.get('favorite', id) || data.get('history', id))) known.set(id, track);
    }
    const state = store.getState();
    const same = (a: Track[], b: Track[]) => a.length === b.length &&
      a.every((track, i) => trackKey(track) === trackKey(b[i]) && track.version === b[i].version);
    const liked = resolveMusic(data, known, 'favorite', state.liked);
    const recent = resolveMusic(data, known, 'history', state.recent);
    if (!same(liked, state.liked)) store.setState({ liked });
    if (!same(recent, state.recent)) store.setState({ recent });
  };
  // Restore a track only after this connection can see it in a fresh catalogue.
  if (data) match();
  store.subscribe((s, last) => {
    if (!data && s.liked !== last.liked) write(key + '.liked', compact(s.liked));
    if (!data && s.recent !== last.recent) write(key + '.recent', compact(s.recent));
    if (s.searches !== last.searches) write(key + '.searches', s.searches);
    if (s.lists !== last.lists)
      write(
        key + '.lists',
        s.lists.map((l) => ({ ...l, items: compact(l.items) })),
      );
  });
  const remember = (track: Track, which: 'recent' | 'liked', toggle = false, guard?: number) => {
    const old = store.getState()[which],
      id = trackKey(track);
    const hash = data && musicKey(track);
    if (data && hash) {
      const kind = which === 'recent' ? 'history' : 'favorite';
      const removing = toggle && data.get(kind, hash);
      data.put(kind, hash, removing ? null : { media: 'music' }, guard);
      match([track]);
      return;
    }
    const next = old.filter((t) => trackKey(t) !== id);
    if (!toggle || old.length === next.length) next.unshift(track);
    store.setState({ [which]: next.slice(0, which === 'recent' ? 150 : 3000) });
  };
  const listEdit = (id: string, update: (list: Playlist) => Playlist) => {
    store.setState((s) => ({ lists: s.lists.map((l) => (l.id === id ? update(l) : l)) }));
  };
  return {
    store,
    remember,
    match,
    clearRecent() {
      if (data) for (const item of data.items('history')) {
        if (item.value?.media !== 'music') continue;
        data.put('history', item.key, null);
        data.put('playback', item.key, null);
      }
      store.setState({ recent: [] });
    },
    listEdit,
    newList(name: string, items: Track[] = []) {
      const title = name.trim().slice(0, 60),
        s = store.getState();
      if (!title || s.lists.length >= 100 || s.lists.some((l) => l.name === title)) return false;
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
      store.setState({
        lists: [
          { id, name: title, items: [...new Map(items.map((t) => [trackKey(t), t])).values()].slice(0, 3000) },
          ...s.lists,
        ],
      });
      return true;
    },
    addTo(id: string, tracks: Track[]) {
      let added = 0;
      listEdit(id, (l) => {
        const keys = new Set(l.items.map(trackKey));
        const items = [...l.items];
        for (const t of tracks) {
          if (!keys.has(trackKey(t)) && items.length < 3000) {
            keys.add(trackKey(t));
            items.push(t);
            added++;
          }
        }
        return { ...l, items };
      });
      toast(added ? '已添加 ' + added + ' 首到歌单' : '已在歌单中或歌单已满');
    },
  };
}

// Store explicitly saved audio only. A browser can evict these files. Session URLs,
// auth tokens and direct OS paths do not belong in this database.
interface OfflineRecord {
  key: string;
  scope: string;
  track: Track;
  audio: Blob;
  saved: number;
}
function openOffline(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('当前浏览器无法保存离线副本'));
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      reject(new Error('浏览器存储不可用，请改用下载文件'));
    }, 5000);
    const req = indexedDB.open('meridian.music.offline', 1);
    req.onupgradeneeded = () => {
      const table = req.result.createObjectStore('audio', { keyPath: 'key' });
      table.createIndex('scope', 'scope');
      const index = req.result.createObjectStore('index', { keyPath: 'key' });
      index.createIndex('scope', 'scope');
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (timedOut) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error);
    };
    req.onblocked = () => {
      timedOut = true;
      clearTimeout(timer);
      reject(new Error('请关闭其他音乐窗口后重试'));
    };
  });
}
async function database<T>(
  fn: (a: IDBObjectStore, i: IDBObjectStore) => IDBRequest<T>,
  write = false,
): Promise<T> {
  const db = await openOffline();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['audio', 'index'], write ? 'readwrite' : 'readonly');
      const req = fn(tx.objectStore('audio'), tx.objectStore('index'));
      const timer = window.setTimeout(() => {
        try {
          tx.abort();
        } catch {
          /* already closed */
        }
        reject(new Error('浏览器存储超时，请改用下载文件'));
      }, 12000);
      tx.oncomplete = () => {
        clearTimeout(timer);
        resolve(req.result);
      };
      tx.onabort = () => {
        clearTimeout(timer);
        reject(tx.error || new Error('离线存储失败'));
      };
    });
  } finally {
    db.close();
  }
}
export function offlineLibrary(scope: string) {
  const key = (track: Track) => JSON.stringify([scope, trackKey(track), track.version]);
  return {
    async list() {
      const data: Omit<OfflineRecord, 'audio'>[] = await database((_, i) => i.index('scope').getAll(scope));
      return data
        .filter((r) => r.scope === scope && isTrack(r.track))
        .sort((a, b) => b.saved - a.saved)
        .map((r) => r.track);
    },
    async get(track: Track) {
      const r: OfflineRecord | undefined = await database((a) => a.get(key(track)));
      return r?.audio;
    },
    async put(track: Track, audio: Blob) {
      const item = { key: key(track), track: withoutFile(track), scope, saved: Date.now() };
      await database((a, i) => {
        i.put(item);
        return a.put({ ...item, audio });
      }, true);
    },
    async remove(track: Track) {
      await database((a, i) => {
        i.delete(key(track));
        return a.delete(key(track));
      }, true);
    },
  };
}
