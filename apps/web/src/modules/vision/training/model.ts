import {
  normalizeBackends,
  normalizeJobBackend,
  jobBackend,
  jobHasUsableModel,
} from '../backends.ts';
import type {
  Box,
  Detection,
  Job,
  JobBackend,
  Observation,
  Project,
  Runtime,
  Sample,
  TrainParameters,
  VisionBackends,
} from '../types';

export type { TrainBackend, TrainBase, TrainDevice } from '../types';

export const TRAIN_LIMITS = {
  epochs: { min: 1, max: 500, step: 1 },
  imgsz: { min: 128, max: 1280, step: 32 },
  batch: { min: 1, max: 32, step: 1 },
  confidence: { min: 0.05, max: 0.95, step: 0.05 },
} as const;

export const PSEUDO_LABEL_BATCH_LIMIT = 200;

export type TrainOptions = TrainParameters;

export interface DatasetSummary {
  reviewed: number;
  unreviewed: number;
  positives: number;
  negatives: number;
  targetBoxes: number;
  groups: number;
}

export interface DatasetSplitPreview {
  trainGroups: string[];
  valGroups: string[];
  trainSamples: number;
  valSamples: number;
  trainTargets: number;
  valTargets: number;
}

export interface DatasetPrecheck {
  ok: boolean;
  blocking: string[];
  warnings: string[];
  summary: DatasetSummary;
  split: DatasetSplitPreview;
}

export interface PseudoLabelProgress {
  total: number;
  processed: number;
  saved: number;
  noHit: number;
  skipped: number;
  errors: number;
  blocked: boolean;
  cancelled: boolean;
  stopped: boolean;
  savedIds: string[];
  messages: string[];
}

export interface PseudoLabelRunner {
  candidates: readonly Sample[];
  classes: readonly string[];
  signal: AbortSignal;
  infer: (sample: Sample, signal: AbortSignal) => Promise<Observation>;
  canWrite: (sample: Sample) => boolean;
  save: (sample: Sample, boxes: Box[], signal: AbortSignal) => Promise<Sample | null>;
  isFatalError?: (error: unknown) => boolean;
  onProgress?: (progress: PseudoLabelProgress) => void;
}

const VERIFICATION_CLASS = 'verification_required';
const JOB_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function jobTimeText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  return JOB_TIME_FORMATTER.format(new Date(value));
}

export function shortJobId(value: string): string {
  return value.length > 10 ? `${value.slice(0, 8)}…` : value;
}

export function errorText(error: unknown, fallback = '操作失败'): string {
  if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.trim()
  ) {
    return error.message;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError')
  );
}

export function isStaleRevisionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { status?: unknown; code?: unknown; message?: unknown };
  const code = typeof value.code === 'string' ? value.code.toLowerCase() : '';
  if (code === 'duplicate_detected') return false;
  if (value.status === 409) return true;
  if (/revision|stale|conflict|outdated/.test(code)) return true;
  const message = typeof value.message === 'string' ? value.message : '';
  return /(?:revision|版本|过期|冲突|已更新|已变化)/i.test(message) && /(?:409|冲突|过期|revision|版本)/i.test(message);
}

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = a[index].codePointAt(0)! - b[index].codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function sortedReviewedGroups(project: Project): string[] {
  const groups = new Set<string>();
  for (const sample of project.images) {
    if (sample.reviewed) groups.add(sample.group);
  }
  return Array.from(groups).sort(compareCodePoints);
}

export function deterministicValidationGroups(project: Project): string[] {
  const groups = sortedReviewedGroups(project);
  if (groups.length < 2) return [];
  const count = Math.ceil(groups.length / 5);
  return groups.slice(groups.length - count);
}

export function buildDatasetPrecheck(project: Project): DatasetPrecheck {
  const reviewedSamples = project.images.filter((sample) => sample.reviewed);
  const reviewGroupSet = new Set(reviewedSamples.map((sample) => sample.group));
  const groups = Array.from(reviewGroupSet).sort(compareCodePoints);
  const valGroups = deterministicValidationGroups(project);
  const valSet = new Set(valGroups);
  const trainGroups = groups.filter((group) => !valSet.has(group));

  let positives = 0;
  let negatives = 0;
  let targetBoxes = 0;
  let invalidBoxes = 0;
  let trainSamples = 0;
  let valSamples = 0;
  let trainTargets = 0;
  let valTargets = 0;

  for (const sample of reviewedSamples) {
    const hasTarget = sample.boxes.length > 0;
    if (hasTarget) positives += 1;
    else negatives += 1;
    targetBoxes += sample.boxes.length;
    for (const box of sample.boxes) {
      if (
        !Number.isInteger(box.classId) ||
        box.classId < 0 ||
        box.classId >= project.classes.length ||
        !Number.isFinite(box.x) ||
        !Number.isFinite(box.y) ||
        !Number.isFinite(box.w) ||
        !Number.isFinite(box.h)
      ) {
        invalidBoxes += 1;
      }
    }
    if (valSet.has(sample.group)) {
      valSamples += 1;
      if (hasTarget) valTargets += 1;
    } else {
      trainSamples += 1;
      if (hasTarget) trainTargets += 1;
    }
  }

  const summary: DatasetSummary = {
    reviewed: reviewedSamples.length,
    unreviewed: project.images.length - reviewedSamples.length,
    positives,
    negatives,
    targetBoxes,
    groups: groups.length,
  };
  const split: DatasetSplitPreview = {
    trainGroups,
    valGroups,
    trainSamples,
    valSamples,
    trainTargets,
    valTargets,
  };
  const blocking: string[] = [];
  const warnings: string[] = [];

  if (reviewedSamples.length === 0) {
    blocking.push('还没有人工确认的样本；请先审核有框图或确认空框负样本。');
  }
  if (groups.length < 2) {
    blocking.push('至少需要 2 个不同分组的已审样本，才能按组确定训练与验证集。');
  }
  if (groups.length >= 2 && trainTargets < 1) {
    blocking.push('训练集至少需要 1 个带标注框的目标样本。');
  }
  if (groups.length >= 2 && valGroups.length > 0 && valTargets === 0) {
    warnings.push('验证集当前没有目标框，验证指标可能无法反映检测效果。');
  }
  if (summary.unreviewed > 0) {
    warnings.push(`${summary.unreviewed} 张未审样本不会参与训练或验证。`);
  }
  if (invalidBoxes > 0) {
    warnings.push(`存在 ${invalidBoxes} 个越界类别或坐标无效的标注框，请先检查标注。`);
  }

  return {
    ok: blocking.length === 0,
    blocking,
    warnings,
    summary,
    split,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function sortJobs(jobs: readonly Job[]): Job[] {
  return jobs
    .map((job, index) => ({ job, index }))
    .sort((left, right) => {
      const created = finiteOr(right.job.createdAt, 0) - finiteOr(left.job.createdAt, 0);
      return created !== 0 ? created : left.index - right.index;
    })
    .map((entry) => entry.job);
}

export function getActiveJob(jobs: readonly Job[]): Job | null {
  const sorted = sortJobs(jobs);
  return sorted.find((job) => job.status === 'queued' || job.status === 'running') ?? null;
}

export function getLatestSuccessfulModel(jobs: readonly Job[]): Job | null {
  const sorted = sortJobs(jobs);
  return sorted.find((job) => job.status === 'succeeded' && job.hasModel) ?? null;
}

export function trainingModelJobs(jobs: readonly Job[]): Job[] {
  return sortJobs(jobs).filter(jobHasUsableModel);
}

export function getLatestUsableModel(jobs: readonly Job[]): Job | null {
  return trainingModelJobs(jobs)[0] ?? null;
}

export function latestNativeModelForBackend(
  jobs: readonly Job[],
  backend: JobBackend,
): Job | null {
  return (
    sortJobs(jobs).find(
      (job) =>
        job.status === 'succeeded' &&
        job.hasModel === true &&
        jobBackend(job) === backend,
    ) ?? null
  );
}

export function recommendTrainingOptions(
  precheck: DatasetPrecheck,
  runtime: Runtime | null,
  latestModel: Job | null,
  backend: JobBackend = 'python',
  backends?: VisionBackends | null,
): TrainOptions {
  const targets = precheck.split.trainTargets;
  const epochs = targets >= 200 ? 60 : targets >= 50 ? 80 : 100;
  const effectiveBackends = normalizeBackends(backends ?? runtime?.backends);
  const batch =
    backend === 'burn'
      ? targets >= 160
        ? 16
        : 8
      : runtime?.cuda
        ? targets >= 160
          ? 16
          : 8
        : 4;
  const device: TrainOptions['device'] =
    backend === 'burn' ? 'auto' : runtime?.cuda ? '0' : runtime?.ready ? 'cpu' : 'auto';
  const compatibleModel =
    latestModel &&
    latestModel.status === 'succeeded' &&
    latestModel.hasModel &&
    jobBackend(latestModel) === backend
      ? latestModel
      : null;
  const base: TrainOptions['base'] = compatibleModel
    ? 'previous'
    : backend === 'burn'
      ? effectiveBackends.burnPretrained
        ? 'pretrained'
        : 'scratch'
      : runtime?.pretrained
        ? 'pretrained'
        : 'scratch';
  return { backend, epochs, imgsz: 640, batch, device, base };
}

export function validateTrainingOptions(
  options: TrainOptions,
  precheck: DatasetPrecheck,
  runtime: Runtime | null,
  latestModel: Job | null,
  backends?: VisionBackends | null,
): string[] {
  const errors: string[] = [];
  const backend = normalizeJobBackend(options.backend);
  const effectiveBackends = backends
    ? normalizeBackends(backends)
    : runtime?.backends
      ? normalizeBackends(runtime.backends)
      : null;
  if (!precheck.ok) errors.push(...precheck.blocking);

  if (!Number.isInteger(options.epochs) || options.epochs < 1 || options.epochs > 500) {
    errors.push('训练轮数需为 1–500 的整数。');
  }
  if (
    !Number.isInteger(options.imgsz) ||
    options.imgsz < TRAIN_LIMITS.imgsz.min ||
    options.imgsz > TRAIN_LIMITS.imgsz.max ||
    (options.imgsz - TRAIN_LIMITS.imgsz.min) % TRAIN_LIMITS.imgsz.step !== 0
  ) {
    errors.push('输入尺寸需为 128–1280 且按 32 递增的整数（128、160…1280）。');
  }
  if (!Number.isInteger(options.batch) || options.batch < 1 || options.batch > 32) {
    errors.push('批大小需为 1–32 的整数。');
  }
  if (!['auto', 'cpu', '0'].includes(options.device)) {
    errors.push('设备只能选择自动、CPU 或 GPU 0。');
  }
  if (options.backend !== undefined && !['python', 'burn'].includes(options.backend)) {
    errors.push('训练后端只能选择 Python 或 Burn。');
  }
  if (!['scratch', 'pretrained', 'previous'].includes(options.base)) {
    errors.push('起始权重只能选择从头训练、本地预训练或上一版。');
  }

  if (backend === 'burn') {
    if (effectiveBackends && !effectiveBackends.burn) {
      errors.push('未配置 Burn 训练后端；请启用 Burn 组件，或改用 Python 后端。');
    } else if (!effectiveBackends) {
      errors.push('未配置 Burn 训练后端；无法确认 Burn 可用。');
    }
    if (options.device !== 'auto') {
      errors.push('Burn 训练仅支持 auto（WGPU）设备。');
    }
    if (options.base === 'pretrained' && !effectiveBackends?.burnPretrained) {
      errors.push('Burn pretrained 基座需要已配置的 Burn 预训练权重。');
    }
    if (options.base === 'previous') {
      if (!latestModel) {
        errors.push('尚无同后端的原生 Burn .bpk 成功版本，不能选择上一版。');
      } else if (!latestModel.hasModel || jobBackend(latestModel) !== 'burn') {
        errors.push('Burn 上一版必须使用同后端且带原生 .bpk 模型的成功版本；ONNX 导出不能继续训练。');
      }
    }
  } else {
    if (effectiveBackends && !effectiveBackends.python) {
      errors.push('未配置 Python 训练后端；请设置 MERIDIAN_VISION_PYTHON 或改用 Burn。');
    } else if (runtime && !runtime.ready) {
      errors.push(runtime.message?.trim() || '本机环境检查未通过，请按环境信息补齐依赖。');
    }
    if (options.device === '0' && (!runtime || !runtime.cuda)) {
      errors.push('GPU 训练需先执行环境检查并确认 CUDA 可用。');
    }
    if (options.base === 'pretrained' && (!runtime || !runtime.pretrained)) {
      errors.push('本机预训练权重不可用；请先检查环境，或改用从头训练。');
    }
    if (options.base === 'previous') {
      if (!latestModel || !latestModel.hasModel) {
        errors.push('尚无带模型文件的上一次成功版本，不能选择上一版；ONNX 导出不能继续训练。');
      } else if (jobBackend(latestModel) !== 'python') {
        errors.push('Python 上一版必须使用同后端且带原生 .pt 模型的成功版本。');
      }
    }
  }

  return Array.from(new Set(errors));
}

export function switchTrainingBackend(
  options: TrainOptions,
  backend: JobBackend,
  runtime: Runtime | null,
  jobs: readonly Job[],
  backends?: VisionBackends | null,
): TrainOptions {
  const effectiveBackends = normalizeBackends(backends ?? runtime?.backends);
  const next: TrainOptions = { ...options, backend };
  const latest = latestNativeModelForBackend(jobs, backend);
  if (backend === 'burn') {
    next.device = 'auto';
    if (next.base === 'pretrained' && !effectiveBackends.burnPretrained) next.base = 'scratch';
    if (next.base === 'previous' && !latest) next.base = 'scratch';
  } else {
    if (next.base === 'previous' && !latest) next.base = 'scratch';
    if (next.base === 'pretrained' && runtime && !runtime.pretrained) next.base = 'scratch';
  }
  return next;
}

export function jobProgressPercent(job: Job): number {
  if (job.status === 'succeeded') return 100;
  const epochs = finiteOr(job.epochs, 0);
  if (epochs <= 0) return 0;
  return clamp(Math.round((finiteOr(job.epoch, 0) / epochs) * 100), 0, 100);
}

export function metricText(metrics: Record<string, number>, key: string): string {
  const value = metrics?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : '—';
}

export function pseudoLabelCandidates(
  project: Project,
  limit: number = PSEUDO_LABEL_BATCH_LIMIT,
): Sample[] {
  const bounded = clamp(
    Number.isFinite(limit) ? Math.trunc(limit) : PSEUDO_LABEL_BATCH_LIMIT,
    1,
    PSEUDO_LABEL_BATCH_LIMIT,
  );
  const candidates: Sample[] = [];
  for (const sample of project.images) {
    if (!sample.reviewed && sample.boxes.length === 0) {
      candidates.push(sample);
      if (candidates.length >= bounded) break;
    }
  }
  return candidates;
}

export function isPseudoLabelCandidate(sample: Sample | null | undefined): sample is Sample {
  return Boolean(sample && !sample.reviewed && sample.boxes.length === 0);
}

export function detectionsToPendingBoxes(
  detections: readonly Detection[],
  classes: readonly string[],
): Box[] {
  const boxes: Box[] = [];
  for (const detection of detections) {
    if (
      !Number.isInteger(detection.classId) ||
      detection.classId < 0 ||
      detection.classId >= classes.length
    ) {
      continue;
    }
    if (classes[detection.classId].trim().toLowerCase() === VERIFICATION_CLASS) {
      continue;
    }
    if (
      !Number.isFinite(detection.x) ||
      !Number.isFinite(detection.y) ||
      !Number.isFinite(detection.w) ||
      !Number.isFinite(detection.h) ||
      detection.w <= 0 ||
      detection.h <= 0
    ) {
      continue;
    }
    const w = clamp(detection.w, 0.0001, 1);
    const h = clamp(detection.h, 0.0001, 1);
    const x = clamp(detection.x, w / 2, 1 - w / 2);
    const y = clamp(detection.y, h / 2, 1 - h / 2);
    boxes.push({ classId: detection.classId, x, y, w, h });
  }
  return boxes;
}

export function observationToPendingBoxes(
  observation: Observation | null | undefined,
  classes: readonly string[],
): Box[] {
  if (!observation || observation.blocked) return [];
  return detectionsToPendingBoxes(observation.detections, classes);
}

export type ObservationClass =
  | 'blocked'
  | 'error'
  | 'no-hit'
  | 'low-confidence'
  | 'detected';

export function classifyObservation(
  observation: Observation | null | undefined,
  confidence: number,
  failed = false,
): ObservationClass {
  if (failed && !observation) return 'error';
  if (!observation) return 'error';
  if (observation.blocked) return 'blocked';
  if (observation.detections.length === 0) return 'no-hit';
  const maximum = observation.detections.reduce(
    (current, detection) =>
      Number.isFinite(detection.confidence)
        ? Math.max(current, detection.confidence)
        : current,
    0,
  );
  return maximum < confidence ? 'low-confidence' : 'detected';
}

function cloneProgress(progress: PseudoLabelProgress): PseudoLabelProgress {
  return {
    ...progress,
    savedIds: [...progress.savedIds],
    messages: [...progress.messages],
  };
}

function isAbortLike(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isAbortError(error);
}

export async function runPseudoLabelBatch(runner: PseudoLabelRunner): Promise<PseudoLabelProgress> {
  const progress: PseudoLabelProgress = {
    total: runner.candidates.length,
    processed: 0,
    saved: 0,
    noHit: 0,
    skipped: 0,
    errors: 0,
    blocked: false,
    cancelled: runner.signal.aborted,
    stopped: false,
    savedIds: [],
    messages: [],
  };
  const emit = () => runner.onProgress?.(cloneProgress(progress));
  emit();

  for (let index = 0; index < runner.candidates.length; index += 1) {
    if (runner.signal.aborted) {
      progress.cancelled = true;
      break;
    }
    const sample = runner.candidates[index];
    if (!runner.canWrite(sample)) {
      progress.skipped += 1;
      progress.processed += 1;
      emit();
      continue;
    }
    try {
      const observation = await runner.infer(sample, runner.signal);
      if (runner.signal.aborted) {
        progress.cancelled = true;
        break;
      }
      if (observation.blocked) {
        progress.blocked = true;
        progress.stopped = true;
        progress.messages.push(
          observation.reason?.trim() ||
            '检测到验证或安全挑战，批量预标注已停止，请人工接管。',
        );
        break;
      }
      if (observation.detections.length === 0) {
        progress.noHit += 1;
        progress.processed += 1;
        emit();
        continue;
      }
      const boxes = detectionsToPendingBoxes(observation.detections, runner.classes);
      if (boxes.length === 0) {
        progress.errors += 1;
        progress.messages.push(`${sample.name || sample.id}：未得到可用的普通类别框，保持待审。`);
        progress.processed += 1;
        emit();
        continue;
      }
      if (!runner.canWrite(sample)) {
        progress.skipped += 1;
        progress.processed += 1;
        emit();
        continue;
      }
      const saved = await runner.save(sample, boxes, runner.signal);
      if (runner.signal.aborted) {
        progress.cancelled = true;
        break;
      }
      if (saved) {
        progress.saved += 1;
        progress.savedIds.push(saved.id);
      } else {
        progress.skipped += 1;
      }
      progress.processed += 1;
      emit();
    } catch (error) {
      if (isAbortLike(error, runner.signal)) {
        progress.cancelled = true;
        break;
      }
      progress.errors += 1;
      const message = errorText(error, '预标注失败');
      progress.messages.push(`${sample.name || sample.id}：${message}`);
      if (runner.isFatalError?.(error)) {
        progress.stopped = true;
        break;
      }
      progress.processed += 1;
      emit();
    }
  }

  emit();
  return cloneProgress(progress);
}
