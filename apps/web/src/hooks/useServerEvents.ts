import { createContext, useContext, useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api } from '../lib/api';
import { invalidation } from './eventPolicy';

export const ServerEventsContext = createContext<ServerEventsStatus>('offline');
export function useEventsOnline() {
  return useContext(ServerEventsContext) === 'online';
}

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
      // Fixed windows also flush under continuous activity.
      if (timers.has(bucket) || document.hidden) return;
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
        case 'sync':
        case 'sync-notify':
        case 'sync-sources':
          schedule('sync', [['share-groups']], 180);
          break;
        case 'device-access':
          schedule('device-access', [['system'], ['files'], ['settings'], ['share-groups'], ['directory-groups'], ['group-shortcut']], 80);
          break;
        case 'pair-request':
          schedule('pair-request', [['pair-requests']], 80);
          window.dispatchEvent(new Event('meridian:pair-request'));
          break;
        case 'parse':
          schedule('parse', [['parse'], ['history', 'parse'], ['overview']], 90);
          schedule('dedup', [['downloads', 'check']], 240);
          break;
        case 'download':
          // Progress ticks arrive roughly every 450ms; keep this family cheap.
          schedule('download', [['downloads']], 400);
          schedule('counts', [['overview']], 1800);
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
          schedule('library-scan', [['library-scan'], ['media-sources']], 90);
          break;
        case 'library':
          schedule('library', [['library'], ['media-sources'], ['files', 'facets'], ['overview']], 120);
          break;
        case 'settings':
          schedule('settings', [['settings'], ['system'], ['media-sources'], ['group-shortcut'], ['overview'], ['files', 'list', '@locations']], 90);
          break;
        case 'books':
          schedule('books', [['books']], 300);
          break;
        case 'music':
          if (__MUSIC__) schedule('music', [['music']], 220);
          break;
        case 'music-jobs':
          if (__MUSIC__ && __DOWNLOADS__) schedule('music-jobs', [['music-jobs']], 280);
          break;
        case 'book-sources':
          schedule('book-sources', [['book-sources'], ['books']], 250);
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
              ['media-sources'],
              ['books'],
              ['book-sources'],
              ['system'],
              ['group-shortcut'],
              ['share-groups'],
              ['clipboard'],
            ],
            120,
          );
      }
    };

    const disconnect = () => {
      source?.close();
      source = null;
      window.clearTimeout(retryTimer);
    };
    let failures = 0;
    const connect = () => {
      if (stopped || document.hidden || source) return;
      window.clearTimeout(retryTimer);
      setStatus('connecting');
      const current = new EventSource(api.eventsUrl());
      source = current;
      current.onopen = () => {
        if (source !== current) return;
        setStatus('online');
        failures = 0;
        if (connected) handleKind('refresh');
        connected = true;
      };
      current.addEventListener('change', (event) => {
        if (source !== current) return;
        try {
          const payload = JSON.parse((event as MessageEvent).data) as { kind?: string };
          handleKind(payload.kind ?? 'refresh');
        } catch {
          handleKind('refresh');
        }
      });
      current.onerror = () => {
        if (source !== current) return;
        disconnect();
        if (!stopped && !document.hidden) {
          setStatus('offline');
          // A closed lease or revoked device must not leave a stale session active.
          void queryClient.invalidateQueries({ queryKey: ['system'] });
          retryTimer = window.setTimeout(connect, Math.min(30_000, 2000 * 2 ** failures++));
        }
      };
    };
    const visibility = () => {
      if (document.hidden) {
        disconnect();
        for (const timer of timers.values()) window.clearTimeout(timer);
        timers.clear();
      } else {
        connected = true;
        connect();
      }
    };
    // Handle a silent, stalled EventSource after sleep or a Wi-Fi handoff.
    const recover = () => {
      if (document.hidden) return;
      disconnect();
      connected = true;
      connect();
    };
    connect();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('online', recover);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('pageshow', connect);
    return () => {
      stopped = true;
      disconnect();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('online', recover);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('pageshow', connect);
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, [enabled, queryClient]);

  return status;
}
