import { useQuery, type QueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { MediaSourceStatus } from '../../lib/types';
import { useEventsOnline } from '../../hooks/useServerEvents';
import { mediaSourcePollInterval } from './model';

export function mediaSourceStatusKey(workspaceId: string) {
  return ['media-sources', workspaceId] as const;
}

export function storeMediaSourceStatus(
  queryClient: QueryClient,
  workspaceId: string,
  status: MediaSourceStatus,
): void {
  queryClient.setQueryData(mediaSourceStatusKey(workspaceId), status);
}

export function useMediaSourceStatus(
  workspaceId: string,
  {
    enabled = true,
    pollWhenWatching = false,
    localAccess = false,
  }: {
    enabled?: boolean;
    pollWhenWatching?: boolean;
    localAccess?: boolean;
  } = {},
) {
  const online = useEventsOnline();
  const allowed = enabled && localAccess;
  return useQuery({
    queryKey: mediaSourceStatusKey(workspaceId),
    queryFn: api.mediaSources.status,
    enabled: allowed,
    staleTime: 1_500,
    refetchInterval: (query) =>
      allowed
        ? mediaSourcePollInterval(query.state.data, online, pollWhenWatching)
        : false,
    refetchIntervalInBackground: false,
  });
}
