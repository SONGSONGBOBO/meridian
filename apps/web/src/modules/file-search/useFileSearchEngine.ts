import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { request } from '../../lib/api.ts';
import type { FileSearchEngine } from '../../lib/types.ts';
import {
  FILE_SEARCH_ENGINE_CHANGE_EVENT,
  fileSearchEngineStorageKey as storageKeyForCapabilities,
  normalizeFileSearchEngine,
  readFileSearchEngine,
  writeFileSearchEngine,
} from './engine.ts';

type CapabilitiesPayload = {
  serverId?: string;
  rootId?: string;
};

export interface FileSearchEnginePreference {
  ready: boolean;
  engine: FileSearchEngine;
  setEngine: (engine: FileSearchEngine) => void;
}

export function useFileSearchEngine({
  workspaceId,
  localAccess,
}: {
  workspaceId: string;
  localAccess: boolean;
}): FileSearchEnginePreference {
  const capabilitiesQuery = useQuery({
    queryKey: ['file-search-capabilities', workspaceId],
    queryFn: ({ signal }) => request<CapabilitiesPayload>('/api/capabilities', { signal }),
    enabled: localAccess && Boolean(workspaceId),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });
  const storageKey = useMemo(
    () => storageKeyForCapabilities(capabilitiesQuery.data),
    [capabilitiesQuery.data],
  );
  const [preference, setPreference] = useState<{
    storageKey: string | null;
    engine: FileSearchEngine;
    hydrated: boolean;
  }>({ storageKey: null, engine: 'auto', hydrated: !localAccess });

  useEffect(() => {
    if (!localAccess || capabilitiesQuery.isPending) return;
    setPreference({
      storageKey,
      engine: readFileSearchEngine(storageKey),
      hydrated: true,
    });
  }, [capabilitiesQuery.isPending, localAccess, storageKey]);

  useEffect(() => {
    if (!localAccess || !storageKey) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) {
        setPreference({
          storageKey,
          engine: readFileSearchEngine(storageKey),
          hydrated: true,
        });
      }
    };
    const onLocal = (event: Event) => {
      const detail = (
        event as CustomEvent<{ storageKey?: string | null; engine?: unknown }>
      ).detail;
      if (detail?.storageKey === storageKey) {
        setPreference({
          storageKey,
          engine: normalizeFileSearchEngine(detail.engine),
          hydrated: true,
        });
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(FILE_SEARCH_ENGINE_CHANGE_EVENT, onLocal);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(FILE_SEARCH_ENGINE_CHANGE_EVENT, onLocal);
    };
  }, [localAccess, storageKey]);

  const update = useCallback(
    (next: FileSearchEngine) => {
      if (!localAccess) return;
      const engine = writeFileSearchEngine(storageKey, next);
      setPreference({ storageKey, engine, hydrated: true });
    },
    [localAccess, storageKey],
  );

  const waitingForIdentity = localAccess && capabilitiesQuery.isPending;
  const ready =
    !localAccess ||
    (!waitingForIdentity &&
      preference.hydrated &&
      preference.storageKey === storageKey);
  return {
    ready,
    engine: ready ? preference.engine : 'auto',
    setEngine: update,
  };
}
