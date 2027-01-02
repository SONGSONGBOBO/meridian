import { savedPosition, type VideoItem, type WatchRecord } from '../../videos/model.ts';
import { videoKey } from './protocol.ts';
import type { Replica } from './replica.ts';

// The file path is only a local lookup result from an already authorized media
// listing. This in-memory index belongs to a single verified binding.
const catalogues = new WeakMap<Replica, Map<string, VideoItem>>();

export function catalog(data: Replica) {
  let known = catalogues.get(data);
  if (!known) {
    known = new Map();
    catalogues.set(data, known);
  }
  return known;
}

export function videoKeys(data: Replica) {
  const keys = new Set<string>();
  for (const kind of ['history', 'favorite'] as const) {
    for (const row of data.items(kind)) if (row.value?.media === 'video') keys.add(row.key);
  }
  for (const row of data.items('playback')) {
    if (data.get('history', row.key)?.value?.media !== 'music') keys.add(row.key);
  }
  return keys;
}

export function videoRecords(data: Replica, known: Iterable<VideoItem>) {
  const records = new Map<string, WatchRecord>();
  for (const item of known) {
    const key = videoKey(item);
    if (!key) continue;
    const playback = data.get('playback', key);
    const history = data.get('history', key);
    const favorite = data.get('favorite', key)?.value?.media === 'video';
    if (!playback && !history && !favorite) continue;
    records.set(item.path, {
      ...item,
      position: playback?.value?.seconds ?? 0,
      duration: playback?.value?.duration ?? item.duration ?? 0,
      updatedAt: history?.updatedAt ?? playback?.updatedAt ?? 0,
      favorite,
    });
  }
  return [...records.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function progress(data: Replica, item: VideoItem, position: number, duration: number, guard: number) {
  const key = videoKey(item);
  if (!key || !Number.isFinite(position) || position < 0) return;
  catalog(data).set(key, item);
  if (data.put('playback', key, { seconds: savedPosition(position, duration), duration }, guard)) {
    data.put('history', key, { media: 'video' }, guard);
  }
}

export function favorite(data: Replica, item: VideoItem) {
  const key = videoKey(item);
  if (!key) return false;
  catalog(data).set(key, item);
  return data.put('favorite', key, data.get('favorite', key) ? null : { media: 'video' });
}

export function removeVideo(data: Replica, key: string) {
  data.put('history', key, null);
  data.put('playback', key, null);
}
