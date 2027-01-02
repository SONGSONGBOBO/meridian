import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { visionApi } from '../api';
import type { Target } from '../capture/source';
import { beginCapture, closeCapture, createNativeScheduler, readCapture } from '../pico/nativeCapture';
import type { Observation, Project, Sample } from '../types';
import { splitStreamSettings, type StreamRates } from './cadence';
import { useTextSampling } from './useTextSampling';
import { useDetectionSignals } from './useDetectionSignals';
import type { SignalClasses } from './scene';
import { createVideoScheduler, type CaptureTick, type VideoScheduler } from './videoScheduler';
import {
  browserDisplayCaptureSupport,
  captureVideoFrame,
  presentFrame,
  readFrameBytes,
  sameFrameBytes,
  stopMediaStream,
  waitForVideoReady,
  type AnalyzedFrame,
  type CapturedFrame,
} from './capture';
import {
  buildInferPayload,
  buildStreamInferSettings,
  captureDimensionForSettings,
  captureSessionGroup,
  countBusySkips,
  createFrameGate,
  createRecognitionMetricWindow,
  createSessionNonce,
  deferFrameGate,
  discardFrameGateCapture,
  liveActionAllowed,
  MAX_CAPTURE_FPS,
  observationNeedsTakeover,
  recordRecognitionMetric,
  shouldPublishRecognitionStats,
  STATS_PUBLISH_INTERVAL_MS,
  summarizeRecognitionMetrics,
  updateFrameGateRate,
  validateRecognitionSettings,
  type CaptureSupport,
  type FrameGate,
  type RecognitionMetricWindow,
  type RecognitionSettings,
  type RecognitionSource,
  type StreamInferSettings,
} from './logic';
import type { RecognitionStats } from './RecognitionResults';

export type SessionPhase = 'idle' | 'running' | 'blocked' | 'paused' | 'error';
type StreamMode = 'video' | 'display';

const EMPTY_STATS: RecognitionStats = {
  captured: 0,
  skipped: 0,
  completed: 0,
  actualFps: 0,
  lastLatencyMs: null,
  e2eP50Ms: null,
  e2eP95Ms: null,
  text: { completed: 0, fps: 0, p50Ms: null, p95Ms: null },
};

interface RecognitionSessionOptions {
  projectId: string;
  workingRef: MutableRefObject<Project>;
  availabilityErrors: string[];
  settings: RecognitionSettings;
  settingsErrors: string[];
  rates: StreamRates;
  channels: SignalClasses;
  skillHz: number;
  readOnScene: boolean;
  source: RecognitionSource;
  sampleId: string;
  selectedSample: Sample | null;
  imageError: string;
  videoUrl: string | null;
  videoName: string;
  videoGroup: string;
  videoReady: boolean;
  videoError: string;
  videoRef: MutableRefObject<HTMLVideoElement | null>;
}

function errorText(reason: unknown, fallback = '操作失败'): string {
  if (
    reason &&
    typeof reason === 'object' &&
    'message' in reason &&
    typeof reason.message === 'string' &&
    reason.message.trim()
  ) {
    return reason.message;
  }
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

function isAbortError(reason: unknown): boolean {
  return (
    (reason instanceof Error && reason.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      reason instanceof DOMException &&
      reason.name === 'AbortError')
  );
}

function failureMessage(reason: unknown): string {
  if (
    typeof DOMException !== 'undefined' &&
    reason instanceof DOMException &&
    reason.name === 'NotAllowedError'
  ) {
    return '未获得窗口共享授权，未开始识别；可改用项目样本或本机视频。';
  }
  if (
    typeof DOMException !== 'undefined' &&
    reason instanceof DOMException &&
    reason.name === 'NotFoundError'
  ) {
    return '没有找到可共享的窗口或屏幕来源。';
  }
  return errorText(reason, '无法开始窗口共享');
}

export function useRecognitionSession({
  projectId,
  workingRef,
  availabilityErrors,
  settings,
  settingsErrors,
  rates,
  channels,
  skillHz,
  readOnScene,
  source,
  sampleId,
  selectedSample,
  imageError,
  videoUrl,
  videoName,
  videoGroup,
  videoReady,
  videoError,
  videoRef,
}: RecognitionSessionOptions) {
  const combinedStream = source !== 'sample' && Boolean(settings.modelId) && settings.ocr;
  const text = useTextSampling(rates.ocr, rates.capture);
  const signals = useDetectionSignals(channels, skillHz);
  const mediaGenerationRef = useRef(0);
  const [observation, setObservation] = useState<Observation | null>(null);
  const [frameId, setFrameId] = useState(0);
  const [phase, setPhase] = useState<SessionPhase>('idle');
  const [captureActive, setCaptureActive] = useState(false);
  const [captureSupport, setCaptureSupport] = useState<CaptureSupport>(() =>
    browserDisplayCaptureSupport(),
  );
  const [consent, setConsent] = useState(false);
  const [acquiring, setAcquiring] = useState(false);
  const [displayDims, setDisplayDims] = useState<{ width: number; height: number } | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [stats, setStats] = useState<RecognitionStats>(EMPTY_STATS);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [documentHidden, setDocumentHidden] = useState(
    () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  );
  const [frameReady, setFrameReady] = useState(false);

  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const runningRef = useRef(false);
  const singleBusyRef = useRef(false);
  const acquiringRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const gateRef = useRef<FrameGate | null>(null);
  const schedulerRef = useRef<VideoScheduler | null>(null);
  const frameTaskRef = useRef<Promise<void> | null>(null);
  const collectingEpoch = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const localId = useRef<string | null>(null);
  const lastNative = useRef(0);
  const [nativeId, setNativeId] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const frameIdRef = useRef(0);
  const lastFrameRef = useRef<AnalyzedFrame | null>(null);
  const captureGroupRef = useRef('');
  const activeSettingsRef = useRef<RecognitionSettings | null>(null);
  const streamSettingsRef = useRef<StreamInferSettings | null>(null);
  const metricWindowRef = useRef<RecognitionMetricWindow>(createRecognitionMetricWindow());
  const totalsRef = useRef({ captured: 0, skipped: 0, completed: 0 });
  const lastPublishedAtRef = useRef<number | null>(null);
  const statsTimerRef = useRef<number | null>(null);
  const lastContentBytesRef = useRef<Uint8Array | null>(null);
  const frameReadyRef = useRef(false);
  const displayDimsRef = useRef<{ width: number; height: number } | null>(null);
  const stopAllRef = useRef<(message: string, nextPhase: SessionPhase) => void>(() => {});

  useEffect(() => {
    if (source === 'display') setCaptureSupport(browserDisplayCaptureSupport());
  }, [source]);

  function clearPreview() {
    const preview = previewRef.current;
    if (!preview) return;
    preview.width = 0;
    preview.height = 0;
    delete preview.dataset.frame;
  }

  function releaseCanvas() {
    clearPreview();
    if (!canvasRef.current) return;
    canvasRef.current.width = 0;
    canvasRef.current.height = 0;
    canvasRef.current = null;
  }

  function updateFrameReady(next: boolean) {
    if (frameReadyRef.current === next) return;
    frameReadyRef.current = next;
    setFrameReady(next);
  }

  function clearScheduler() {
    schedulerRef.current?.dispose();
    schedulerRef.current = null;
    frameTaskRef.current = null;
    collectingEpoch.current = null;
  }

  // A hard example updates the project's revision twice (image, then boxes).
  // Finish a running detection before writing, without revoking screen access.
  async function pauseForCollection() {
    if (!runningRef.current) return () => {};
    if (text.inFlight() || collectingEpoch.current !== null) {
      throw new Error('正在核对当前帧，请稍后收集。');
    }
    const epoch = epochRef.current;
    const generation = mediaGenerationRef.current;
    collectingEpoch.current = epoch;
    schedulerRef.current?.reschedule();
    text.discardPending();
    const resume = () => {
      if (collectingEpoch.current !== epoch) return;
      collectingEpoch.current = null;
      schedulerRef.current?.reschedule();
    };
    try {
      await frameTaskRef.current;
      if (
        epoch !== epochRef.current || generation !== mediaGenerationRef.current ||
        !mountedRef.current || collectingEpoch.current !== epoch
      ) {
        throw new Error('识别场景或来源已变化，本次未收集。');
      }
      return resume;
    } catch (reason) {
      resume();
      throw reason;
    }
  }

  function cancelScheduledLoop() {
    runningRef.current = false;
    text.stop();
    signals.stop();
    clearScheduler();
    if (gateRef.current) {
      gateRef.current.inFlight = false;
      gateRef.current = null;
    }
  }

  function clearStatsTimer() {
    if (statsTimerRef.current !== null) window.clearTimeout(statsTimerRef.current);
    statsTimerRef.current = null;
  }

  function resetMetricWindow() {
    clearStatsTimer();
    metricWindowRef.current = createRecognitionMetricWindow();
    totalsRef.current = { captured: 0, skipped: 0, completed: 0 };
    lastPublishedAtRef.current = null;
    setStats(EMPTY_STATS);
  }

  useEffect(() => {
    const gate = gateRef.current;
    if (!runningRef.current || !gate || gate.fps === rates.capture) return;
    updateFrameGateRate(gate, rates.capture, performance.now());
    schedulerRef.current?.reschedule();
  }, [rates.capture]);

  function publishStats(force = false) {
    if (!mountedRef.current) return;
    const now = performance.now();
    if (!force && !shouldPublishRecognitionStats(lastPublishedAtRef.current, now)) {
      // Publish the final text result even if a shared window then stays still.
      if (statsTimerRef.current === null) {
        const delay = Math.max(0, STATS_PUBLISH_INTERVAL_MS - (now - (lastPublishedAtRef.current ?? now)));
        statsTimerRef.current = window.setTimeout(() => {
          statsTimerRef.current = null;
          publishStats(true);
        }, Math.ceil(delay));
      }
      return;
    }
    clearStatsTimer();
    lastPublishedAtRef.current = now;
    const summary = summarizeRecognitionMetrics(metricWindowRef.current);
    const totals = totalsRef.current;
    setStats({
      captured: totals.captured,
      skipped: totals.skipped,
      completed: totals.completed,
      actualFps: summary.sampledFps,
      lastLatencyMs: summary.lastServerLatencyMs,
      e2eP50Ms: summary.endToEndP50Ms,
      e2eP95Ms: summary.endToEndP95Ms,
      text: text.summary(),
    });
  }

  function recordStreamMetric(input: {
    gate: FrameGate;
    endToEndMs: number;
    completedAt: number;
    serverLatencyMs: number;
    forcePublish?: boolean;
  }) {
    const missed = countBusySkips(input.gate, input.completedAt);
    if (missed > 0) input.gate.skipped += missed;
    totalsRef.current = {
      captured: input.gate.captured,
      skipped: input.gate.skipped,
      completed: totalsRef.current.completed + 1,
    };
    metricWindowRef.current = recordRecognitionMetric(metricWindowRef.current, {
      endToEndMs: input.endToEndMs,
      completedAt: input.completedAt,
      serverLatencyMs: input.serverLatencyMs,
    });
    publishStats(Boolean(input.forcePublish) || !runningRef.current);
  }

  function abortInFlight() {
    abortRef.current?.abort();
    abortRef.current = null;
  }

  function stopDisplayStream() {
    closeCapture(localId.current);
    localId.current = null;
    lastNative.current = 0;
    setNativeId(null);
    if (streamRef.current) {
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    }
    const video = videoRef.current;
    if (video) {
      if (video.srcObject) {
        try {
          video.srcObject = null;
        } catch {
          // Already detached.
        }
      }
      try {
        video.pause();
      } catch {
        // Video may not have started yet.
      }
    }
    acquiringRef.current = false;
    setAcquiring(false);
    setCaptureActive(false);
    setDisplayDims(null);
    displayDimsRef.current = null;
  }

  function haltSession(
    message: string,
    nextPhase: SessionPhase,
    options: { clearResult?: boolean } = {},
  ) {
    epochRef.current += 1;
    cancelScheduledLoop();
    abortInFlight();
    stopDisplayStream();
    releaseCanvas();
    singleBusyRef.current = false;
    setAnalyzing(false);
    lastContentBytesRef.current = null;
    if (options.clearResult !== false) {
      setObservation(null);
      lastFrameRef.current = null;
      updateFrameReady(false);
      captureGroupRef.current = '';
    }
    activeSettingsRef.current = null;
    streamSettingsRef.current = null;
    resetMetricWindow();
    setPhase(nextPhase);
    setNotice(message);
  }

  function resetForContextChange(message = '') {
    haltSession(message, 'idle', { clearResult: true });
    setError('');
  }

  function stopActive(message: string) {
    haltSession(message, 'idle', { clearResult: true });
    setError('');
  }

  function stopForVideoError(message: string) {
    if (runningRef.current) {
      haltSession('', 'error', { clearResult: true });
    }
    setError(message);
    setNotice('视频回放出错，已停止抽帧；请检查文件或浏览器解码能力。');
  }

  const handleActionPanelStop = useCallback(() => {
    stopAllRef.current('已通过动作面板停止，请手动重新开始。', 'idle');
    setError('');
  }, []);

  function changeConsent(next: boolean) {
    if (!next && (runningRef.current || streamRef.current || acquiringRef.current)) {
      haltSession('已撤销窗口共享授权，已停止捕获与识别。', 'idle', {
        clearResult: true,
      });
      setError('');
    }
    setConsent(next);
  }

  stopAllRef.current = (message, nextPhase) => {
    haltSession(message, nextPhase, { clearResult: true });
  };

  function commitObservation(
    raw: Observation,
    sessionKind: 'static' | 'stream',
    epoch: number,
    frame?: CapturedFrame,
    capturedAt?: number,
  ): boolean {
    if (epochRef.current !== epoch || !mountedRef.current) return false;
    const needsTakeover = observationNeedsTakeover(raw, workingRef.current.classes);
    const resolvedObservation: Observation =
      needsTakeover
        ? {
            ...raw,
            blocked: true,
            detections: [],
            texts: [],
            reason:
              raw.reason ||
              '检测到验证或安全挑战类，已暂停并解除联动，请人工接管。',
          }
        : raw;
    const nextObservation: Observation =
      sessionKind === 'stream' && capturedAt !== undefined
        ? { ...resolvedObservation, capturedAt }
        : resolvedObservation;

    const nextFrameId = frameIdRef.current + 1;
    if (
      sessionKind === 'stream' && runningRef.current && !nextObservation.blocked &&
      canvasRef.current && previewRef.current
    ) {
      presentFrame(canvasRef.current, previewRef.current, nextFrameId);
    }
    frameIdRef.current = nextFrameId;
    if (sessionKind === 'stream' && !combinedStream && !nextObservation.blocked) {
      lastFrameRef.current =
        frame !== undefined
          ? {
              blob: frame.blob,
              nativeFrame: frame.nativeFrame,
              width: frame.width,
              height: frame.height,
              frameId: nextFrameId,
              capturedAt,
            }
          : null;
      updateFrameReady(frame !== undefined);
    }
    setFrameId(nextFrameId);
    setObservation(nextObservation);
    setError('');

    if (nextObservation.blocked) {
      epochRef.current += 1;
      clearStatsTimer();
      cancelScheduledLoop();
      abortInFlight();
      stopDisplayStream();
      releaseCanvas();
      singleBusyRef.current = false;
      lastFrameRef.current = null;
      updateFrameReady(false);
      captureGroupRef.current = '';
      activeSettingsRef.current = null;
      streamSettingsRef.current = null;
      lastContentBytesRef.current = null;
      setPhase('blocked');
      setNotice('检测到验证或安全挑战，已立即暂停流并解除联动。请人工接管；不会回答、绕过或收集。');
      return true;
    }

    if (sessionKind === 'static') {
      setPhase('idle');
      setNotice('');
    } else {
      setPhase(runningRef.current ? 'running' : 'idle');
      if (runningRef.current) setNotice('');
    }
    return false;
  }

  function handleStreamError(
    reason: unknown,
    frame?: CapturedFrame | null,
    capturedAt?: number,
  ) {
    const message = errorText(reason, '识别失败');
    epochRef.current += 1;
    clearStatsTimer();
    // A failure before both checks completed must not offer an unchecked
    // screenshot for collection as a hard example.
    if (combinedStream) frame = null;
    cancelScheduledLoop();
    abortRef.current?.abort();
    abortRef.current = null;
    releaseCanvas();
    singleBusyRef.current = false;
    setAnalyzing(false);
    stopDisplayStream();
    activeSettingsRef.current = null;
    streamSettingsRef.current = null;
    lastContentBytesRef.current = null;
    const nextFrameId = frameIdRef.current + 1;
    frameIdRef.current = nextFrameId;
    lastFrameRef.current =
      frame !== undefined && frame !== null
        ? {
            blob: frame.blob,
            width: frame.width,
            height: frame.height,
            frameId: nextFrameId,
            capturedAt,
          }
        : null;
    updateFrameReady(frame !== undefined && frame !== null);
    setFrameId(nextFrameId);
    setObservation(null);
    setError(message);
    setPhase('error');
    setNotice(combinedStream
      ? '同帧检查未完成，已停止识别。请检查模型配置后重新开始。'
      : '已暂停识别。可收集出错帧为待审难例，或手动重新开始。');
  }

  function prepareStream(options: StreamInferSettings, epoch: number, signal: AbortSignal) {
    const split = splitStreamSettings(options);
    streamSettingsRef.current = split.primary;
    if (options.modelId) {
      signals.start(signal, (reason) => {
        if (epochRef.current === epoch && !signal.aborted && mountedRef.current) {
          handleStreamError(reason);
        }
      });
    }
    if (!split.text) return;
    text.start({
      projectId,
      options: split.text,
      signal,
      current: (candidate) =>
        epochRef.current === epoch &&
        mountedRef.current &&
        mediaGenerationRef.current === candidate.mediaGeneration &&
        workingRef.current.revision === candidate.revision,
      onBlocked: (blocked) => commitObservation(blocked, 'stream', epoch),
      onFailure: (reason) => {
        if (!mountedRef.current || epochRef.current !== epoch || signal.aborted) return;
        handleStreamError(new Error(`文字识别失败，已暂停。 ${errorText(reason)}`));
      },
      onResult: (candidate) => {
        lastFrameRef.current = {
          ...candidate.frame, frameId: candidate.frameId, capturedAt: candidate.capturedAt,
        };
        updateFrameReady(true);
        publishStats(!runningRef.current);
      },
    });
  }

  async function analyzeStreamFrame(
    epoch: number,
    controller: AbortController,
    { gate, video, checkContent, captureStartedAt, capturedAt }: CaptureTick,
  ) {
    let frame: CapturedFrame | null = null;
    const mediaGeneration = mediaGenerationRef.current;
    const revision = workingRef.current.revision;
    try {
      const activeSettings = activeSettingsRef.current;
      const streamSettings = streamSettingsRef.current;
      if (!activeSettings || !streamSettings) throw new Error('识别配置未就绪');
      if (!canvasRef.current) canvasRef.current = document.createElement('canvas');
      const id = localId.current;
      if (id) {
        const fresh = await readCapture(id, canvasRef.current, captureDimensionForSettings(activeSettings));
        if (epochRef.current !== epoch || controller.signal.aborted || localId.current !== id) return;
        if (!fresh) { discardFrameGateCapture(gate); return; }
        const prev = displayDimsRef.current;
        if (prev && (prev.width !== fresh.dims.width || prev.height !== fresh.dims.height)) {
          throw Error('目标窗口尺寸改变，请重新采集');
        }
        if (!prev) { displayDimsRef.current = fresh.dims; setDisplayDims(fresh.dims); }
        frame = fresh.frame;
        capturedAt = fresh.capturedAt;
        lastNative.current = capturedAt;
      } else {
        frame = await captureVideoFrame(video, canvasRef.current, captureDimensionForSettings(activeSettings));
      }
      if (epochRef.current !== epoch || controller.signal.aborted || !mountedRef.current) return;

      if (mediaGeneration !== mediaGenerationRef.current) {
        discardFrameGateCapture(gate);
        return;
      }
      if (checkContent) {
        const bytes = await readFrameBytes(frame.blob);
        if (epochRef.current !== epoch || controller.signal.aborted || !mountedRef.current) return;
        if (mediaGeneration !== mediaGenerationRef.current) {
          discardFrameGateCapture(gate);
          return;
        }
        const previous = lastContentBytesRef.current;
        if (previous && sameFrameBytes(previous, bytes)) {
          discardFrameGateCapture(gate);
          deferFrameGate(gate, performance.now());
          return;
        }
        lastContentBytesRef.current = bytes;
      }

      const result = await visionApi.inferFrame(
        projectId,
        streamSettings,
        frame.blob,
        controller.signal,
      );
      if (epochRef.current !== epoch || controller.signal.aborted || !mountedRef.current) return;

      const completedAt = performance.now();
      const willBlock = Boolean(result.blocked) || observationNeedsTakeover(result, workingRef.current.classes);
      recordStreamMetric({
        gate,
        endToEndMs: Math.max(0, completedAt - captureStartedAt),
        completedAt,
        serverLatencyMs: result.latencyMs,
        forcePublish: willBlock,
      });
      if (!willBlock && (mediaGenerationRef.current !== mediaGeneration || revision !== workingRef.current.revision)) {
        lastContentBytesRef.current = null;
        return;
      }
      const blocked = commitObservation(result, 'stream', epoch, frame, capturedAt);
      if (!streamSettings.modelId || blocked || !runningRef.current || (source === 'video' && video.paused)) return;
      const sceneChanged = signals.observe(frameIdRef.current, result);
      if (combinedStream) {
        if (sceneChanged) {
          // Never carry an approval, a candidate, or text from a previous
          // scene into this one. A late challenge can still stop the session.
          mediaGenerationRef.current += 1;
          text.invalidate();
          lastFrameRef.current = null;
          updateFrameReady(false);
        }
        if (collectingEpoch.current === epoch) return;
        text.offer({
          frameId: frameIdRef.current,
          frame,
          detection: result,
          capturedAt,
          captureStartedAt,
          revision,
          mediaGeneration: mediaGenerationRef.current,
        }, readOnScene && sceneChanged);
      }
    } catch (reason) {
      if (
        controller.signal.aborted ||
        epochRef.current !== epoch ||
        mediaGenerationRef.current !== mediaGeneration ||
        !mountedRef.current ||
        isAbortError(reason)
      ) {
        return;
      }
      const failedAt = performance.now();
      const missed = countBusySkips(gate, failedAt);
      if (missed > 0) gate.skipped += missed;
      totalsRef.current = {
        captured: gate.captured,
        skipped: gate.skipped,
        completed: totalsRef.current.completed,
      };
      publishStats(true);
      handleStreamError(reason, frame, capturedAt);
    } finally {
      if (
        abortRef.current === controller &&
        ((!runningRef.current && !combinedStream) || epochRef.current !== epoch)
      ) {
        abortRef.current = null;
      }
    }
  }

  function scheduleFrameLoop(
    epoch: number,
    controller: AbortController,
    gate: FrameGate,
    mode: StreamMode,
  ) {
    clearScheduler();
    const video = videoRef.current;
    if (!video) {
      handleStreamError(new Error('播放画面已关闭'));
      return;
    }
    const options: Parameters<typeof createVideoScheduler>[0] = {
      video, gate, mode,
      active: () =>
        mountedRef.current && runningRef.current && collectingEpoch.current !== epoch && epochRef.current === epoch &&
        gateRef.current === gate && videoRef.current === video,
      onFrame: (tick) => {
        const task = analyzeStreamFrame(epoch, controller, tick);
        frameTaskRef.current = task;
        return task;
      },
      onPause: () => {
        text.discardPending();
        signals.discardPending();
      },
      onSeek: () => {
        mediaGenerationRef.current += 1;
        clearPreview();
        lastContentBytesRef.current = null;
        lastFrameRef.current = null;
        updateFrameReady(false);
        setObservation(null);
        text.invalidate();
        signals.invalidate();
      },
      onSize: (width, height) => {
        const previous = displayDimsRef.current;
        if (previous?.width === width && previous.height === height) return;
        const dims = { width, height };
        displayDimsRef.current = dims;
        setDisplayDims(dims);
      },
    };
    schedulerRef.current = localId.current ? createNativeScheduler(options) : createVideoScheduler(options);
    schedulerRef.current.reschedule();
  }

  function readySettings(): RecognitionSettings | null {
    const allErrors = Array.from(
      new Set([...validateRecognitionSettings(settings), ...availabilityErrors, ...settingsErrors]),
    );
    if (allErrors.length > 0) {
      setNotice(allErrors.join(' '));
      return null;
    }
    return settings;
  }

  async function runSampleInference() {
    if (singleBusyRef.current) return;
    if (!sampleId || !selectedSample) {
      setNotice('请先选择一个项目样本。');
      return;
    }
    if (imageError) {
      setNotice(`项目图片不可用：${imageError}`);
      return;
    }
    const activeSettings = readySettings();
    if (!activeSettings) return;
    const built = buildInferPayload(activeSettings, { imageId: sampleId });
    if (!built.payload) {
      setNotice(built.errors.join(' '));
      return;
    }
    resetForContextChange('');
    const epoch = ++epochRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    activeSettingsRef.current = activeSettings;
    singleBusyRef.current = true;
    setAnalyzing(true);
    setPhase('running');
    try {
      const result = await visionApi.infer(projectId, built.payload, controller.signal);
      if (epochRef.current !== epoch || controller.signal.aborted || !mountedRef.current) return;
      commitObservation(result, 'static', epoch);
    } catch (reason) {
      if (
        controller.signal.aborted ||
        epochRef.current !== epoch ||
        !mountedRef.current ||
        isAbortError(reason)
      ) {
        return;
      }
      lastFrameRef.current = null;
      updateFrameReady(false);
      setObservation(null);
      setError(errorText(reason, '识别失败'));
      setPhase('error');
      setNotice('');
      setAnalyzing(false);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      singleBusyRef.current = false;
      if (epochRef.current === epoch && mountedRef.current) setAnalyzing(false);
    }
  }

  async function startVideoReplay() {
    if (runningRef.current) return;
    const video = videoRef.current;
    if (!video || !videoUrl) {
      setNotice('请先选择本机视频。');
      return;
    }
    if (!videoReady || videoError) {
      setNotice('视频仍在加载或无法解码，请稍候或更换文件。');
      return;
    }
    const activeSettings = readySettings();
    if (!activeSettings) return;
    const builtSettings = buildStreamInferSettings(activeSettings);
    if (!builtSettings.settings) {
      setNotice(builtSettings.errors.join(' '));
      return;
    }
    resetForContextChange('');
    const epoch = ++epochRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    activeSettingsRef.current = activeSettings;
    prepareStream(builtSettings.settings, epoch, controller.signal);
    captureGroupRef.current = videoGroup;
    lastContentBytesRef.current = null;
    setPhase('running');
    const gate = createFrameGate(rates.capture, performance.now());
    gateRef.current = gate;
    runningRef.current = true;
    if (
      video.ended ||
      (Number.isFinite(video.duration) &&
        video.duration > 0 &&
        video.currentTime >= video.duration - 0.03)
    ) {
      video.currentTime = 0;
    }
    try {
      await video.play();
    } catch (reason) {
      if (epochRef.current !== epoch || !mountedRef.current) return;
      cancelScheduledLoop();
      abortInFlight();
      activeSettingsRef.current = null;
      streamSettingsRef.current = null;
      setPhase('error');
      setError(errorText(reason, '无法播放本机视频'));
      setNotice('无法开始视频回放抽帧；请检查文件格式或浏览器解码能力。');
      return;
    }
    if (epochRef.current !== epoch || !mountedRef.current) return;
    scheduleFrameLoop(epoch, controller, gate, 'video');
  }

  async function startDisplayCapture(target?: Target) {
    if (acquiringRef.current || runningRef.current) return;
    if (!consent) {
      setNotice('请先确认仅用于已授权的应用或离线游戏测试。');
      return;
    }
    if (!target) {
      const support = browserDisplayCaptureSupport();
      setCaptureSupport(support);
      if (!support.supported) {
        setNotice(support.message);
        return;
      }
    }
    const activeSettings = readySettings();
    if (!activeSettings) return;
    const builtSettings = buildStreamInferSettings(activeSettings);
    if (!builtSettings.settings) {
      setNotice(builtSettings.errors.join(' '));
      return;
    }
    const mediaDevices = navigator.mediaDevices;
    if (!target && (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function')) {
      setNotice('当前环境不支持 getDisplayMedia 窗口共享。');
      return;
    }
    resetForContextChange('');
    const epoch = ++epochRef.current;
    acquiringRef.current = true;
    setAcquiring(true);
    if (target) {
      try {
        const id = await beginCapture(target);
        if (epochRef.current !== epoch || !mountedRef.current || document.hidden) {
          closeCapture(id);
          return;
        }
        localId.current = id;
        setNativeId(id);
        captureGroupRef.current = captureSessionGroup(createSessionNonce());
        activeSettingsRef.current = activeSettings;
        lastContentBytesRef.current = null;
        setCaptureActive(true);
        runningRef.current = true;
        setPhase('running');
        setError('');
        setNotice('正在采集已绑定的窗口。此时不会产生键鼠输入。');
        const gate = createFrameGate(rates.capture, performance.now());
        gateRef.current = gate;
        const controller = new AbortController();
        abortRef.current = controller;
        prepareStream(builtSettings.settings, epoch, controller.signal);
        scheduleFrameLoop(epoch, controller, gate, 'display');
      } catch (reason) {
        if (epochRef.current === epoch && mountedRef.current) {
          haltSession(String(reason), 'error', { clearResult: true });
          setError(String(reason));
        }
      } finally {
        if (epochRef.current === epoch && mountedRef.current) {
          acquiringRef.current = false;
          setAcquiring(false);
        }
      }
      return;
    }
    let stream: MediaStream;
    try {
      stream = await mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: MAX_CAPTURE_FPS } },
        audio: false,
      });
    } catch (reason) {
      if (epochRef.current !== epoch || !mountedRef.current) return;
      acquiringRef.current = false;
      setAcquiring(false);
      setPhase('idle');
      setNotice(failureMessage(reason));
      return;
    }
    if (epochRef.current !== epoch || !mountedRef.current) {
      stopMediaStream(stream);
      return;
    }
    const track = stream.getVideoTracks()[0];
    if (!track) {
      acquiringRef.current = false;
      setAcquiring(false);
      stopMediaStream(stream);
      setNotice('共享流中没有视频轨道，未开始识别。');
      return;
    }
    const video = videoRef.current;
    if (!video) {
      acquiringRef.current = false;
      setAcquiring(false);
      stopMediaStream(stream);
      setNotice('共享画面预览尚未就绪，请重试。');
      return;
    }
    streamRef.current = stream;
    video.srcObject = stream;
    video.muted = true;
    try {
      await video.play();
      const dims = await waitForVideoReady(video, 4000);
      if (
        epochRef.current !== epoch ||
        !mountedRef.current ||
        streamRef.current !== stream
      ) {
        stopMediaStream(stream);
        return;
      }
      if (track.readyState === 'ended') throw new Error('共享已结束');
      const nextDims = {
        width: video.videoWidth || dims.width,
        height: video.videoHeight || dims.height,
      };
      displayDimsRef.current = nextDims;
      setDisplayDims(nextDims);
    } catch (reason) {
      if (epochRef.current === epoch) {
        acquiringRef.current = false;
        setAcquiring(false);
        if (streamRef.current === stream) streamRef.current = null;
        stopMediaStream(stream);
        if (video.srcObject === stream) video.srcObject = null;
        setCaptureActive(false);
        setPhase('error');
        setError(errorText(reason, '无法播放共享画面'));
        setNotice('无法启动共享画面预览；请重试或改用本机视频。');
      } else {
        stopMediaStream(stream);
      }
      return;
    }

    acquiringRef.current = false;
    setAcquiring(false);
    captureGroupRef.current = captureSessionGroup(createSessionNonce());
    activeSettingsRef.current = activeSettings;
    lastContentBytesRef.current = null;
    setCaptureActive(true);
    runningRef.current = true;
    setPhase('running');
    setError('');
    setNotice('本机窗口共享已开始，仅用于已授权的应用或离线游戏测试。隐藏或退出页面会自动停止。');
    const gate = createFrameGate(rates.capture, performance.now());
    gateRef.current = gate;
    const controller = new AbortController();
    abortRef.current = controller;
    prepareStream(builtSettings.settings, epoch, controller.signal);
    track.addEventListener(
      'ended',
      () => {
        if (epochRef.current !== epoch || !mountedRef.current) return;
        haltSession('窗口共享已结束，识别已停止。', 'idle', { clearResult: true });
        setError('');
      },
      { once: true, signal: controller.signal },
    );
    scheduleFrameLoop(epoch, controller, gate, 'display');
  }

  function handleVideoEnded() {
    if (source !== 'video' || !runningRef.current) return;
    const gate = gateRef.current;
    runningRef.current = false;
    clearScheduler();
    gateRef.current = null;
    releaseCanvas();
    lastContentBytesRef.current = null;
    text.discardPending();
    signals.discardPending();
    if (!gate?.inFlight && !combinedStream) {
      abortRef.current?.abort();
      abortRef.current = null;
    }
    publishStats(true);
    setPhase('idle');
    setNotice('视频回放结束。可查看最终结果、收集难例，或手动重新开始。');
  }

  useEffect(() => {
    mountedRef.current = true;
    const onVisibility = () => {
      const hidden = document.visibilityState === 'hidden';
      setDocumentHidden(hidden);
      if (
        hidden &&
        (runningRef.current ||
          streamRef.current ||
          abortRef.current ||
          acquiringRef.current ||
          singleBusyRef.current)
      ) {
        stopAllRef.current(
          '页面已隐藏，已停止窗口共享、回放与识别请求；返回后请手动重新开始。',
          'paused',
        );
      }
    };
    const onPageHide = () => {
      if (
        runningRef.current ||
        streamRef.current ||
        abortRef.current ||
        acquiringRef.current ||
        singleBusyRef.current
      ) {
        stopAllRef.current('页面已退出，已停止窗口共享与识别。', 'paused');
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      epochRef.current += 1;
      runningRef.current = false;
      clearScheduler();
      clearStatsTimer();
      abortRef.current?.abort();
      abortRef.current = null;
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      closeCapture(localId.current);
      localId.current = null;
      lastFrameRef.current = null;
      lastContentBytesRef.current = null;
      releaseCanvas();
      const video = videoRef.current;
      if (video) {
        try {
          video.srcObject = null;
          video.pause();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }, []);

  // Recheck the actual track immediately before a factory action. React's
  // rendered captureActive flag can briefly outlive a stopped or muted track.
  const hasLiveTrack = useCallback(() => {
    if (localId.current) {
      const age = Date.now() - lastNative.current;
      return runningRef.current && document.visibilityState === 'visible' && !!displayDimsRef.current && age >= 0 && age <= 1500;
    }
    const track = streamRef.current?.getVideoTracks()[0];
    const video = videoRef.current;
    const dims = displayDimsRef.current;
    return runningRef.current && document.visibilityState === 'visible' &&
      !!video && !!dims && video.videoWidth === dims.width && video.videoHeight === dims.height &&
      !!track && track.readyState === 'live' && track.enabled && !track.muted;
  }, [videoRef]);
  const live = liveActionAllowed({
    source,
    captureActive,
    running: phase === 'running',
    blocked: observationNeedsTakeover(observation, workingRef.current.classes),
    hidden: documentHidden,
  });

  // The fast preview may already be several frames ahead of the most
  // recent complete result. Only a pair from a single JPEG is evidence.
  const paired = combinedStream && !observation?.blocked && !error;
  const matched = paired ? text.sample : null;
  const evidence = paired ? matched?.observation ?? null : observation;
  const evidenceId = paired ? matched?.frameId ?? 0 : frameId;
  return {
    observation,
    nativeId,
    frameId,
    evidence,
    evidenceId,
    matched,
    combinedStream,
    readingFrame: text.readingFrame,
    skills: signals.skills,
    scene: signals.scene,
    phase,
    captureActive,
    captureSupport,
    consent,
    setConsent: changeConsent,
    acquiring,
    displayDims,
    analyzing,
    stats,
    notice,
    error,
    documentHidden,
    frameReady,
    live,
    hasLiveTrack,
    lastFrameRef,
    previewRef,
    captureGroupRef,
    pauseForCollection,
    resetForContextChange,
    stopActive,
    stopForVideoError,
    handleActionPanelStop,
    runSampleInference,
    startVideoReplay,
    startDisplayCapture,
    handleVideoEnded,
  };
}
