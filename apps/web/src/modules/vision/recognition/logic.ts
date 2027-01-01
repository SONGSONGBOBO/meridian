import type { Box, InferBackend, Observation, Sample } from '../types';
import { needsTakeover as observationNeedsTakeover } from '../safety.ts';
import {
  classifyObservation,
  detectionsToPendingBoxes,
  type ObservationClass,
} from '../training/model.ts';

export type RecognitionSource = 'sample' | 'video' | 'display';

export const MIN_CAPTURE_FPS = 0.5;
export const MAX_CAPTURE_FPS = 12;
export const MAX_OCR_FPS = 4;
export const MAX_SOURCE_DIMENSION = 1280;
export const MAX_OCR_SOURCE_DIMENSION = 960;
export const ROI_MIN_SIZE = 0.01;

export interface NormalizedRoi {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RecognitionSettings {
  backend?: InferBackend;
  modelId: string;
  ocr: boolean;
  confidence: number;
  roi?: NormalizedRoi | null;
}

export interface FrameGate {
  fps: number;
  intervalMs: number;
  nextAt: number;
  inFlight: boolean;
  captured: number;
  skipped: number;
  lastStartedAt?: number | null;
}

export type FrameDecision = 'capture' | 'wait' | 'skip-busy';

export interface StreamInferSettings {
  backend?: InferBackend;
  modelId?: string;
  ocr: boolean;
  confidence: number;
  roi?: NormalizedRoi;
}

export interface RecognitionMetricWindow {
  endToEndMs: number[];
  completedAt: number[];
  lastServerLatencyMs: number | null;
}

export interface RecognitionMetricSummary {
  endToEndP50Ms: number | null;
  endToEndP95Ms: number | null;
  sampledFps: number;
  lastServerLatencyMs: number | null;
}

export const LATENCY_WINDOW_SIZE = 120;
export const FPS_WINDOW_SIZE = 16;
export const STATS_PUBLISH_INTERVAL_MS = 500;

export interface CaptureSupport {
  supported: boolean;
  secureContext: boolean;
  message: string;
}

export interface InferPayload {
  backend?: InferBackend;
  modelId?: string;
  imageId?: string;
  frame?: string;
  ocr: boolean;
  confidence: number;
  roi?: NormalizedRoi;
}

export interface HardExamplePlan {
  eligible: boolean;
  boxes: Box[];
  kind: ObservationClass | 'not-run';
  reason: string;
}


function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function overlayRectPercent(box: {
  x: number;
  y: number;
  w: number;
  h: number;
}): { left: number; top: number; width: number; height: number } {
  if (!box || !finite(box.x) || !finite(box.y) || !finite(box.w) || !finite(box.h)) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const width = clamp(box.w, 0, 1);
  const height = clamp(box.h, 0, 1);
  const left = clamp((box.x - width / 2) * 100, 0, 100);
  const right = clamp((box.x + width / 2) * 100, 0, 100);
  const top = clamp((box.y - height / 2) * 100, 0, 100);
  const bottom = clamp((box.y + height / 2) * 100, 0, 100);
  return {
    left: round6(left),
    top: round6(top),
    width: round6(Math.max(0, right - left)),
    height: round6(Math.max(0, bottom - top)),
  };
}

export function overlayStyle(box: {
  x: number;
  y: number;
  w: number;
  h: number;
}): { left: string; top: string; width: string; height: string } {
  const rect = overlayRectPercent(box);
  return {
    left: `${rect.left}%`,
    top: `${rect.top}%`,
    width: `${rect.width}%`,
    height: `${rect.height}%`,
  };
}

/** Move colliding labels to opposite edges. Keep every original detection
 * and bound the layout work on scenes with hundreds of small objects. */
export function labelEdges(
  detections: readonly Box[],
  width: number,
  height: number,
): Array<'above' | 'below' | 'inside'> {
  const occupied: Array<{ x: number; y: number }> = [];
  return detections.map((box) => {
    const top = (box.y - box.h / 2) * height;
    const bottom = (box.y + box.h / 2) * height;
    const anchor = (box.x + (box.x > 0.5 ? box.w / 2 : -box.w / 2)) * width;
    const x = anchor - (box.x > 0.5 ? 98 : 0);
    const free = (y: number) => !occupied.some((other) =>
      Math.abs(other.x - x) < 98 && Math.abs(other.y - y) < 20,
    );
    const edge = top >= 20 && free(top - 20)
      ? 'above'
      : bottom + 20 <= height && free(bottom) ? 'below' : 'inside';
    if (occupied.length < 48) {
      occupied.push({ x, y: edge === 'above' ? top - 20 : edge === 'below' ? bottom : top });
    }
    return edge;
  });
}

export function roiFromDrag(
  start: { x: number; y: number },
  end: { x: number; y: number },
  minSize = ROI_MIN_SIZE,
): NormalizedRoi | null {
  if (!finite(start.x) || !finite(start.y) || !finite(end.x) || !finite(end.y)) {
    return null;
  }
  const left = clamp(Math.min(start.x, end.x), 0, 1);
  const right = clamp(Math.max(start.x, end.x), 0, 1);
  const top = clamp(Math.min(start.y, end.y), 0, 1);
  const bottom = clamp(Math.max(start.y, end.y), 0, 1);
  const width = right - left;
  const height = bottom - top;
  const threshold = clamp(finite(minSize) ? minSize : ROI_MIN_SIZE, 0.001, 1);
  if (width < threshold || height < threshold) return null;
  return {
    x: round6((left + right) / 2),
    y: round6((top + bottom) / 2),
    w: round6(width),
    h: round6(height),
  };
}

export function normalizeRoi(value: unknown): NormalizedRoi | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<NormalizedRoi>;
  if (
    !finite(candidate.x) ||
    !finite(candidate.y) ||
    !finite(candidate.w) ||
    !finite(candidate.h) ||
    candidate.w <= 0 ||
    candidate.h <= 0
  ) {
    return undefined;
  }
  const width = clamp(candidate.w, ROI_MIN_SIZE, 1);
  const height = clamp(candidate.h, ROI_MIN_SIZE, 1);
  return {
    x: round6(clamp(candidate.x, width / 2, 1 - width / 2)),
    y: round6(clamp(candidate.y, height / 2, 1 - height / 2)),
    w: round6(width),
    h: round6(height),
  };
}

export function createFrameGate(
  fps: number,
  now = 0,
  preserve?: { captured: number; skipped: number },
): FrameGate {
  const safeFps = clamp(
    finite(fps) ? fps : 1,
    MIN_CAPTURE_FPS,
    MAX_CAPTURE_FPS,
  );
  const safeNow = finite(now) ? now : 0;
  return {
    fps: safeFps,
    intervalMs: 1000 / safeFps,
    nextAt: safeNow,
    inFlight: false,
    captured: preserve?.captured ?? 0,
    skipped: preserve?.skipped ?? 0,
    lastStartedAt: null,
  };
}

export function effectiveRecognitionFps(fps: number, ocr: boolean): number {
  const maximum = ocr ? MAX_OCR_FPS : MAX_CAPTURE_FPS;
  return clamp(finite(fps) ? fps : 3, MIN_CAPTURE_FPS, maximum);
}

export function captureDimensionForSettings(settings: RecognitionSettings): number {
  return settings.ocr && !settings.modelId.trim()
    ? MAX_OCR_SOURCE_DIMENSION
    : MAX_SOURCE_DIMENSION;
}

export function frameGateTick(gate: FrameGate, now: number): FrameDecision {
  if (!finite(now)) return 'wait';
  if (gate.inFlight) {
    gate.skipped += 1;
    return 'skip-busy';
  }
  if (now < gate.nextAt) return 'wait';
  gate.inFlight = true;
  gate.captured += 1;
  gate.nextAt = now + gate.intervalMs;
  gate.lastStartedAt = now;
  return 'capture';
}

export function finishFrameGate(gate: FrameGate): void {
  gate.inFlight = false;
}

export function discardFrameGateCapture(gate: FrameGate): void {
  if (gate.inFlight && gate.captured > 0) gate.captured -= 1;
  gate.inFlight = false;
}

export function deferFrameGate(gate: FrameGate, now: number): void {
  if (!finite(now)) return;
  gate.nextAt = Math.max(gate.nextAt, now + gate.intervalMs);
  gate.lastStartedAt = now;
}

export function updateFrameGateRate(gate: FrameGate, fps: number, now: number): FrameGate {
  const safeFps = clamp(
    finite(fps) ? fps : gate.fps,
    MIN_CAPTURE_FPS,
    MAX_CAPTURE_FPS,
  );
  const safeNow = finite(now) ? now : 0;
  gate.fps = safeFps;
  gate.intervalMs = 1000 / safeFps;
  if (finite(gate.lastStartedAt)) {
    gate.nextAt = Math.max(safeNow, gate.lastStartedAt + gate.intervalMs);
  } else if (gate.nextAt > safeNow) {
    gate.nextAt = safeNow;
  }
  return gate;
}

export function nextFrameDelay(gate: FrameGate, now: number): number | null {
  if (!finite(now) || !finite(gate.nextAt) || gate.inFlight) return null;
  return Math.max(0, gate.nextAt - now);
}

export function countBusySkips(gate: FrameGate, finishedAt: number): number {
  // The response is measured before finally releases the current gate.
  if (
    !finite(finishedAt) ||
    !finite(gate.nextAt) ||
    gate.intervalMs <= 0 ||
    finishedAt <= gate.nextAt
  ) {
    return 0;
  }
  return Math.ceil((finishedAt - gate.nextAt) / gate.intervalMs);
}

export function validateRecognitionSettings(settings: RecognitionSettings): string[] {
  const errors: string[] = [];
  if (
    settings.backend !== undefined &&
    !['auto', 'onnx', 'python', 'burn'].includes(settings.backend)
  ) {
    errors.push('识别后端只能是自动、ONNX、Python 或 Burn。');
  }
  if (!settings.modelId.trim() && !settings.ocr) {
    errors.push('至少选择一个成功 YOLO 模型，或开启 OCR。');
  }
  if (!finite(settings.confidence) || settings.confidence < 0 || settings.confidence > 1) {
    errors.push('置信度阈值需在 0 到 1 之间。');
  }
  if (settings.ocr && settings.roi != null) {
    const roi = normalizeRoi(settings.roi);
    if (!roi) errors.push('OCR 选区无效，请重新框选或清空。');
  }
  return errors;
}

export function buildInferPayload(
  settings: RecognitionSettings,
  target: { imageId?: string; frame?: string },
): { payload: InferPayload | null; errors: string[] } {
  const errors = validateRecognitionSettings(settings);
  const hasImage = typeof target.imageId === 'string' && target.imageId.length > 0;
  const hasFrame = typeof target.frame === 'string' && target.frame.length > 0;
  if (hasImage === hasFrame) {
    errors.push('单次推理必须且只能提供图片 ID 或视频帧。');
  }
  if (errors.length > 0) return { payload: null, errors };
  const payload: InferPayload = {
    ocr: settings.ocr,
    confidence: settings.confidence,
  };
  if (settings.backend !== undefined) payload.backend = settings.backend;
  const modelId = settings.modelId.trim();
  if (modelId) payload.modelId = modelId;
  if (hasImage) payload.imageId = target.imageId;
  else payload.frame = target.frame;
  if (settings.ocr && settings.roi) {
    const roi = normalizeRoi(settings.roi);
    if (roi) payload.roi = roi;
  }
  return { payload, errors };
}

export function buildStreamInferSettings(
  settings: RecognitionSettings,
): { settings: StreamInferSettings | null; errors: string[] } {
  const errors = validateRecognitionSettings(settings);
  if (errors.length > 0) return { settings: null, errors };
  const next: StreamInferSettings = {
    ocr: settings.ocr,
    confidence: settings.confidence,
  };
  if (settings.backend !== undefined) next.backend = settings.backend;
  const modelId = settings.modelId.trim();
  if (modelId) next.modelId = modelId;
  if (settings.ocr && settings.roi) {
    const roi = normalizeRoi(settings.roi);
    if (roi) next.roi = roi;
  }
  return { settings: next, errors: [] };
}

export function presentedFrameIdentity(input: {
  mediaTime?: number;
  presentedFrames?: number;
  currentTime?: number;
}): string | null {
  if (finite(input.mediaTime)) return `media:${input.mediaTime}`;
  if (finite(input.presentedFrames)) return `presented:${input.presentedFrames}`;
  if (finite(input.currentTime)) return `clock:${input.currentTime}`;
  return null;
}

export function createRecognitionMetricWindow(): RecognitionMetricWindow {
  return {
    endToEndMs: [],
    completedAt: [],
    lastServerLatencyMs: null,
  };
}

function appendBounded(values: readonly number[], value: number, limit: number): number[] {
  const next = [...values, value];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export function recordRecognitionMetric(
  current: RecognitionMetricWindow,
  sample: {
    endToEndMs: number;
    completedAt: number;
    serverLatencyMs?: number | null;
  },
): RecognitionMetricWindow {
  const endToEndMs =
    finite(sample.endToEndMs) && sample.endToEndMs >= 0
      ? appendBounded(current.endToEndMs, sample.endToEndMs, LATENCY_WINDOW_SIZE)
      : current.endToEndMs;
  const completedAt =
    finite(sample.completedAt) && sample.completedAt >= 0
      ? appendBounded(current.completedAt, sample.completedAt, FPS_WINDOW_SIZE)
      : current.completedAt;
  const lastServerLatencyMs =
    finite(sample.serverLatencyMs) && sample.serverLatencyMs >= 0
      ? sample.serverLatencyMs
      : current.lastServerLatencyMs;
  return { endToEndMs, completedAt, lastServerLatencyMs };
}

export function percentileValue(
  values: readonly number[],
  percentile: number,
): number | null {
  const sorted = values.filter((value) => finite(value) && value >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const ratio = finite(percentile) ? clamp(percentile, 0, 1) : 0;
  const position = (sorted.length - 1) * ratio;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const fraction = position - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction;
}

export function sampledRecognitionFps(completionTimes: readonly number[]): number {
  const times = completionTimes.filter((value) => finite(value) && value >= 0);
  if (times.length < 2) return 0;
  const spanMs = times[times.length - 1] - times[0];
  if (spanMs <= 0) return 0;
  return ((times.length - 1) * 1000) / spanMs;
}

export function summarizeRecognitionMetrics(
  window: RecognitionMetricWindow,
): RecognitionMetricSummary {
  return {
    endToEndP50Ms: percentileValue(window.endToEndMs, 0.5),
    endToEndP95Ms: percentileValue(window.endToEndMs, 0.95),
    sampledFps: sampledRecognitionFps(window.completedAt),
    lastServerLatencyMs: window.lastServerLatencyMs,
  };
}

export function shouldPublishRecognitionStats(
  lastPublishedAt: number | null,
  now: number,
): boolean {
  if (!finite(now)) return false;
  if (lastPublishedAt === null || !finite(lastPublishedAt)) return true;
  if (now < lastPublishedAt) return true;
  return now - lastPublishedAt >= STATS_PUBLISH_INTERVAL_MS;
}

export function base64FromDataUrl(dataUrl: string): string | null {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:image\/(?:jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const value = match[1].replace(/\s+/g, '');
  return value.length > 0 ? value : null;
}

export function displayCaptureSupport(input: {
  hasGetDisplayMedia?: boolean;
  isSecureContext?: boolean;
}): CaptureSupport {
  const secureContext = input.isSecureContext !== false;
  if (!input.hasGetDisplayMedia) {
    return {
      supported: false,
      secureContext,
      message:
        '兼容性：当前环境不支持 getDisplayMedia 窗口共享。请改用项目样本或本机视频回放，或使用支持该 API 的桌面/Chromium 浏览器。',
    };
  }
  if (!secureContext) {
    return {
      supported: false,
      secureContext: false,
      message:
        '兼容性：窗口共享需要本机安全上下文（桌面应用或 localhost/HTTPS）。当前页面不可用，请改用样本或视频回放。',
    };
  }
  return {
    supported: true,
    secureContext: true,
    message:
      '兼容性：需要用户点击后授权共享指定窗口；仅在桌面/Chromium 等支持 getDisplayMedia 的环境可用。请只选择你拥有或获授权的离线游戏测试画面。',
  };
}

export function liveActionAllowed(input: {
  source: RecognitionSource;
  captureActive: boolean;
  running: boolean;
  blocked: boolean;
  hidden: boolean;
}): boolean {
  return (
    input.source === 'display' &&
    input.captureActive &&
    input.running &&
    !input.blocked &&
    !input.hidden
  );
}

export function shortHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function sanitizeToken(text: string, maxLength = 32): string {
  const cleaned = (typeof text === 'string' ? text : '')
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
  return cleaned || '';
}

export function stripFileExtension(name: string): string {
  const trimmed = (typeof name === 'string' ? name : '').trim();
  const index = trimmed.lastIndexOf('.');
  return index > 0 ? trimmed.slice(0, index) : trimmed;
}

export function videoGroupForFile(file: {
  name: string;
  size?: number;
  lastModified?: number;
}): string {
  const name = typeof file?.name === 'string' ? file.name : '';
  const size = finite(file?.size) ? Math.trunc(file.size) : 0;
  const modified = finite(file?.lastModified) ? Math.trunc(file.lastModified) : 0;
  const token = sanitizeToken(stripFileExtension(name), 28) || 'clip';
  const digest = shortHash(`${name}|${size}|${modified}`);
  return `video-${token}-${digest}`;
}

export function captureSessionGroup(nonce: string): string {
  const raw = typeof nonce === 'string' && nonce.trim() ? nonce.trim() : `${Date.now()}`;
  const token = sanitizeToken(raw, 32) || shortHash(raw);
  return `display-${token}`;
}

export function createSessionNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function hardExampleName(
  kind: 'video' | 'display',
  sourceName: string,
  sequence: number,
  group: string,
): string {
  const token = sanitizeToken(stripFileExtension(sourceName), 36) || 'frame';
  const ordinal = String(Math.max(0, Number.isFinite(sequence) ? Math.trunc(sequence) : 0)).padStart(
    4,
    '0',
  );
  return `${kind}-${token}-${ordinal}-${shortHash(group)}.jpg`;
}

export function fitFrameSize(
  width: number,
  height: number,
  maxDimension = MAX_SOURCE_DIMENSION,
): { width: number; height: number } {
  if (!finite(width) || !finite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const limit = finite(maxDimension) ? Math.max(1, maxDimension) : MAX_SOURCE_DIMENSION;
  const scale = Math.min(1, limit / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export { observationNeedsTakeover };

export function recognitionOutcome(
  observation: Observation | null | undefined,
  classes: readonly string[],
  confidence: number,
  failed: boolean,
): ObservationClass | 'not-run' {
  if (observationNeedsTakeover(observation, classes)) return 'blocked';
  if (!observation && !failed) return 'not-run';
  return classifyObservation(observation, confidence, failed);
}

export function planHardExample(params: {
  source: RecognitionSource;
  observation: Observation | null | undefined;
  confidence: number;
  failed: boolean;
  hasFrame: boolean;
  sample?: Sample | null;
  classes: readonly string[];
}): HardExamplePlan {
  const { source, observation, confidence, failed, hasFrame, sample, classes } = params;
  const kind = recognitionOutcome(observation, classes, confidence, failed);

  if (observation?.blocked || kind === 'blocked') {
    return {
      eligible: false,
      boxes: [],
      kind: 'blocked',
      reason: '检测到验证或安全挑战，已暂停并解除联动；请人工接管，不收集自动标注。',
    };
  }
  if (kind === 'not-run') {
    return {
      eligible: false,
      boxes: [],
      kind,
      reason: '请先完成一次识别，再收集难例。',
    };
  }

  if (source === 'sample') {
    if (!sample) {
      return { eligible: false, boxes: [], kind, reason: '未选择项目样本。' };
    }
    if (sample.reviewed) {
      return {
        eligible: false,
        boxes: [],
        kind,
        reason: '该样本已审核，不覆盖手工标注。',
      };
    }
    if (sample.boxes.length > 0) {
      return {
        eligible: false,
        boxes: [],
        kind,
        reason: '该样本已有标注框，不覆盖手工标注或既有待审框。',
      };
    }
    const boxes = observation ? detectionsToPendingBoxes(observation.detections, classes) : [];
    if (boxes.length === 0) {
      return {
        eligible: false,
        boxes: [],
        kind,
        reason: '未命中或出错时样本仍保持未审空框，无需重复写入；可前往标注处理。',
      };
    }
    return {
      eligible: true,
      boxes,
      kind,
      reason: '将把当前检测框写为待审框，不改变样本审核状态。',
    };
  }

  if (!hasFrame) {
    return {
      eligible: false,
      boxes: [],
      kind,
      reason: failed
        ? '推理出错，但当前没有可保存的视频帧；请重新开始后收集。'
        : '当前没有可保存的视频帧。',
    };
  }
  const boxes = observation ? detectionsToPendingBoxes(observation.detections, classes) : [];
  if (kind === 'error') {
    return {
      eligible: true,
      boxes: [],
      kind,
      reason: '推理出错：将回传当前帧为空框待审难例，不会自动确认为负样本。',
    };
  }
  if (kind === 'no-hit') {
    return {
      eligible: true,
      boxes: [],
      kind,
      reason: '未命中：将回传当前帧为空框待审难例，不会自动确认负样本。',
    };
  }
  if (kind === 'low-confidence') {
    return {
      eligible: true,
      boxes,
      kind,
      reason: '低置信：将把检测框作为待审框回传，不覆盖任何人工标注。',
    };
  }
  return {
    eligible: true,
    boxes,
    kind,
    reason: '将把当前检测框作为待审难例回传；同一录像共享分组。',
  };
}

export const OBSERVATION_KIND_LABEL: Record<ObservationClass | 'not-run', string> = {
  blocked: '人工接管',
  error: '识别出错',
  'no-hit': '未命中',
  'low-confidence': '低置信',
  detected: '已命中',
  'not-run': '未识别',
};
