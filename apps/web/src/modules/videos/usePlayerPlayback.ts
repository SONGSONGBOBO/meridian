import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { toast } from 'sonner';
import { PLAYBACK_RATES, arrowSeekDelta, mediaErrorMessage } from './WatchUtils';

interface UsePlayerPlaybackOptions {
  videoRef: RefObject<HTMLVideoElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  sessionKey: string;
  historyReady: boolean;
  fromStart: boolean;
  resumeSeconds: number;
  rate: number;
  setRate: (rate: number) => void;
  onEnded?: () => void | Promise<void>;
  onPrev?: () => void | Promise<void>;
  onNext?: () => void | Promise<void>;
  onBack?: () => void;
  diagnoseError?: (signal: AbortSignal) => Promise<string | null>;
}

export interface PlayerVideoEvents {
  onLoadedMetadata: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onPlay: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onPause: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onPlaying: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onWaiting: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onCanPlay: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onError: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onEnded: (event: SyntheticEvent<HTMLVideoElement>) => void;
}

export interface PlayerPlaybackController {
  videoEvents: PlayerVideoEvents;
  metadataReady: boolean;
  playing: boolean;
  buffering: boolean;
  blocked: boolean;
  error: string | null;
  aspectRatio: number | null;
  fullscreen: boolean;
  play: () => void;
  togglePlay: () => void;
  seekBy: (delta: number) => void;
  restart: () => void;
  setRate: (nextRate: number) => void;
  toggleFullscreen: () => void;
}

interface PlaybackState {
  key: string;
  metadataReady: boolean;
  playing: boolean;
  buffering: boolean;
  blocked: boolean;
  error: string | null;
  aspectRatio: number | null;
}

interface ResumeSession {
  key: string;
  applied: boolean;
  diagnostic: AbortController | null;
}

export function usePlayerPlayback({
  videoRef,
  stageRef,
  sessionKey,
  historyReady,
  fromStart,
  resumeSeconds,
  rate,
  setRate: persistRate,
  onEnded,
  onPrev,
  onNext,
  onBack,
  diagnoseError,
}: UsePlayerPlaybackOptions): PlayerPlaybackController {
  const [state, setState] = useState<PlaybackState>({
    key: '',
    metadataReady: false,
    playing: false,
    buffering: false,
    blocked: false,
    error: null,
    aspectRatio: null,
  });
  const [fullscreen, setFullscreen] = useState(false);

  const configRef = useRef({
    historyReady,
    fromStart,
    resumeSeconds,
    rate,
    setRate: persistRate,
    onEnded,
    onPrev,
    onNext,
    onBack,
    diagnoseError,
  });
  configRef.current = {
    historyReady,
    fromStart,
    resumeSeconds,
    rate,
    setRate: persistRate,
    onEnded,
    onPrev,
    onNext,
    onBack,
    diagnoseError,
  };

  const sessionRef = useRef<ResumeSession>({
    key: '',
    applied: false,
    diagnostic: null,
  });
  const historyFallbackRef = useRef<number | null>(null);

  const ensureSession = useCallback((key: string): ResumeSession => {
    if (sessionRef.current.key !== key) {
      sessionRef.current.diagnostic?.abort();
      sessionRef.current = { key, applied: false, diagnostic: null };
    }
    return sessionRef.current;
  }, []);

  const clearHistoryFallback = useCallback(() => {
    if (historyFallbackRef.current !== null) {
      window.clearTimeout(historyFallbackRef.current);
      historyFallbackRef.current = null;
    }
  }, []);

  const updateFor = useCallback(
    (key: string, patch: Partial<Omit<PlaybackState, 'key'>>) => {
      setState((previous) => {
        const base: PlaybackState =
          previous.key === key
            ? previous
            : {
                key,
                metadataReady: false,
                playing: false,
                buffering: false,
                blocked: false,
                error: null,
                aspectRatio: null,
              };
        const next = { ...base, ...patch, key };
        if (
          previous.key === next.key &&
          previous.metadataReady === next.metadataReady &&
          previous.playing === next.playing &&
          previous.buffering === next.buffering &&
          previous.blocked === next.blocked &&
          previous.error === next.error &&
          previous.aspectRatio === next.aspectRatio
        ) {
          return previous;
        }
        return next;
      });
    },
    [],
  );

  const safePlay = useCallback(
    (video: HTMLVideoElement, key: string) => {
      try {
        const result = video.play();
        if (result && typeof result.catch === 'function') {
          void result.catch((caught: unknown) => {
            if (sessionRef.current.key !== key || videoRef.current !== video) return;
            const name =
              caught && typeof caught === 'object'
                ? (caught as { name?: unknown }).name
                : undefined;
            if (name === 'NotAllowedError') {
              updateFor(key, { blocked: true, playing: false });
            } else if (name !== 'AbortError') {
              updateFor(key, {
                error: mediaErrorMessage(video.error?.code),
                playing: false,
                buffering: false,
              });
            }
          });
        }
      } catch {
        if (videoRef.current === video) {
          updateFor(key, {
            error: mediaErrorMessage(video.error?.code),
            playing: false,
            buffering: false,
          });
        }
      }
    },
    [updateFor, videoRef],
  );

  const applyResumeAndPlay = useCallback(
    (video: HTMLVideoElement, key: string) => {
      const config = configRef.current;
      const session = ensureSession(key);
      if (session.applied) return;
      if (!config.fromStart && !config.historyReady) {
        if (historyFallbackRef.current === null) {
          historyFallbackRef.current = window.setTimeout(() => {
            historyFallbackRef.current = null;
            if (videoRef.current !== video || sessionRef.current.key !== key) return;
            const active = ensureSession(key);
            if (active.applied) return;
            active.applied = true;
            try {
              video.playbackRate = configRef.current.rate;
            } catch {
              return;
            }
            safePlay(video, key);
          }, 1500);
        }
        return;
      }
      clearHistoryFallback();
      session.applied = true;
      if (
        !config.fromStart &&
        Number.isFinite(config.resumeSeconds) &&
        config.resumeSeconds > 0
      ) {
        const duration = video.duration;
        if (!Number.isFinite(duration) || config.resumeSeconds < duration - 0.75) {
          try {
            video.currentTime = config.resumeSeconds;
          } catch {
            return;
          }
        }
      }
      try {
        video.playbackRate = config.rate;
      } catch {
        return;
      }
      safePlay(video, key);
    },
    [clearHistoryFallback, ensureSession, safePlay, videoRef],
  );

  useEffect(() => {
    ensureSession(sessionKey);
    return () => {
      clearHistoryFallback();
      if (sessionRef.current.key === sessionKey) {
        sessionRef.current.diagnostic?.abort();
        sessionRef.current.diagnostic = null;
      }
    };
  }, [clearHistoryFallback, ensureSession, sessionKey]);

  const current = state.key === sessionKey ? state : null;
  const metadataReady = current?.metadataReady ?? false;
  const playing = current?.playing ?? false;
  const buffering = current?.buffering ?? false;
  const blocked = current?.blocked ?? false;
  const error = current?.error ?? null;
  const aspectRatio = current?.aspectRatio ?? null;

  useEffect(() => {
    if (!metadataReady) return;
    const video = videoRef.current;
    if (!video) return;
    if (!fromStart && !historyReady) return;
    applyResumeAndPlay(video, sessionKey);
  }, [
    metadataReady,
    fromStart,
    historyReady,
    resumeSeconds,
    sessionKey,
    videoRef,
    applyResumeAndPlay,
  ]);

  const handleLoadedMetadata = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      if (video !== videoRef.current) return;
      ensureSession(sessionKey);
      const nextAspect =
        video.videoWidth > 0 && video.videoHeight > 0
          ? video.videoWidth / video.videoHeight
          : null;
      updateFor(sessionKey, {
        metadataReady: true,
        buffering: false,
        aspectRatio: nextAspect,
      });
      try {
        video.playbackRate = configRef.current.rate;
      } catch {
        return;
      }
      applyResumeAndPlay(video, sessionKey);
    },
    [applyResumeAndPlay, ensureSession, sessionKey, updateFor, videoRef],
  );

  const handlePlay = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget !== videoRef.current) return;
      ensureSession(sessionKey).applied = true;
      clearHistoryFallback();
      updateFor(sessionKey, { playing: true, blocked: false, buffering: false });
    },
    [clearHistoryFallback, ensureSession, sessionKey, updateFor, videoRef],
  );

  const handlePause = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget !== videoRef.current) return;
      updateFor(sessionKey, { playing: false, buffering: false });
    },
    [sessionKey, updateFor, videoRef],
  );

  const handlePlaying = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget !== videoRef.current) return;
      ensureSession(sessionKey).applied = true;
      clearHistoryFallback();
      updateFor(sessionKey, { playing: true, blocked: false, buffering: false });
    },
    [clearHistoryFallback, ensureSession, sessionKey, updateFor, videoRef],
  );

  const handleWaiting = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      if (video !== videoRef.current || video.paused || video.ended) return;
      updateFor(sessionKey, { buffering: true });
    },
    [sessionKey, updateFor, videoRef],
  );

  const handleCanPlay = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget !== videoRef.current) return;
      updateFor(sessionKey, { buffering: false });
    },
    [sessionKey, updateFor, videoRef],
  );

  const handleError = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      const video = event.currentTarget;
      if (video !== videoRef.current) return;
      const mediaError = video.error;
      if (!mediaError || mediaError.code === 1) return;
      updateFor(sessionKey, {
        error: mediaErrorMessage(mediaError.code),
        playing: false,
        buffering: false,
        blocked: false,
      });
      const session = ensureSession(sessionKey);
      session.diagnostic?.abort();
      const controller = new AbortController();
      session.diagnostic = controller;
      const diagnose = configRef.current.diagnoseError;
      if (!diagnose) return;
      void diagnose(controller.signal)
        .then((message) => {
          if (
            !message ||
            controller.signal.aborted ||
            sessionRef.current.key !== sessionKey
          ) {
            return;
          }
          updateFor(sessionKey, { error: message });
        })
        .catch(() => undefined)
        .finally(() => {
          if (
            sessionRef.current.key === sessionKey &&
            sessionRef.current.diagnostic === controller
          ) {
            sessionRef.current.diagnostic = null;
          }
        });
    },
    [ensureSession, sessionKey, updateFor, videoRef],
  );

  const handleEnded = useCallback(
    (event: SyntheticEvent<HTMLVideoElement>) => {
      if (event.currentTarget !== videoRef.current) return;
      updateFor(sessionKey, { playing: false, buffering: false });
      void Promise.resolve()
        .then(() => configRef.current.onEnded?.())
        .catch(() => undefined);
    },
    [sessionKey, updateFor, videoRef],
  );

  const play = useCallback(() => {
    const video = videoRef.current;
    if (!video || !metadataReady) return;
    const session = ensureSession(sessionKey);
    if (!session.applied) {
      session.applied = true;
      clearHistoryFallback();
    }
    safePlay(video, sessionKey);
  }, [
    clearHistoryFallback,
    ensureSession,
    metadataReady,
    safePlay,
    sessionKey,
    videoRef,
  ]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || !metadataReady) return;
    const session = ensureSession(sessionKey);
    if (!session.applied) {
      session.applied = true;
      clearHistoryFallback();
    }
    if (video.paused || video.ended) {
      if (video.ended) {
        try {
          video.currentTime = 0;
        } catch {
          return;
        }
      }
      safePlay(video, sessionKey);
    } else {
      video.pause();
    }
  }, [
    clearHistoryFallback,
    ensureSession,
    metadataReady,
    safePlay,
    sessionKey,
    videoRef,
  ]);

  const seekBy = useCallback(
    (delta: number) => {
      const video = videoRef.current;
      if (!video || !metadataReady) return;
      const duration =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
      const requested = video.currentTime + delta;
      const next =
        duration === null ? Math.max(0, requested) : Math.min(duration, Math.max(0, requested));
      try {
        video.currentTime = next;
      } catch {
        return;
      }
    },
    [metadataReady, videoRef],
  );

  const restart = useCallback(() => {
    const video = videoRef.current;
    if (!video || !metadataReady) return;
    const session = ensureSession(sessionKey);
    session.applied = true;
    clearHistoryFallback();
    try {
      video.currentTime = 0;
    } catch {
      return;
    }
    safePlay(video, sessionKey);
  }, [
    clearHistoryFallback,
    ensureSession,
    metadataReady,
    safePlay,
    sessionKey,
    videoRef,
  ]);

  const setRate = useCallback(
    (nextRate: number) => {
      if (!PLAYBACK_RATES.some((allowed) => allowed === nextRate)) return;
      configRef.current.setRate(nextRate);
      const video = videoRef.current;
      if (!video) return;
      try {
        video.playbackRate = nextRate;
      } catch {
        return;
      }
    },
    [videoRef],
  );

  const toggleFullscreen = useCallback(() => {
    const run = async () => {
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
          return;
        }
        const stage = stageRef.current;
        if (stage && typeof stage.requestFullscreen === 'function') {
          await stage.requestFullscreen();
          return;
        }
        const video = videoRef.current as
          | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
          | null;
        if (video?.webkitEnterFullscreen) {
          video.webkitEnterFullscreen();
          return;
        }
        toast.error('当前浏览器不支持全屏播放。');
      } catch {
        toast.error('无法进入全屏，请使用视频自带的播放控件。');
      }
    };
    void run();
  }, [stageRef, videoRef]);

  useEffect(() => {
    const syncFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', syncFullscreen);
    syncFullscreen();
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const actionsRef = useRef({
    togglePlay,
    seekBy,
    toggleFullscreen,
  });
  actionsRef.current = { togglePlay, seekBy, toggleFullscreen };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target?.isContentEditable ||
        target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }
      const key = event.key;
      if (key === 'Escape') {
        if (document.fullscreenElement) return;
        event.preventDefault();
        configRef.current.onBack?.();
        return;
      }
      const lower = key.toLowerCase();
      const interactive = Boolean(
        target?.closest('button,a,[role="button"],[role="menuitem"]'),
      );
      if ((key === ' ' || key === 'Enter' || lower === 'k') && interactive) return;
      const arrowDelta = arrowSeekDelta(key, event.shiftKey);
      if (arrowDelta !== null) {
        event.preventDefault();
        actionsRef.current.seekBy(arrowDelta);
        return;
      }
      if (key === ' ' || lower === 'k') {
        if (event.repeat) return;
        event.preventDefault();
        actionsRef.current.togglePlay();
        return;
      }
      if (lower === 'j') {
        event.preventDefault();
        actionsRef.current.seekBy(-10);
        return;
      }
      if (lower === 'l') {
        event.preventDefault();
        actionsRef.current.seekBy(10);
        return;
      }
      if (lower === 'p') {
        if (event.repeat) return;
        event.preventDefault();
        void configRef.current.onPrev?.();
        return;
      }
      if (lower === 'n') {
        if (event.repeat) return;
        event.preventDefault();
        void configRef.current.onNext?.();
        return;
      }
      if (lower === 'f') {
        if (event.repeat) return;
        event.preventDefault();
        actionsRef.current.toggleFullscreen();
        return;
      }
      if (lower === 'm') {
        if (event.repeat) return;
        const video = videoRef.current;
        if (!video) return;
        event.preventDefault();
        video.muted = !video.muted;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [videoRef]);

  return {
    videoEvents: {
      onLoadedMetadata: handleLoadedMetadata,
      onPlay: handlePlay,
      onPause: handlePause,
      onPlaying: handlePlaying,
      onWaiting: handleWaiting,
      onCanPlay: handleCanPlay,
      onError: handleError,
      onEnded: handleEnded,
    },
    metadataReady,
    playing,
    buffering,
    blocked,
    error,
    aspectRatio,
    fullscreen,
    play,
    togglePlay,
    seekBy,
    restart,
    setRate,
    toggleFullscreen,
  };
}
