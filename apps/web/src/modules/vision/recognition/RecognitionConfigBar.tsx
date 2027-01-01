import { LoaderCircle, Play, RefreshCw, ScanLine, ScanText, Scan, Square, Zap } from 'lucide-react';
import {
  hasAnyInferenceBackend,
  inferenceBackendChoices,
  jobModelSummary,
  type WarmupPlan,
} from '../backends';
import { parseVisionProfile } from '../profile';
import type { InferBackend, Job, VisionBackends, WarmupResult } from '../types';
import type { NormalizedRoi, RecognitionSource } from './logic';
import type { SkillReading } from './useDetectionSignals';
import { DETECTION_RATES, SKILL_RATES, TEXT_RATES, type StreamRates } from './cadence';
import type { RecognitionStats } from './RecognitionResults';

const ROI_KEYS: Array<keyof NormalizedRoi> = ['x', 'y', 'w', 'h'];

interface RecognitionConfigBarProps {
  source: RecognitionSource;
  backends: VisionBackends;
  backend: InferBackend;
  onBackendChange: (backend: InferBackend) => void;
  warmupPlan: WarmupPlan;
  warmupRunning: boolean;
  warmupResult: WarmupResult | null;
  warmupError: string;
  onWarmup: () => void;
  onWarmupCancel: () => void;
  modelJobs: Job[];
  modelsLoading: boolean;
  modelsError: string;
  onRefreshModels: () => void;
  modelId: string;
  onModelChange: (id: string) => void;
  ocr: boolean;
  onOcrChange: (checked: boolean) => void;
  confidence: number;
  onConfidenceChange: (value: number) => void;
  rates: StreamRates;
  onDetectionRate: (value: number) => void;
  onTextRate: (value: number) => void;
  skillHz: number;
  onSkillRate: (value: number) => void;
  skills: SkillReading | null;
  hasScenes: boolean;
  readOnScene: boolean;
  onSceneReading: (value: boolean) => void;
  roi: NormalizedRoi | null;
  roiEditing: boolean;
  roiBase: NormalizedRoi;
  onRoiField: (key: keyof NormalizedRoi, value: string) => void;
  onStartRoiEdit: () => void;
  onCancelRoiEdit: () => void;
  onClearRoi: () => void;
  settingsErrors: string[];
  phase: string;
  acquiring: boolean;
  stats: RecognitionStats;
}

interface RateControlProps {
  kind: 'detect' | 'skill' | 'text';
  value: number;
  actual: number;
  completed: number;
  ceiling?: number;
  onChange: (value: number) => void;
  disabled: boolean;
}

const RATE_FIELDS = {
  detect: { label: '目标检测', icon: Scan, choices: DETECTION_RATES, unit: '帧' },
  skill: { label: '技能状态', icon: Zap, choices: SKILL_RATES, unit: '次' },
  text: { label: '文字识别', icon: ScanText, choices: TEXT_RATES, unit: '次' },
};

function RateControl({ kind, value, actual, completed, ceiling, onChange, disabled }: RateControlProps) {
  const { label, icon: Icon, choices: options, unit } = RATE_FIELDS[kind];
  return (
    <label
      className={`vr-rate-control is-${kind}`}
      title={kind === 'skill' ? '从目标检测结果提取技能状态，不重复调用模型' : undefined}
    >
      <span>
        <Icon size={15} aria-hidden="true" />
        {label}
      </span>
      <select
        aria-label={`${label}频率上限`}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        disabled={disabled}
      >
        {options.map((hz) => (
          <option key={hz} value={hz} disabled={ceiling !== undefined && hz > ceiling}>
            {hz} {unit}/秒
          </option>
        ))}
      </select>
      <small>
        {completed > 0 ? (
          <>最近 <b>{actual > 0 ? actual.toFixed(1) : '—'}</b> {unit}/秒 · 共 {completed} {unit}</>
        ) : '等待采样'}
      </small>
    </label>
  );
}

export function RecognitionConfigBar({
  source,
  backends,
  backend,
  onBackendChange,
  warmupPlan,
  warmupRunning,
  warmupResult,
  warmupError,
  onWarmup,
  onWarmupCancel,
  modelJobs,
  modelsLoading,
  modelsError,
  onRefreshModels,
  modelId,
  onModelChange,
  ocr,
  onOcrChange,
  confidence,
  onConfidenceChange,
  rates,
  onDetectionRate,
  onTextRate,
  skillHz,
  skills,
  onSkillRate,
  hasScenes,
  readOnScene,
  onSceneReading,
  roi,
  roiEditing,
  roiBase,
  onRoiField,
  onStartRoiEdit,
  onCancelRoiEdit,
  onClearRoi,
  settingsErrors,
  phase,
  acquiring,
  stats,
}: RecognitionConfigBarProps) {
  const running = phase === 'running';
  const locked = running || acquiring;
  const hasBackend = hasAnyInferenceBackend(backends);
  const backendChoices = inferenceBackendChoices(
    backends,
    parseVisionProfile(backends.profile),
  );

  return (
    <>
      {!hasBackend && (
        <p className="vr-inline-error" role="status">
          未配置识别后端。仍可预览画面与浏览模型，但不能执行检测或 OCR；请配置 Rust OCR、ONNX、Burn 或{' '}
          <code>MERIDIAN_VISION_PYTHON</code>。
        </p>
      )}
      <div className="vr-config-bar">
        {!running && (
          <div className="vr-config-row">
            <label className="vr-inline-field vr-model-field">
              <span>目标检测模型</span>
              <select
                value={modelId}
                onChange={(event) => onModelChange(event.target.value)}
                disabled={modelsLoading || locked}
                aria-label="选择成功目标检测模型"
              >
                <option value="">不使用模型（仅 OCR）</option>
                {modelJobs.map((job) => (
                  <option key={job.id} value={job.id}>
                    {job.id.slice(0, 8)} · {jobModelSummary(job)} · mAP50{' '}
                    {job.metrics?.map50?.toFixed?.(3) ?? '—'}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="vr-button vr-button-quiet"
              onClick={onRefreshModels}
              disabled={modelsLoading || locked}
            >
              <RefreshCw
                size={13}
                className={modelsLoading ? 'vr-spin' : undefined}
                aria-hidden="true"
              />
              刷新版本
            </button>
            <label className="vr-check">
              <input
                type="checkbox"
                checked={ocr}
                onChange={(event) => onOcrChange(event.target.checked)}
                disabled={locked}
              />
              <span>启用 OCR</span>
            </label>
            <label className="vr-inline-field vr-backend-field">
              <span>识别后端</span>
              <select
                value={backend}
                onChange={(event) => onBackendChange(event.target.value as InferBackend)}
                disabled={locked}
                aria-label="识别后端"
                title={backendChoices.find((choice) => choice.value === backend)?.detail}
              >
                {backendChoices.map((choice) => (
                  <option key={choice.value} value={choice.value} disabled={!choice.available}>
                    {choice.label}
                    {choice.available ? '' : '（未配置）'}
                  </option>
                ))}
              </select>
            </label>
            <label className="vr-inline-field vr-confidence">
              <span>
                检测阈值 <output>{confidence.toFixed(2)}</output>
              </span>
              <input
                type="range"
                min={0.05}
                max={0.95}
                step={0.05}
                value={confidence}
                onChange={(event) => onConfidenceChange(Number(event.target.value))}
                disabled={locked}
              />
            </label>
          </div>
        )}

        {source !== 'sample' && (modelId || ocr) && (
          <div className="vr-rates" role="group" aria-label="连续识别频率">
            {modelId && (
              <RateControl
                kind="detect"
                value={rates.capture}
                actual={stats.actualFps}
                completed={stats.completed}
                onChange={onDetectionRate}
                disabled={acquiring}
              />
            )}
            {skillHz > 0 && (
              <RateControl
                kind="skill"
                value={skillHz}
                actual={skills?.fps ?? 0}
                completed={skills?.completed ?? 0}
                ceiling={rates.capture}
                onChange={onSkillRate}
                disabled={acquiring}
              />
            )}
            {ocr && (
              <RateControl
                kind="text"
                value={rates.ocr}
                actual={modelId ? stats.text.fps : stats.actualFps}
                completed={modelId ? stats.text.completed : stats.completed}
                ceiling={modelId ? rates.capture : undefined}
                onChange={onTextRate}
                disabled={acquiring}
              />
            )}
            {modelId && hasScenes && ocr && !running && (
              <label className="vr-check" title="场景类别连续两帧发生变化时提前读字，每秒合计不超过 4 次">
                <input type="checkbox" checked={readOnScene} disabled={acquiring}
                  onChange={(event) => onSceneReading(event.target.checked)} />
                <span>切换场景时加读</span>
              </label>
            )}
            <small className="vr-rate-hint">
              {running ? (
                <>
                  {modelId && <span title={modelId}>模型 {modelId.slice(0, 8)} · </span>}
                  阈值 {confidence.toFixed(2)}
                  {ocr && (roi ? ' · 选区读字' : ' · 整图读字')}
                  {modelId && hasScenes && ocr && readOnScene && ' · 切场加读'}
                </>
              ) : modelId && ocr
                ? '文字从已检测画面取样，含加读每秒最多 4 次。'
                : '运行中可调频，忙碌时跳过旧帧。'}
            </small>
          </div>
        )}

        {!running && (backends.onnx || backends.burn) && backend !== 'python' && (
          <div className="vr-warmup-row">
            {warmupRunning ? (
              <button type="button" className="vr-button is-danger" onClick={onWarmupCancel}>
                <Square size={12} aria-hidden="true" />
                取消预热
              </button>
            ) : (
              <button
                type="button"
                className="vr-button"
                onClick={onWarmup}
                disabled={locked || !warmupPlan.eligible}
                title={warmupPlan.hint}
                aria-describedby="vr-warmup-hint"
              >
                <Play size={12} aria-hidden="true" />
                {warmupPlan.mode === 'burn' || (!backends.onnx && backends.burn)
                  ? '预热 Burn'
                  : '预热 ONNX'}
              </button>
            )}
            <span id="vr-warmup-hint" className="vr-warmup-hint">
              {warmupRunning
                ? '正在初始化模型，不采集画面或触发动作。'
                : warmupPlan.hint}
            </span>
            {warmupResult && (
              <span className="vr-warmup-result" role="status" aria-live="polite">
                预热完成 · {warmupResult.backend === 'burn' ? 'Burn' : 'ONNX'} ·{' '}
                {warmupResult.provider || '—'}
                {warmupResult.ocrProvider && warmupResult.ocrProvider !== warmupResult.provider
                  ? ` · 文字 ${warmupResult.ocrProvider}`
                  : ''} · {Math.round(warmupResult.latencyMs)} ms
              </span>
            )}
            {warmupError && (
              <span className="vr-warmup-error" role="alert">
                {warmupError}
              </span>
            )}
          </div>
        )}

        {!running && ocr && (
          <div className="vr-roi-row">
            <span className="vr-roi-label">OCR 选区（可选，默认整张图）</span>
            <div className="vr-roi-fields">
              {ROI_KEYS.map((key) => (
                <label key={key} className="vr-roi-field">
                  <span>{key.toUpperCase()}</span>
                  <input
                    type="number"
                    min={0.01}
                    max={1}
                    step={0.01}
                    value={(roi ? roi[key] : roiBase[key]).toFixed(2)}
                    onChange={(event) => onRoiField(key, event.target.value)}
                    disabled={locked}
                    aria-label={`OCR 选区 ${key.toUpperCase()}`}
                  />
                </label>
              ))}
            </div>
            <button
              type="button"
              className={`vr-button ${roiEditing ? 'is-primary' : ''}`}
              onClick={onStartRoiEdit}
              disabled={locked}
            >
              <ScanLine size={13} aria-hidden="true" />
              {roiEditing ? '重新框选' : '在画面上框选'}
            </button>
            {roiEditing && (
              <button type="button" className="vr-button" onClick={onCancelRoiEdit}>
                取消框选
              </button>
            )}
            {roi && (
              <button
                type="button"
                className="vr-button vr-button-quiet"
                onClick={onClearRoi}
                disabled={locked}
              >
                清除选区
              </button>
            )}
          </div>
        )}

        {(modelsError || settingsErrors.length > 0) && (
          <p className="vr-config-guidance" role="status">
            {modelsError || settingsErrors.join(' ')}
          </p>
        )}
      </div>
    </>
  );
}
