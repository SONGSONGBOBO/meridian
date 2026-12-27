import { useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api } from '../lib/api';
import { invalidation } from './eventPolicy';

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
    let connected = false;
    const timers = new Map<string, number>();

    const schedule = (bucket: string, keys: QueryKey[], delay: number) => {
      const existing = timers.get(bucket);
      if (existing) window.clearTimeout(existing);
      timers.set(
        bucket,
        window.setTimeout(() => {
          timers.delete(bucket);
          for (const queryKey of keys) void queryClient.invalidateQueries(invalidation(bucket, queryKey));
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
          schedule('download', [['downloads']], 120);
          break;
        case 'history':
          schedule('history', [['history'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'files':
          schedule('files', [['files'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'library-scan':
          if (!timers.has('library-scan')) schedule('library-scan', [['library-scan']], 90);
          break;
        case 'library':
          schedule('library', [['library'], ['files', 'facets'], ['overview']], 120);
          break;
        case 'settings':
          schedule('settings', [['settings'], ['system'], ['overview'], ['files', 'list', '@locations']], 90);
          break;
        case 'books':
          schedule('books', [['books']], 300);
          break;
        case 'clipboard':
          schedule('clipboard', [['clipboard']], 120);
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
              ['library-scan'],
              ['books'],
              ['system'],
              ['clipboard'],
            ],
            120,
          );
      }
    };

    const connect = () => {
      if (stopped) return;
      setStatus('connecting');
      source = new EventSource(api.eventsUrl());
      source.onopen = () => {
        setStatus('online');
        if (connected) handleKind('refresh');
        connected = true;
      };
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
