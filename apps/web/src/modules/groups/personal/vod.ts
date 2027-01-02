import type { Book, Mark, Saved } from '../../vod/model';
import type { VodApi } from '../../vod/api';
import type { PersonalClient } from './client';
import type { Replica } from './replica';
import { vodKey, watchedKey } from './protocol.ts';

function describe(book: Book): Saved {
  return {
    uid: book.uid,
    sourceIds: book.sourceIds ?? [],
    title: book.title,
    year: book.info?.year ?? '',
    area: book.info?.area ?? '',
    edition: book.info?.edition ?? '',
    language: book.info?.language ?? '',
    favorite: false,
    following: false,
    watched: [],
    newEpisodes: [],
    available: book.episodes.filter((e) => e.lines).length,
    changedAt: 0,
    checkedAt: 0,
    position: null,
  };
}

function watchedEpisodes(data: Replica) {
  const episodes = new Map<string, number[]>();
  for (const row of data.items('watched')) {
    const x = row.value;
    if (!x || watchedKey(x.series, x.index) !== row.key) continue;
    const set = episodes.get(x.series) ?? [];
    set.push(x.index + 1);
    episodes.set(x.series, set);
  }
  return episodes;
}

export function project(data: Replica, base: Saved, seen = watchedEpisodes(data)): Saved | null {
  const key = vodKey(base.uid);
  const favorite = data.get('favorite', key);
  const follow = data.get('follow', key);
  const item = data.get('episode', key);
  const latest = data.get('history', key);
  const watched = seen.get(key) ?? [];
  if (!favorite && !follow && !item && !latest && !watched.length) return null;
  const changed = Math.max(
    favorite?.updatedAt ?? 0,
    follow?.updatedAt ?? 0,
    item?.updatedAt ?? 0,
    latest?.updatedAt ?? 0,
  );
  return {
    ...base,
    favorite: !!favorite,
    following: !!follow,
    watched,
    position: item?.value ? { ...item.value, updated: item.updatedAt } : null,
    newEpisodes: follow ? base.newEpisodes.filter((n) => !watched.includes(n)) : [],
    changedAt: Math.floor(changed / 1000),
  };
}

function clearPosition(data: Replica, key: string) {
  data.put('episode', key, null);
  data.put('history', key, null);
  for (const row of data.items('watched')) {
    if (row.value?.series === key) data.put('watched', row.key, null);
  }
}
export function changeVod(data: Replica, uid: string, patch: Mark, guard: number) {
  const key = vodKey(uid);
  switch (patch.action) {
    case 'favorite':
    case 'follow':
      data.put(patch.action, key, patch.value ? { media: 'vod' } : null);
      break;
    case 'progress': {
      const { seconds, duration, index, finished } = patch;
      if (!data.put('episode', key, { seconds, duration, index, finished }, guard)) return;
      data.put('history', key, { media: 'vod' }, guard);
      if (finished) data.put('watched', watchedKey(key, index), { series: key, index }, guard);
      break;
    }
    case 'watched': {
      data.put(
        'watched',
        watchedKey(key, patch.index),
        patch.value ? { series: key, index: patch.index } : null,
      );
      const current = data.get('episode', key)?.value;
      if (current?.index === patch.index && current.finished !== patch.value) data.put('episode', key, null);
      if (patch.value) data.put('history', key, { media: 'vod' });
      break;
    }
    case 'clearProgress':
      clearPosition(data, key);
      break;
  }
}

// The normal device shelf never receives a personal mark. The additional local
// index is built from the server's authorized catalogue, not from copied links.
// Delegated sessions can match the same UID after an authorized open but cannot
// ask the guest for the home server's private catalogue.
export function personalVod(api: VodApi, client: PersonalClient, data: Replica, delegated: boolean): VodApi {
  let current: { id: string; meta: Saved; guard: number; indexed: boolean } | undefined;
  function check() {
    if (client.get().data !== data) throw new Error('个人身份已变化');
  }
  function enter(book: Book, metadata?: Saved | null) {
    check();
    const meta = metadata ?? describe(book);
    current = { id: book.id, meta, guard: data.guard(), indexed: !!metadata };
    return { ...book, saved: project(data, meta) };
  }
  return {
    ...api,
    async shelf(signal) {
      check();
      if (delegated) return { enabled: true, items: [] };
      await client.sync();
      check();
      const shelf = await api.shelf(signal);
      check();
      const seen = watchedEpisodes(data);
      const items = shelf.items.map((b) => project(data, b, seen)).filter((item): item is Saved => !!item);
      return { enabled: true, items: items.sort((a, b) => b.changedAt - a.changedAt) };
    },
    async open(hits, signal) {
      // Ignore book.saved here. It belongs to the pre-existing device shelf.
      return enter(await api.open(hits, signal));
    },
    async revisit(uid, signal) {
      check();
      if (delegated) throw new Error('请在已授权的来源中重新打开作品');
      const book = await api.revisit(uid, signal);
      return enter(book, book.saved);
    },
    async updates(uid, signal) {
      check();
      if (delegated) throw new Error('请在组主机检查更新');
      const { item } = await api.updates(uid, signal);
      check();
      const projected = project(data, item);
      if (!projected) throw new Error('该记录已移除');
      return { item: projected };
    },
    async mark(id, patch) {
      check();
      const open = current;
      if (!open || open.id !== id) throw new Error('作品已切换');
      changeVod(data, open.meta.uid, patch, open.guard);
      const reset = patch.action === 'read' || patch.action === 'follow';
      if (reset) open.meta = { ...open.meta, newEpisodes: [] };
      if (!delegated && (!open.indexed || reset) && project(data, open.meta)) {
        open.indexed = true;
        try {
          const { item } = await api.index(id, reset);
          check();
          open.meta = item;
        } catch (e) {
          open.indexed = false;
          throw e;
        }
      }
      return { item: project(data, open.meta) };
    },
    async forget(uid) {
      check();
      const key = vodKey(uid);
      data.put('favorite', key, null);
      data.put('follow', key, null);
      clearPosition(data, key);
      return { removed: true };
    },
  };
}
