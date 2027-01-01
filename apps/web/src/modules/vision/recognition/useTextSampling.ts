import { useEffect, useRef, useState } from 'react';
import { visionApi } from '../api';
import { needsTakeover } from '../safety.ts';
import type { Observation } from '../types';
import { LatestSampler, pairObservation, type DetectedFrame, type TextSample } from './cadence';
import {
  MAX_OCR_FPS,
  createRecognitionMetricWindow,
  recordRecognitionMetric,
  summarizeRecognitionMetrics,
  type StreamInferSettings,
} from './logic';

interface TextSession {
  projectId: string;
  options: StreamInferSettings;
  signal: AbortSignal;
  current: (source: DetectedFrame) => boolean;
  onBlocked: (result: Observation) => void;
  onFailure: (reason: unknown) => void;
  onResult: (source: DetectedFrame) => void;
}

/** Own only text state. Delayed OCR must never move the detector overlay back. */
export function useTextSampling(hz: number, captureHz: number) {
  const ceiling = Math.min(captureHz, MAX_OCR_FPS);
  const sampler = useRef<LatestSampler<DetectedFrame> | null>(null);
  const [sample, setSample] = useState<TextSample | null>(null);
  const [readingFrame, setReadingFrame] = useState<number | null>(null);
  const metrics = useRef(createRecognitionMetricWindow());
  const count = useRef(0);

  useEffect(() => {
    if (hz > 0) sampler.current?.updateRate(hz, ceiling);
  }, [hz, ceiling]);

  function invalidate() {
    sampler.current?.discardPending();
    setSample(null);
    setReadingFrame(null);
  }

  function stop() {
    sampler.current?.stop();
    sampler.current = null;
    invalidate();
    metrics.current = createRecognitionMetricWindow();
    count.current = 0;
  }

  function start(session: TextSession) {
    stop();
    const { signal, current, options, projectId } = session;
    const reader = new LatestSampler<DetectedFrame>(
      hz,
      async (source, sceneRead) => {
        if (signal.aborted || !current(source)) return;
        setReadingFrame(source.frameId);
        const selected = source.detection.backend === 'burn'
          ? { ...options, backend: 'onnx' as const }
          : options;
        let result: Observation;
        try {
          result = await visionApi.inferFrame(projectId, selected, source.frame.blob, signal);
        } catch (error) {
          if (signal.aborted || reader !== sampler.current) return;
          if (current(source)) throw error;
          setReadingFrame(null);
          return;
        }
        if (signal.aborted || reader !== sampler.current) return;
        setReadingFrame(null);
        // A challenge in the same session wins even if a seek or a newer
        // detection superseded the frame while text recognition was running.
        if (needsTakeover(result, [])) {
          session.onBlocked({ ...result, blocked: true, detections: [], texts: [] });
          return;
        }
        if (!current(source)) return;
        const completedAt = performance.now();
        count.current += 1;
        metrics.current = recordRecognitionMetric(metrics.current, {
          completedAt,
          endToEndMs: completedAt - source.captureStartedAt,
          serverLatencyMs: result.latencyMs,
        });
        session.onResult(source);
        setSample(pairObservation(source, result, sceneRead));
      },
      (reason) => {
        if (!signal.aborted && reader === sampler.current) session.onFailure(reason);
      },
      undefined,
      ceiling,
    );
    sampler.current = reader;
    signal.addEventListener('abort', () => reader.stop(), { once: true });
  }

  function summary() {
    const result = summarizeRecognitionMetrics(metrics.current);
    return {
      completed: count.current,
      fps: result.sampledFps,
      p50Ms: result.endToEndP50Ms,
      p95Ms: result.endToEndP95Ms,
    };
  }

  return {
    start, stop, invalidate, sample, readingFrame, summary,
    offer: (source: DetectedFrame, urgent: boolean) => sampler.current?.offer(source, urgent),
    inFlight: () => sampler.current?.inFlight ?? false,
    discardPending: () => sampler.current?.discardPending(),
  };
}
