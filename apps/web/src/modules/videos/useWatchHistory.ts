import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { request } from '../../lib/api';
import { getRuntime } from '../../lib/runtime';
import type { SystemInfo } from '../../lib/types';
import {
  WatchHistoryStore,
  historyAccessIdentity,
  historyFallbackStorageKey,
  historyStorageKey,
  type HistoryAccess,
  type RecordStorage,
} from './history';
import type { VideoItem, WatchRecord } from './model';
import { usePersonal } from '../groups/personal/usePersonal';
import { videoKey } from '../groups/personal/protocol';
import { catalog, favorite, progress, removeVideo, videoKeys, videoRecords } from '../groups/personal/video';
import { listVideos } from './data';

type CapabilitiesPayload = {
  protocol?: number;
  serverId?: string;
  rootId?: string;
  library?: boolean;
  groups?: boolean;
};

const EMPTY_RECORDS: WatchRecord[] = [];
const stores = new Map<string, WatchHistoryStore>();
const memoryStores = new Set<string>();
const noopSubscribe = (_listener: () => void) => () => {};
const emptySnapshot = (): WatchRecord[] => EMPTY_RECORDS;
let storageEventsInstalled = false;

function localStorageOrNull(): RecordStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function installStorageEvents(): void {
  if (storageEventsInstalled || typeof window === 'undefined') return;
  storageEventsInstalled = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null) {
      for (const [key, store] of stores) {
        if (!memoryStores.has(key)) store.replaceFromStorage(null);
      }
      return;
    }
    stores.get(event.key)?.replaceFromStorage(event.newValue);
  });
}

function acquireStore(key: string, memoryOnly: boolean): WatchHistoryStore {
  let store = stores.get(key);
  if (!store) {
    store = new WatchHistoryStore(key, memoryOnly ? null : localStorageOrNull());
    stores.set(key, store);
    if (memoryOnly) memoryStores.add(key);
  }
  installStorageEvents();
  return store;
}

export function useWatchHistory(system: SystemInfo, playing?: VideoItem, browse = false): {
  ready: boolean;
  owner: string;
  profile?: string;
  paused?: string;
  records: WatchRecord[];
  save: (item: VideoItem, position: number, duration: number) => void;
  toggleFavorite: (item: VideoItem) => boolean;
  remove: (path: string) => void;
  clearHistory: () => void;
} {
  const { data, me, version, local, waiting, message } = usePersonal();
  const guard = useMemo(() => data?.guard() ?? 0, [data, playing?.path, playing?.modifiedAt, playing?.size]);
  const runtime = getRuntime();
  const desktop = runtime.desktop === true;
  const token = runtime.token;
  const localAccess = system?.localAccess === true;
  const access = useMemo<HistoryAccess>(
    () => ({ desktop, token, localAccess }),
    [desktop, token, localAccess],
  );
  const identity = useMemo(() => historyAccessIdentity(access), [access]);
  const workspaceId = system?.workspaceId ?? '';

  const capabilitiesQuery = useQuery({
    queryKey: ['media-capabilities', workspaceId, identity.surface, identity.auth],
    queryFn: ({ signal }) => request<CapabilitiesPayload>('/api/capabilities', { signal }),
    enabled: local && Boolean(workspaceId),
    staleTime: Infinity,
  });

  const scope = useMemo(() => {
    const persistentKey = historyStorageKey(capabilitiesQuery.data, access, identity);
    if (persistentKey) return { key: persistentKey, memoryOnly: false };
    if (!capabilitiesQuery.isSuccess && !capabilitiesQuery.isError) return null;
    const fallbackKey = historyFallbackStorageKey(workspaceId, access, identity);
    return fallbackKey ? { key: fallbackKey, memoryOnly: true } : null;
  }, [
    access,
    capabilitiesQuery.data,
    capabilitiesQuery.isError,
    capabilitiesQuery.isSuccess,
    identity,
    workspaceId,
  ]);
  const store = useMemo(
    () => (local && scope ? acquireStore(scope.key, scope.memoryOnly) : null),
    [local, scope],
  );

  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : noopSubscribe(listener)),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot() : EMPTY_RECORDS),
    [store],
  );
  const deviceRecords = useSyncExternalStore(subscribe, getSnapshot, emptySnapshot);
  const missing = useMemo(() => data && browse
    ? [...videoKeys(data)].filter(k => !catalog(data).has(k)).sort() : [], [data, browse, version]);
  const matches = useQuery({
    queryKey: ['personal-video-catalog', workspaceId, me?.bindingId, missing],
    enabled: !!data && missing.length > 0,
    gcTime: 0, retry: false, staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const needed = new Set(missing);
      const found: VideoItem[] = [];
      // Search only the regular authorized catalogue. Never ask for an
      // arbitrary path reconstructed from a remote record.
      let offset = 0;
      while (needed.size && !signal.aborted) {
        const page = await listVideos('', offset, 100, signal);
        for (const movie of page.items) {
          const key = videoKey(movie);
          if (key && needed.delete(key)) found.push(movie);
        }
        if (page.nextOffset === null || page.nextOffset <= offset) break;
        offset = page.nextOffset;
      }
      return found;
    },
  });
  const records = useMemo(() => {
    if (!data) return deviceRecords;
    const known = catalog(data);
    for (const item of matches.data ?? []) {
      const key = videoKey(item);
      if (key) known.set(key, item);
    }
    return videoRecords(data, playing ? [...known.values(), playing] : known.values());
  }, [deviceRecords, data, playing, matches.data, version]);

  const save = useCallback(
    (item: VideoItem, position: number, duration: number) => {
      if (data) progress(data, item, position, duration, guard);
      else store?.save(item, position, duration);
    },
    [data, guard, store],
  );
  const toggleFavorite = useCallback(
    (item: VideoItem) => {
      if (data) return favorite(data, item);
      store?.toggleFavorite(item);
      return !!store;
    },
    [data, store],
  );
  const remove = useCallback(
    (path: string) => {
      if (!data) return store?.remove(path);
      const record = records.find(item => item.path === path);
      const key = record && videoKey(record);
      if (key) removeVideo(data, key);
    },
    [data, records, store],
  );
  const clearHistory = useCallback(() => {
    if (!data) return store?.clearHistory();
    for (const key of videoKeys(data)) {
      if (data.get('history', key) || data.get('playback', key)) removeVideo(data, key);
    }
  }, [data, store]);

  return {
    ready: (!!data && !(browse && missing.length && matches.isPending)) || store !== null,
    owner: me?.bindingId ?? (local ? scope?.key ?? '' : ''),
    profile: me?.name,
    paused: waiting && message ? message : undefined,
    records,
    save,
    toggleFavorite,
    remove,
    clearHistory,
  };
}
