export interface FrameSample {
  width: number;
  height: number;
  mediaTime: number;
  readyState: number;
  presented?: number;
  dropped?: number;
}

export interface VideoQuality {
  width: number;
  height: number;
  fps?: number;
  dropped?: number;
}

export function observeFrames(video: HTMLVideoElement, firstFrame?: () => void) {
  let callback: number | undefined;
  let presented: number | undefined;
  let offset = 0;
  if (typeof video.requestVideoFrameCallback === 'function') {
    presented = 0;
    const next: VideoFrameRequestCallback = (_, frame) => {
      const initial = presented === 0;
      // Diagnostics can be opened in the middle of a film. Exclude every
      // frame presented before this observer was attached from its FPS.
      if (initial) offset = Math.max(0, frame.presentedFrames - 1);
      presented = frame.presentedFrames - offset;
      callback = video.requestVideoFrameCallback(next);
      if (initial) firstFrame?.();
    };
    callback = video.requestVideoFrameCallback(next);
  }
  return {
    sample(): FrameSample {
      const stats = video.getVideoPlaybackQuality?.();
      return {
        width: video.videoWidth, height: video.videoHeight,
        mediaTime: video.currentTime, readyState: video.readyState,
        presented: presented ?? (stats?.totalVideoFrames ? Math.max(0, stats.totalVideoFrames - stats.droppedVideoFrames) : undefined),
        dropped: stats?.droppedVideoFrames,
      };
    },
    stop() {
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    },
  };
}

export function qualityMeter() {
  let baseline: { time: number; frames: number } | undefined;
  let fps: number | undefined;
  return (sample: FrameSample, now: number): VideoQuality => {
    const { width, height, dropped, presented } = sample;
    if (presented !== undefined) {
      if (!baseline || presented < baseline.frames) {
        fps = undefined;
        baseline = { time: now, frames: presented };
      } else if (now - baseline.time >= 1000) {
        fps = Math.round((presented - baseline.frames) * 1000 / (now - baseline.time));
        baseline = { time: now, frames: presented };
      }
    }
    return { width, height, dropped, fps };
  };
}
