import { useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api } from '../lib/api';

export type ServerEventsStatus = 'connecting' | 'online' | 'offline';

/**
 * Subscribe to the backend's SSE change feed and invalidate the affected query
 * families. Bursts are coalesced per family so progress ticks stay cheap; the
 * per-card duplicate queries are only invalidated by parse/files/history
 * events (and by the queue-signature watcher in the downloads page), never by
 * every download progress tick.
 */
export function useServerEvents(enabled = true): ServerEventsStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<ServerEventsStatus>('connecting');

  useEffect(() => {
    if (!enabled) {
      setStatus('offline');
      return;
    }
    let source: EventSource | null = null;
    let retryTimer: number | undefined;
    let stopped = false;
    const timers = new Map<string, number>();

    const schedule = (bucket: string, keys: QueryKey[], delay: number) => {
      const existing = timers.get(bucket);
      if (existing) window.clearTimeout(existing);
      timers.set(
        bucket,
        window.setTimeout(() => {
          timers.delete(bucket);
          for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
        }, delay),
      );
    };

    const handleKind = (kind: string) => {
      switch (kind) {
        case 'parse':
          schedule('parse', [['parse'], ['history', 'parse'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'download':
          // Progress ticks arrive roughly every 450ms; keep this family cheap.
          schedule('download', [['downloads'], ['overview']], 120);
          break;
        case 'history':
          schedule('history', [['history'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'files':
          schedule('files', [['files'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'library':
          schedule('library', [['library'], ['files', 'facets'], ['overview']], 120);
          break;
        case 'settings':
          schedule('settings', [['settings'], ['system'], ['overview']], 90);
          break;
        default:
          schedule(
            'refresh',
            [
              ['parse'],
              ['downloads'],
              ['history'],
              ['downloads', 'check'],
              ['overview'],
              ['files'],
              ['library'],
              ['system'],
            ],
            120,
          );
      }
    };

    const connect = () => {
      if (stopped) return;
      setStatus('connecting');
      source = new EventSource(api.eventsUrl());
      source.onopen = () => setStatus('online');
      source.addEventListener('change', (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as { kind?: string };
          handleKind(payload.kind ?? 'refresh');
        } catch {
          schedule('all', [['parse'], ['downloads'], ['overview'], ['files'], ['library']], 120);
        }
      });
      source.onerror = () => {
        source?.close();
        source = null;
        if (!stopped) {
          setStatus('offline');
          retryTimer = window.setTimeout(connect, 4000);
        }
      };
    };

    connect();
    return () => {
      stopped = true;
      source?.close();
      if (retryTimer) window.clearTimeout(retryTimer);
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, [enabled, queryClient]);

  return status;
}
