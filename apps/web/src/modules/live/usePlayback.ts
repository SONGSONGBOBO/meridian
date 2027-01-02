import { useEffect, useRef, useState, type RefObject } from 'react';
import { getRuntime } from '../../lib/runtime';
import { liveApi } from './api';
import { useLive } from './context';
import { attachMedia } from './media';
import { attempts, type Selection } from './policy';
import { openSession, type MediaControl, type PlaybackInfo } from './session';
import type { Channel } from './types';

export function usePlayback(choice: Selection | null, channel: Channel | undefined, watched: (id: string) => void) {
  const { catalog } = useLive();
  const video = useRef<HTMLVideoElement>(null);
  const session = useRef<MediaControl | null>(null);
  const [info, setInfo] = useState<PlaybackInfo | null>(null);
  const [restart, setRestart] = useState(0);
  const workspace = catalog.workspaceId;
  const queue = choice ? attempts(choice, channel, catalog.ffmpeg, catalog.settings.software) : [];
  // Periodic catalog updates and programme changes must never restart a show.
  const plan = JSON.stringify(queue);
  useEffect(() => {
    const node = video.current;
    setInfo(null);
    if (!node || !choice || !queue.length) return;
    let seen = false;
    const handle = openSession({
      queue,
      play: (body, signal) => liveApi.play(workspace, body, signal),
      release: id => liveApi.stop(workspace, id),
      attach: (ticket, request, update, fail) =>
        attachMedia(node, getRuntime().apiBase + ticket.path, ticket, request, update, fail),
      changed: state => {
        setInfo(state);
        if (!seen && state.firstFrameMs !== undefined && !choice.recordingId) {
          seen = true;
          watched(choice.channelId);
        }
      },
    });
    session.current = handle;
    const hidden = () => handle.close();
    const shown = (event: PageTransitionEvent) => {
      if (event.persisted) setRestart(value => value + 1);
    };
    window.addEventListener('pagehide', hidden);
    window.addEventListener('pageshow', shown);
    return () => {
      window.removeEventListener('pagehide', hidden);
      window.removeEventListener('pageshow', shown);
      handle.close();
      session.current = null;
    };
  }, [workspace, plan, choice, watched, restart]);

  function seek(target: number) {
    const node = video.current;
    if (!node || !info?.end || !Number.isFinite(target)) return;
    node.currentTime = Math.max(info.start ?? 0, Math.min(info.end, target));
  }
  return {
    video, info, seek,
    toggle: () => session.current?.toggle(),
    retry: () => setRestart(value => value + 1),
  };
}

export function useFullscreen(stage: RefObject<HTMLDivElement | null>, video: RefObject<HTMLVideoElement | null>) {
  const [native, setNative] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const changed = () => setNative(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(false); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [expanded]);
  async function fullscreen() {
    if (expanded) return setExpanded(false);
    if (document.fullscreenElement) return document.exitFullscreen().catch(() => {});
    try {
      if (stage.current?.requestFullscreen) return await stage.current.requestFullscreen();
      const media = video.current as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
      if (media?.webkitEnterFullscreen) return media.webkitEnterFullscreen();
    } catch { /* The desktop WebView may not expose native fullscreen. */ }
    setExpanded(true);
  }
  return { full: expanded || native, expanded, fullscreen };
}
