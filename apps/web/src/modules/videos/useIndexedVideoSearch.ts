import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import { useDocumentVisible } from '../../hooks/useDocumentVisible.ts';
import { useBackgroundActive } from '../../platform/shell/AppShell.tsx';
import {
  indexedVideoSearchParams,
  videosFromIndexedEntries,
} from './indexedSearch.ts';

export function useIndexedVideoSearch({
  workspaceId,
  query,
  active,
  localAccess,
}: {
  workspaceId: string;
  query: string;
  active: boolean;
  localAccess: boolean;
}) {
  const queryClient = useQueryClient();
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const enabled = active && localAccess && backgroundActive && documentVisible;
  const normalizedQuery = query.trim();
  const queryKey = useMemo(
    () => ['files', 'search', 'videos-index', workspaceId, normalizedQuery] as const,
    [normalizedQuery, workspaceId],
  );
  const previousKey = useRef(queryKey);
  const searchQ = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.files.search(indexedVideoSearchParams(normalizedQuery), signal),
    enabled,
    retry: false,
  });

  useEffect(() => {
    const previous = previousKey.current;
    if (previous !== queryKey) {
      void queryClient.cancelQueries({ queryKey: previous, exact: true });
      previousKey.current = queryKey;
    }
  }, [queryClient, queryKey]);

  useEffect(() => {
    if (!enabled) {
      void queryClient.cancelQueries({ queryKey, exact: true });
    }
    return () => {
      void queryClient.cancelQueries({ queryKey, exact: true });
    };
  }, [enabled, queryClient, queryKey]);

  const items = useMemo(
    () => (enabled ? videosFromIndexedEntries(searchQ.data?.items ?? []) : []),
    [enabled, searchQ.data],
  );
  return { ...searchQ, items, enabled };
}
