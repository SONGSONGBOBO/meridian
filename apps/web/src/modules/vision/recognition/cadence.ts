import type { Observation } from '../types';
import type { CapturedFrame } from './capture';
import {
  MAX_CAPTURE_FPS,
  MAX_OCR_FPS,
  effectiveRecognitionFps,
  type StreamInferSettings,
} from './logic.ts';

export const DETECTION_RATES = [0.5, 1, 2, 3, 4, 6, 8, MAX_CAPTURE_FPS] as const;
export const MAX_SKILL_FPS = 8;
export const SKILL_RATES = DETECTION_RATES.filter((value) => value <= MAX_SKILL_FPS);
export const TEXT_RATES = DETECTION_RATES.filter((value) => value <= MAX_OCR_FPS);

export interface StreamRates {
  capture: number;
  ocr: number;
}

export function streamRates(
  hasModel: boolean,
  ocrEnabled: boolean,
  detectionHz: number,
  textHz: number,
): StreamRates {
  const detector = effectiveRecognitionFps(detectionHz, false);
  const text = effectiveRecognitionFps(textHz, true);
  const capture = hasModel || !ocrEnabled ? detector : text;
  // With both enabled, OCR only samples frames already checked by detection.
  return { capture, ocr: ocrEnabled ? Math.min(capture, text) : 0 };
}

export function splitStreamSettings(settings: StreamInferSettings) {
  if (!settings.ocr || !settings.modelId) {
    return { primary: settings, text: null };
  }
  const { backend, modelId, confidence, roi } = settings;
  const primary: StreamInferSettings = { backend, modelId, confidence, ocr: false };
  // Burn has no standalone text model. Its combined path also uses Rust OCR.
  const text: StreamInferSettings = {
    backend: backend === 'burn' ? 'onnx' : backend,
    confidence,
    ocr: true,
  };
  if (roi) text.roi = roi;
  return { primary, text };
}

export interface DetectedFrame {
  frameId: number;
  frame: CapturedFrame;
  detection: Observation;
  capturedAt: number;
  captureStartedAt: number;
  revision: number;
  mediaGeneration: number;
}

/** Exactly one accepted detection and the OCR of its original JPEG. */
export interface TextSample {
  frameId: number;
  frame: CapturedFrame;
  observation: Observation;
  textMs: number;
  textBackend?: Observation['backend'];
  textProvider?: string;
  textFallback?: string;
  sceneRead: boolean;
}

export function pairObservation(source: DetectedFrame, text: Observation, sceneRead = false): TextSample {
  const { detection, capturedAt, frameId } = source;
  const blocked = detection.blocked || text.blocked;
  return {
    frameId,
    frame: source.frame,
    observation: {
      ...detection,
      capturedAt,
      blocked,
      detections: blocked ? [] : detection.detections,
      texts: blocked ? [] : text.texts,
      reason: detection.reason || text.reason,
    },
    textMs: text.latencyMs,
    textBackend: text.backend,
    textProvider: text.provider,
    textFallback: text.fallbackReason,
    sceneRead,
  };
}

export interface SamplerClock {
  now: () => number;
  after: (callback: () => void, delay: number) => () => void;
}

export const browserClock: SamplerClock = {
  now: () => performance.now(),
  after(callback, delay) {
    const timer = window.setTimeout(callback, Math.ceil(delay));
    return () => window.clearTimeout(timer);
  },
};

/**
 * At most one running consumer and one replaceable candidate. A single deadline
 * also covers a window that changes once and then stops presenting frames.
 * Never poll an unchanged window and never catch up missed time slots.
 */
export class LatestSampler<T extends { detection: Observation }> {
  private minimumGap: number;
  private urgent = false;
  private interval: number;
  private lastStart: number | null = null;
  private busy = false;
  private stopped = false;
  private pending: T | null = null;
  private clearWake: (() => void) | null = null;
  private readonly read: (source: T, urgent: boolean) => Promise<void> | void;
  private readonly fail: (error: unknown) => void;
  private readonly clock: SamplerClock;

  constructor(
    hz: number,
    read: (source: T, urgent: boolean) => Promise<void> | void,
    fail: (error: unknown) => void,
    clock: SamplerClock = browserClock,
    ceiling = MAX_OCR_FPS,
  ) {
    this.read = read;
    this.fail = fail;
    this.clock = clock;
    this.minimumGap = 1000 / effectiveRecognitionFps(ceiling, false);
    this.interval = Math.max(this.minimumGap, 1000 / effectiveRecognitionFps(hz, false));
  }

  get inFlight() {
    return this.busy;
  }

  offer(source: T, urgent = false) {
    if (this.stopped || source.detection.blocked) return;
    this.pending = source;
    if (urgent && !this.urgent) {
      // A confirmed scene transition can pull in one deadline. Replacing
      // the pending sample keeps the priority but never creates a queue.
      this.urgent = true;
      this.clearWake?.();
      this.clearWake = null;
    }
    this.pump();
  }

  updateRate(hz: number, ceiling = MAX_OCR_FPS) {
    this.minimumGap = 1000 / effectiveRecognitionFps(ceiling, false);
    this.interval = Math.max(this.minimumGap, 1000 / effectiveRecognitionFps(hz, false));
    this.clearWake?.();
    this.clearWake = null;
    this.pump();
  }

  discardPending() {
    this.clearWake?.();
    this.clearWake = null;
    this.pending = null;
    this.urgent = false;
  }

  stop() {
    this.stopped = true;
    this.discardPending();
  }

  private pump() {
    if (this.stopped || this.busy || !this.pending || this.clearWake) return;
    const now = this.clock.now();
    const gap = this.urgent ? this.minimumGap : this.interval;
    const delay = this.lastStart === null ? 0 : this.lastStart + gap - now;
    if (delay > 0) {
      const cancel = this.clock.after(() => {
        if (this.clearWake !== cancel) return;
        this.clearWake = null;
        this.pump();
      }, delay);
      this.clearWake = cancel;
      return;
    }
    const next = this.pending;
    this.pending = null;
    this.lastStart = now;
    this.busy = true;
    const urgent = this.urgent;
    this.urgent = false;
    void this.run(next, urgent);
  }

  private async run(source: T, urgent: boolean) {
    try {
      await this.read(source, urgent);
    } catch (error) {
      if (!this.stopped) {
        this.stop();
        this.fail(error);
      }
    } finally {
      this.busy = false;
      this.pump();
    }
  }
}
