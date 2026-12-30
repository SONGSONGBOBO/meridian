import { useEffect, useRef } from 'react';
import { api } from '../../lib/api';
import {
  PLAYBACK_LEASE_RENEW_MS,
  createPlaybackSessionId,
  playbackLeaseRequest,
} from './playbackLease';

function sendLease(
  action: 'playing' | 'stopped',
  session: string,
): void {
  void api.mediaSources.index(playbackLeaseRequest(action, session)).catch(() => undefined);
}

export function usePlaybackLease({
  enabled,
  playing,
  localAccess,
}: {
  enabled: boolean;
  playing: boolean;
  localAccess: boolean;
}): void {
  const sessionRef = useRef<string | null>(null);
  const reportingRef = useRef(false);

  useEffect(() => {
    if (!enabled || !localAccess || !playing) return;
    if (!sessionRef.current) sessionRef.current = createPlaybackSessionId();
    const session = sessionRef.current;
    reportingRef.current = true;
    sendLease('playing', session);
    const renew = window.setInterval(
      () => sendLease('playing', session),
      PLAYBACK_LEASE_RENEW_MS,
    );
    const onPageHide = () => sendLease('stopped', session);
    const onPageShow = () => {
      if (reportingRef.current) sendLease('playing', session);
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.clearInterval(renew);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      if (reportingRef.current) {
        reportingRef.current = false;
        sendLease('stopped', session);
      }
    };
  }, [enabled, localAccess, playing]);
}
