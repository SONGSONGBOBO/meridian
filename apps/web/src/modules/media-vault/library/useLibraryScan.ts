import { useEventsOnline } from '../../../hooks/useServerEvents';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, errorMessage } from '../../../lib/api';
import type { LibraryScanProgress } from '../../../lib/types';
import { latestScan } from './scanPolicy';

export function useLibraryScan(
  workspaceId: string,
  snapshot: LibraryScanProgress | undefined,
  fetching: boolean,
  active = true,
  localAccess = false,
) {
  const online = useEventsOnline();
  const client = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [showCompletion, setShowCompletion] = useState(false);
  const key = ['library-scan', workspaceId];
  const status = useQuery({
    queryKey: key,
    queryFn: api.library.scanStatus,
    enabled: active,
    // SSE normally drives progress. Poll as a fallback for a lost connection.
    refetchInterval: query => !active
      ? false
      : latestScan(snapshot, query.state.data)?.running
        ? (online ? 4_000 : 1_500)
        : false,
    structuralSharing: (old, next) =>
      latestScan(old as LibraryScanProgress | undefined, next as LibraryScanProgress),
  });
  const scan = latestScan(snapshot, status.data);
  const scanning = starting || !!scan?.running;
  const needsUpdate = !!snapshot && !!scan && scan.contentRevision > snapshot.revision;

  // Throttle updates instead of restarting the delay for every batch. Do not
  // abort a slow page read or refetch all cached item details on progress.
  useEffect(() => {
    if (!active || fetching || !needsUpdate) return;
    const timer = window.setTimeout(() => {
      for (const section of ['overview', 'list']) {
        void client.invalidateQueries({ queryKey: ['library', section] }, { cancelRefetch: false });
      }
    }, scanning ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [active, client, fetching, needsUpdate, scanning]);

  useEffect(() => {
    if (scanning) {
      setShowCompletion(true);
      return;
    }
    if (!showCompletion) return;
    const timer = window.setTimeout(() => setShowCompletion(false), 1600);
    return () => window.clearTimeout(timer);
  }, [scanning, showCompletion]);

  const start = async () => {
    if (!active || scanning) return;
    setStarting(true);
    try {
      let next: LibraryScanProgress;
      if (localAccess) {
        const sourceStatus = await api.mediaSources.status();
        if (sourceStatus.configured) {
          if (sourceStatus.config.paths.length === 0) {
            toast.info('媒体来源为空，请先在「媒体来源」设置中添加目录');
            return;
          }
          const started = await api.mediaSources.index({ action: 'scan' });
          client.setQueryData(['media-sources', workspaceId], started);
          next = started.scan;
        } else {
          next = await api.library.scan();
        }
      } else {
        next = await api.library.scan();
      }
      client.setQueryData<LibraryScanProgress>(key, old => latestScan(old, next));
      void client.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.error('无法开始扫描', { description: errorMessage(error) });
    } finally {
      setStarting(false);
    }
  };
  return {
    scan: starting && !scan?.running ? undefined : scan,
    scanning,
    start,
    visible: scanning || (showCompletion && !!scan?.lastResult && !scan.error),
  };
}
