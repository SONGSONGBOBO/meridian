import { browserClock, type SamplerClock } from './cadence.ts';
import {
  deferFrameGate,
  finishFrameGate,
  frameGateTick,
  nextFrameDelay,
  presentedFrameIdentity,
  type FrameGate,
} from './logic.ts';

export interface CaptureTick {
  video: HTMLVideoElement;
  gate: FrameGate;
  checkContent: boolean;
  captureStartedAt: number;
  capturedAt: number;
}

interface SchedulerOptions {
  video: HTMLVideoElement;
  gate: FrameGate;
  mode: 'video' | 'display';
  active: () => boolean;
  onFrame: (tick: CaptureTick) => Promise<void>;
  onPause: () => void;
  onSeek: () => void;
  onSize: (width: number, height: number) => void;
  clock?: SamplerClock;
}

export interface VideoScheduler {
  reschedule: () => void;
  dispose: () => void;
}

/**
 * Schedule only the next needed presentation. Wait for either the rate
 * deadline or a fresh presentation, never a polling loop and a callback at once.
 * No DOM listener, timer or in-flight completion survives disposal.
 */
export function createVideoScheduler(options: SchedulerOptions): VideoScheduler {
  const { video, gate, mode, clock = browserClock } = options;
  let disposed = false;
  let initialDisplay = mode === 'display';
  let cancelTimer: (() => void) | null = null;
  let presentation: number | null = null;
  let lastCount = 0;
  let lastKey: string | null = null;

  function ready() {
    return (
      !disposed && options.active() && !gate.inFlight && video.readyState >= 2 &&
      video.videoWidth > 0 && video.videoHeight > 0 &&
      (mode === 'display' || (!video.paused && !video.ended && !video.seeking))
    );
  }

  function presentedCount() {
    const quality = video.getVideoPlaybackQuality?.();
    return quality ? Math.max(0, quality.totalVideoFrames - (quality.droppedVideoFrames ?? 0)) : 0;
  }

  function cancelWait() {
    cancelTimer?.();
    cancelTimer = null;
    if (presentation === null) return;
    const handle = presentation;
    presentation = null;
    try {
      video.cancelVideoFrameCallback(handle);
    } catch {
      // The element may already have detached.
    }
  }

  function launch(key: string | null, compare: boolean) {
    if (!ready()) return;
    const at = clock.now();
    if (key !== null && key === lastKey) {
      deferFrameGate(gate, at);
      schedule();
      return;
    }
    if (frameGateTick(gate, at) !== 'capture') {
      schedule();
      return;
    }
    lastKey = key;
    lastCount = presentedCount();
    if (mode === 'display') options.onSize(video.videoWidth, video.videoHeight);
    void options.onFrame({
      video,
      gate,
      checkContent: compare || mode === 'display',
      captureStartedAt: at,
      capturedAt: Date.now(),
    }).finally(() => {
      finishFrameGate(gate);
      schedule();
    });
  }

  function schedule() {
    if (!ready() || cancelTimer || presentation !== null) return;
    const delay = nextFrameDelay(gate, clock.now());
    if (delay === null) return;
    if (delay > 0) {
      cancelTimer = clock.after(() => {
        cancelTimer = null;
        schedule();
      }, delay);
      return;
    }
    const supportsCallback =
      typeof video.requestVideoFrameCallback === 'function' &&
      typeof video.cancelVideoFrameCallback === 'function';
    const count = presentedCount();
    // The video can advance while the rate timer or inference is pending.
    // Use that presentation now instead of adding another display period.
    if (initialDisplay || !supportsCallback || (count > 0 && count !== lastCount)) {
      initialDisplay = false;
      const key = supportsCallback && count > 0
        ? presentedFrameIdentity({ presentedFrames: count })
        : presentedFrameIdentity({ currentTime: video.currentTime });
      launch(key, !supportsCallback || key === null);
      return;
    }
    const handle = video.requestVideoFrameCallback((_now, metadata) => {
      if (presentation !== handle) return;
      presentation = null;
      if (!ready()) return;
      const key = presentedFrameIdentity({
        mediaTime: metadata?.mediaTime,
        presentedFrames: metadata?.presentedFrames,
        currentTime: video.currentTime,
      });
      launch(key, key === null);
    });
    presentation = handle;
  }

  function pause() {
    cancelWait();
    options.onPause();
  }

  function seek() {
    pause();
    lastCount = 0;
    lastKey = null;
    options.onSeek();
  }

  const playbackEvents = ['loadeddata', 'canplay', 'playing', 'play', 'seeked', 'resize'] as const;
  for (const event of playbackEvents) video.addEventListener(event, schedule);
  if (mode === 'video') {
    video.addEventListener('pause', pause);
    video.addEventListener('seeking', seek);
  }
  return {
    reschedule() {
      cancelWait();
      schedule();
    },
    dispose() {
      disposed = true;
      cancelWait();
      for (const event of playbackEvents) video.removeEventListener(event, schedule);
      video.removeEventListener('pause', pause);
      video.removeEventListener('seeking', seek);
    },
  };
}
