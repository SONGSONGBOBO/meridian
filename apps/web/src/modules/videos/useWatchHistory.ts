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

export function useWatchHistory(system: SystemInfo): {
  ready: boolean;
  records: WatchRecord[];
  save: (item: VideoItem, position: number, duration: number) => void;
  toggleFavorite: (item: VideoItem) => void;
  remove: (path: string) => void;
  clearHistory: () => void;
} {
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
    enabled: Boolean(workspaceId),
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
    () => (scope ? acquireStore(scope.key, scope.memoryOnly) : null),
    [scope],
  );

  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : noopSubscribe(listener)),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot() : EMPTY_RECORDS),
    [store],
  );
  const records = useSyncExternalStore(subscribe, getSnapshot, emptySnapshot);

  const save = useCallback(
    (item: VideoItem, position: number, duration: number) => {
      store?.save(item, position, duration);
    },
    [store],
  );
  const toggleFavorite = useCallback(
    (item: VideoItem) => {
      store?.toggleFavorite(item);
    },
    [store],
  );
  const remove = useCallback(
    (path: string) => {
      store?.remove(path);
    },
    [store],
  );
  const clearHistory = useCallback(() => {
    store?.clearHistory();
  }, [store]);

  return {
    ready: store !== null,
    records,
    save,
    toggleFavorite,
    remove,
    clearHistory,
  };
}
