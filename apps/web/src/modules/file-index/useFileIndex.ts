import { useEffect, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api.ts';
import type { FileIndexStatus } from '../../lib/types.ts';
import { fileIndexPollInterval } from './model.ts';

export function fileIndexStatusKey(workspaceId: string) {
  return ['file-index', workspaceId] as const;
}

export function storeFileIndexStatus(
  queryClient: QueryClient,
  workspaceId: string,
  status: FileIndexStatus,
): void {
  queryClient.setQueryData(fileIndexStatusKey(workspaceId), status);
}

export function useFileIndexStatus({
  workspaceId,
  localAccess,
  enabled = true,
  poll = false,
}: {
  workspaceId: string;
  localAccess: boolean;
  enabled?: boolean;
  poll?: boolean;
}) {
  const queryClient = useQueryClient();
  const allowed = enabled && localAccess;
  const queryKey = useMemo(() => fileIndexStatusKey(workspaceId), [workspaceId]);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.fileIndex.status(signal),
    enabled: allowed,
    staleTime: 1_500,
    refetchInterval: (current) =>
      allowed && poll ? fileIndexPollInterval(current.state.data) : false,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    if (!allowed) void queryClient.cancelQueries({ queryKey, exact: true });
  }, [allowed, queryClient, queryKey]);

  return query;
}
