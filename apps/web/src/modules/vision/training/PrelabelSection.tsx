import { useEffect, useMemo, useState } from 'react';
import { Square, Upload } from 'lucide-react';
import {
  jobModelSummary,
  validateInferenceBackends,
} from '../backends';
import type { VisionProfile } from '../profile';
import type { Job, Project, Sample, VisionBackends } from '../types';
import {
  PSEUDO_LABEL_BATCH_LIMIT,
  jobTimeText,
  metricText,
  pseudoLabelCandidates,
  shortJobId,
  type PseudoLabelProgress,
} from './model';

const BATCH_LIMITS = [10, 25, 50, 100, PSEUDO_LABEL_BATCH_LIMIT];

interface PrelabelSectionProps {
  workingProject: Project;
  modelJobs: Job[];
  latestModel: Job | null;
  backends: VisionBackends;
  profile: VisionProfile;
  running: boolean;
  progress: PseudoLabelProgress | null;
  notice: string;
  onStart: (options: { modelId: string; confidence: number; limit: number }) => void;
  onAbort: () => void;
  onJumpToAnnotate: (id: string) => void;
}

function finiteNumber(value: string): number {
  if (value.trim() === '') return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function PrelabelSection({
  workingProject,
  modelJobs,
  latestModel,
  backends,
  profile,
  running,
  progress,
  notice,
  onStart,
  onAbort,
  onJumpToAnnotate,
}: PrelabelSectionProps) {
  const [modelId, setModelId] = useState('');
  const [confidence, setConfidence] = useState(0.25);
  const [limit, setLimit] = useState(PSEUDO_LABEL_BATCH_LIMIT);
  const [jumpId, setJumpId] = useState('');

  useEffect(() => {
    if (modelId && !modelJobs.some((job) => job.id === modelId)) setModelId('');
  }, [modelJobs, modelId]);

  const totalPrefillable = useMemo(
    () => pseudoLabelCandidates(workingProject, PSEUDO_LABEL_BATCH_LIMIT).length,
    [workingProject],
  );
  const pendingCandidates = useMemo(
    () => pseudoLabelCandidates(workingProject, PSEUDO_LABEL_BATCH_LIMIT),
    [workingProject],
  );
  const batchCandidates = useMemo(
    () => pseudoLabelCandidates(workingProject, limit),
    [workingProject, limit],
  );
  const savedSamples = useMemo(() => {
    if (!progress) return [];
    return progress.savedIds
      .map((id) => workingProject.images.find((sample) => sample.id === id))
      .filter((sample): sample is Sample => Boolean(sample));
  }, [progress, workingProject]);
  const lastSavedId = progress?.savedIds.at(-1) ?? '';

  useEffect(() => {
    if (lastSavedId) setJumpId(lastSavedId);
  }, [lastSavedId]);

  const jumpOptions = useMemo(() => {
    const seen = new Set(savedSamples.map((sample) => sample.id));
    const options: Array<{ id: string; label: string }> = savedSamples.map((sample) => ({
      id: sample.id,
      label: `${sample.name} · 分组 ${sample.group} · 已预标注`,
    }));
    for (const sample of pendingCandidates) {
      if (!seen.has(sample.id)) {
        options.push({ id: sample.id, label: `${sample.name} · 分组 ${sample.group}` });
      }
    }
    return options;
  }, [pendingCandidates, savedSamples]);

  const modelSelected = Boolean(modelId && modelJobs.some((job) => job.id === modelId));
  const confidenceValid = Number.isFinite(confidence) && confidence > 0 && confidence <= 1;
  const backendErrors = modelSelected
    ? validateInferenceBackends(
        { backend: 'auto', modelId, ocr: false },
        modelJobs,
        backends,
        profile,
      )
    : [];
  const canStart =
    !running &&
    modelSelected &&
    confidenceValid &&
    batchCandidates.length > 0 &&
    backendErrors.length === 0;
  const validationText = !modelJobs.length
    ? ''
    : !modelSelected
      ? '请明确选择一个成功版本。'
      : !confidenceValid
        ? '置信度需在 0 到 1 之间。'
        : (backendErrors[0] ?? '');

  return (
    <section className="vt-section" aria-labelledby="vt-prelabel-title">
      <div className="vt-heading-row">
        <div>
          <h2 id="vt-prelabel-title">批量预标注</h2>
          <p>
            选择成功模型，把“未审核且空框”的样本写成待审框；逐张处理、单次最多{' '}
            {PSEUDO_LABEL_BATCH_LIMIT} 张，可随时中止。
          </p>
        </div>
        <span className="vt-pill is-neutral">待审回流</span>
      </div>

      <div className="vt-prelabel-grid">
        <label className="vt-field vt-field-wide">
          <span>预标注模型</span>
          <select
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            disabled={running}
          >
            <option value="">选择成功版本…</option>
            {modelJobs.map((job) => (
              <option key={job.id} value={job.id}>
                {shortJobId(job.id)} · {jobModelSummary(job)} · mAP50{' '}
                {metricText(job.metrics, 'map50')} ·{' '}
                {jobTimeText(job.createdAt)}
              </option>
            ))}
          </select>
          <small>
            {modelJobs.length
              ? `${modelJobs.length} 个可用版本（含仅 ONNX）`
              : '暂无带原生模型或 ONNX 导出的成功版本'}
          </small>
        </label>
        <label className="vt-field">
              <span>检测阈值</span>
          <input
            type="number"
            min={0.05}
            max={0.95}
            step={0.05}
            value={Number.isNaN(confidence) ? '' : confidence}
            onChange={(event) => setConfidence(finiteNumber(event.target.value))}
            disabled={running}
          />
          <small>0–1</small>
        </label>
        <label className="vt-field">
          <span>本次上限</span>
          <select
            value={limit}
            onChange={(event) => setLimit(Number(event.target.value))}
            disabled={running}
          >
            {BATCH_LIMITS.map((value) => (
              <option key={value} value={value}>
                {value} 张
              </option>
            ))}
          </select>
              <small>逐张处理，最多 {PSEUDO_LABEL_BATCH_LIMIT} 张</small>
        </label>
      </div>

      <div className="vt-prelabel-actions">
        <div className="vt-prelabel-count">
          <strong>{batchCandidates.length}</strong>
          <span>张本次可处理</span>
          <small>共 {totalPrefillable} 张未审空框样本</small>
        </div>
        {modelJobs.length > 0 && (
          <button
            type="button"
            className="vt-button vt-button-quiet"
            onClick={() => setModelId(latestModel?.id ?? '')}
            disabled={running || !latestModel}
          >
            使用最近成功版本
          </button>
        )}
        {running ? (
          <button type="button" className="vt-button is-danger" onClick={onAbort}>
            <Square size={13} aria-hidden="true" />
            中止预标注
          </button>
        ) : (
          <button
            type="button"
            className="vt-button is-primary"
            onClick={() => {
              setJumpId('');
              onStart({ modelId, confidence, limit });
            }}
            disabled={!canStart}
            title={validationText || (modelSelected ? '自动选择后端；不会排队旧请求。' : undefined)}
          >
            <Upload size={14} aria-hidden="true" />
            预标注 {batchCandidates.length} 张为待审
          </button>
        )}
      </div>

      {modelJobs.length === 0 && (
        <p className="vt-inline-alert" role="status">
          先完成任务并获得原生 .pt/.bpk 或 ONNX 导出，再选择版本批量预标注；验证与安全挑战不会自动标注。
        </p>
      )}
      {validationText && modelJobs.length > 0 && (
        <p className="vt-hint">{validationText}</p>
      )}

      {progress && (
        <div className="vt-prelabel-progress" aria-live="polite">
          <div className="vt-progress-meta">
            <span>
              已处理 {progress.processed} / {progress.total}
            </span>
            <strong>
              {progress.total > 0
                ? Math.round((progress.processed / progress.total) * 100)
                : 0}
              %
            </strong>
          </div>
          <div
            className="vt-progress"
            role="progressbar"
            aria-label="批量预标注进度"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.processed}
          >
            <span
              style={{
                width: `${
                  progress.total > 0
                    ? Math.round((progress.processed / progress.total) * 100)
                    : 0
                }%`,
              }}
            />
          </div>
          <div className="vt-progress-counts">
            <span>已写入待审 {progress.saved}</span>
            <span>未命中 {progress.noHit}</span>
            <span>跳过 {progress.skipped}</span>
            <span>错误 {progress.errors}</span>
          </div>
          {progress.blocked && (
            <p className="vt-inline-alert is-error" role="alert">
              检测到验证或安全挑战：预标注已停止，未写入任何框。请人工接管。
            </p>
          )}
        </div>
      )}

      {notice && (
        <p
          className={`vt-inline-alert ${
            progress?.blocked || progress?.stopped ? 'is-error' : ''
          }`}
          role={progress?.blocked ? 'alert' : 'status'}
        >
          {notice}
        </p>
      )}
      {progress && progress.messages.length > 0 && (
        <ul className="vt-messages is-warning">
          {progress.messages.slice(-4).map((message, index) => (
            <li key={`${message}-${index}`}>{message}</li>
          ))}
        </ul>
      )}

      {savedSamples.length > 0 && (
        <div className="vt-saved-list">
          <div className="vt-heading-row">
            <div>
              <h3>本次已预标注（仍需人工审核）</h3>
              <p>点击任一项直接跳转标注页；不会覆盖已审核或已有框的样本。</p>
            </div>
          </div>
          <div className="vt-saved-grid">
            {savedSamples.map((sample) => (
              <button
                key={sample.id}
                type="button"
                className="vt-saved-item"
                onClick={() => onJumpToAnnotate(sample.id)}
              >
                <strong>{sample.name}</strong>
                <small>
                  分组 {sample.group} · {sample.boxes.length} 个待审框
                </small>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="vt-jump-row">
        <label className="vt-field vt-field-wide">
          <span>选图跳转标注</span>
          <select
            value={jumpOptions.some((option) => option.id === jumpId) ? jumpId : ''}
            onChange={(event) => setJumpId(event.target.value)}
            aria-label="选择要跳转标注的待审图片"
          >
            <option value="">选择待审图片…</option>
            {jumpOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="vt-button"
          onClick={() => onJumpToAnnotate(jumpId)}
          disabled={!jumpId || !jumpOptions.some((option) => option.id === jumpId)}
        >
          前往标注
        </button>
      </div>
    </section>
  );
}
