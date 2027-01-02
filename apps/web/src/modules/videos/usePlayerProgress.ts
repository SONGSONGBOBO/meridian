import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { VideoItem } from './model';

export interface PlayerProgressHistory {
  ready: boolean;
  owner?: string;
  save: (item: VideoItem, position: number, duration: number) => void;
}

interface UsePlayerProgressOptions {
  enabled: boolean;
  item?: VideoItem;
  history: PlayerProgressHistory;
  videoRef: RefObject<HTMLVideoElement | null>;
  sessionKey: string;
}

export function usePlayerProgress({
  enabled,
  item,
  history,
  videoRef,
  sessionKey,
}: UsePlayerProgressOptions): void {
  const historyRef = useRef(history);
  historyRef.current = history;

  useLayoutEffect(() => {
    if (!enabled || !item || !sessionKey) return;
    if (item.size === undefined || item.modifiedAt === undefined) return;
    const video = videoRef.current;
    if (!video) return;

    const savedItem = item;
    let owner = historyRef.current.ready ? historyRef.current.owner : undefined;
    let metadataReady = video.readyState >= 1;
    let hasStarted = metadataReady && video.currentTime > 0.25;
    let lastSavedPosition = Number.NaN;
    let timer: number | null = null;

    const save = (position: number = video.currentTime) => {
      if (!metadataReady || video.readyState < 1) return;
      const currentHistory = historyRef.current;
      if (!currentHistory.ready) return;
      owner ??= currentHistory.owner;
      if (owner !== currentHistory.owner) return;
      if (!Number.isFinite(video.duration) || video.duration <= 0) return;
      if (!Number.isFinite(position) || position < 0) return;
      const clamped = Math.min(position, video.duration);
      if (clamped <= 0.25 && !hasStarted) return;
      if (
        Number.isFinite(lastSavedPosition) &&
        Math.abs(clamped - lastSavedPosition) < 0.25
      ) {
        return;
      }
      lastSavedPosition = clamped;
      currentHistory.save(savedItem, clamped, video.duration);
    };

    const startTimer = () => {
      if (timer !== null) return;
      timer = window.setInterval(() => {
        if (metadataReady && !video.paused && !video.ended && video.readyState >= 2) {
          save();
        }
      }, 10_000);
    };

    const onLoadedMetadata = () => {
      if (video.readyState < 1) return;
      metadataReady = true;
      if (video.currentTime > 0.25) hasStarted = true;
      startTimer();
    };
    const onPlaying = () => {
      if (!metadataReady) return;
      hasStarted = true;
      startTimer();
    };
    const onTimeUpdate = () => {
      if (metadataReady && video.currentTime > 0.25) hasStarted = true;
    };
    const onPause = () => {
      if (!metadataReady) return;
      if (video.ended && Number.isFinite(video.duration) && video.duration > 0) {
        save(video.duration);
      } else {
        save();
      }
    };
    const onEnded = () => {
      if (!metadataReady) return;
      hasStarted = true;
      if (Number.isFinite(video.duration) && video.duration > 0) save(video.duration);
    };
    const onSeeked = () => {
      if (!metadataReady) return;
      if (video.currentTime > 0.25) hasStarted = true;
      if (video.paused) save();
    };
    const onError = () => {
      if (metadataReady && hasStarted) save();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') save();
    };
    const onPageHide = () => save();

    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onEnded);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    if (metadataReady) startTimer();

    return () => {
      if (timer !== null) window.clearInterval(timer);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      if (metadataReady && video.readyState >= 1) save();
    };
  }, [enabled, item?.path, item?.size, item?.modifiedAt, sessionKey, videoRef]);
}
