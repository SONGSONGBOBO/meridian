import {
  AlertTriangle,
  CheckCircle2,
  Gauge,
  LoaderCircle,
  Play,
  Search,
} from 'lucide-react';
import {
  hasAnyTrainingBackend,
  normalizeJobBackend,
  trainingBackendChoices,
  trainingBackendGuidance,
} from '../backends';
import { visionProfileLabel, type VisionProfile } from '../profile';
import type { Job, Runtime, VisionBackends } from '../types';
import {
  TRAIN_LIMITS,
  shortJobId,
  type DatasetPrecheck,
  type TrainBase,
  type TrainDevice,
  type TrainOptions,
} from './model';

interface TrainingControlsProps {
  precheck: DatasetPrecheck;
  options: TrainOptions;
  onOption: <K extends keyof TrainOptions>(key: K, value: TrainOptions[K]) => void;
  onApplyRecommended: () => void;
  runtime: Runtime | null;
  runtimeLoading: boolean;
  runtimeError: string;
  backends: VisionBackends;
  profile: VisionProfile;
  canCheckRuntime: boolean;
  onCheckRuntime: () => void;
  optionErrors: string[];
  actionError: string;
  actionMessage: string;
  starting: boolean;
  activeJob: Job | null;
  latestModel: Job | null;
  projectRevision: number;
  startDisabled: boolean;
  onStart: () => void;
}

function finiteNumber(value: string): number {
  if (value.trim() === '') return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function TrainingControls({
  precheck,
  options,
  onOption,
  onApplyRecommended,
  runtime,
  runtimeLoading,
  runtimeError,
  backends,
  profile,
  canCheckRuntime,
  onCheckRuntime,
  optionErrors,
  actionError,
  actionMessage,
  starting,
  activeJob,
  latestModel,
  projectRevision,
  startDisabled,
  onStart,
}: TrainingControlsProps) {
  const activeBackend = normalizeJobBackend(options.backend);
  const backendChoices = trainingBackendChoices(backends, profile);
  const activeBackendChoice = backendChoices.find(
    (choice) => choice.value === activeBackend,
  );
  const backendGuidance = trainingBackendGuidance(activeBackend, backends);
  const hasTrainingBackend = hasAnyTrainingBackend(backends);

  return (
    <>
      <section className="vt-section vt-dataset-section" aria-labelledby="vt-dataset-title">
        <div className="vt-heading-row">
          <div>
            <h2 id="vt-dataset-title">数据集预检</h2>
            <p>人工确认的样本才参与训练；约 20% 分组留作验证。</p>
          </div>
          <span className={`vt-pill ${precheck.ok ? 'is-ok' : 'is-warn'}`}>
            {precheck.ok ? '可训练' : '未就绪'}
          </span>
        </div>

        <dl className="vt-stats">
          <div>
            <dt>已审正样本</dt>
            <dd>{precheck.summary.positives}</dd>
          </div>
          <div>
            <dt>空框负样本</dt>
            <dd>{precheck.summary.negatives}</dd>
          </div>
          <div>
            <dt>待审</dt>
            <dd>{precheck.summary.unreviewed}</dd>
          </div>
          <div>
            <dt>已审分组</dt>
            <dd>{precheck.summary.groups}</dd>
          </div>
        </dl>

        <div className="vt-split">
          <div>
            <span className="vt-split-label">训练集</span>
            <strong>
              {precheck.split.trainGroups.length} 组 · {precheck.split.trainSamples} 图 ·{' '}
              {precheck.split.trainTargets} 个目标样本
            </strong>
            <small title={precheck.split.trainGroups.join('、')}>
              {precheck.split.trainGroups.length
                ? precheck.split.trainGroups.join('、')
                : '暂无训练分组'}
            </small>
          </div>
          <div>
            <span className="vt-split-label">验证集</span>
            <strong>
              {precheck.split.valGroups.length} 组 · {precheck.split.valSamples} 图 ·{' '}
              {precheck.split.valTargets} 个目标样本
            </strong>
            <small title={precheck.split.valGroups.join('、')}>
              {precheck.split.valGroups.length
                ? precheck.split.valGroups.join('、')
                : '尚无验证分组'}
            </small>
          </div>
        </div>
        <p className="vt-hint">
          验证集取分组名排序后的最后约 20% 分组（至少 1 组）；至少需要 2 个已审分组。
        </p>

        {precheck.blocking.length > 0 && (
          <ul className="vt-messages is-error" role="alert">
            {precheck.blocking.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
        {precheck.warnings.length > 0 && (
          <ul className="vt-messages is-warning">
            {precheck.warnings.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="vt-section vt-params-section" aria-labelledby="vt-params-title">
        <div className="vt-heading-row">
          <div>
            <h2 id="vt-params-title">训练参数</h2>
            <p>按当前样本规模与本机环境推荐，启动前仍可调整。</p>
          </div>
          <button type="button" className="vt-button vt-button-quiet" onClick={onApplyRecommended}>
            <Gauge size={14} aria-hidden="true" />
            应用推荐
          </button>
        </div>

        <div className="vt-top-summary" aria-label="数据预检摘要">
          <span>
            已审 <strong>{precheck.summary.reviewed}</strong>
          </span>
          <span>
            正样本 <strong>{precheck.summary.positives}</strong>
          </span>
          <span>
            空框负样本 <strong>{precheck.summary.negatives}</strong>
          </span>
          <span>
            待审 <strong>{precheck.summary.unreviewed}</strong>
          </span>
          <span>
            分组 <strong>{precheck.split.trainGroups.length}</strong> 训练 /{' '}
            <strong>{precheck.split.valGroups.length}</strong> 验证
          </span>
        </div>

        <fieldset className="vt-fieldset vt-backend-fieldset">
          <legend>训练后端</legend>
          <div className="vt-backend-switch" role="radiogroup" aria-label="训练后端">
            {backendChoices.map((choice) => (
              <label
                key={choice.value}
                className={`vt-backend-choice ${
                  options.backend === choice.value ? 'is-selected' : ''
                } ${!choice.available ? 'is-unavailable' : ''}`}
                title={choice.detail}
              >
                <input
                  type="radio"
                  name="vt-backend"
                  value={choice.value}
                  checked={options.backend === choice.value}
                  disabled={starting || Boolean(activeJob) || !choice.available}
                  onChange={() => onOption('backend', choice.value)}
                />
                <span>
                  <strong>{choice.label}</strong>
                  {!choice.available && <small>未配置</small>}
                </span>
              </label>
            ))}
          </div>
          <small className={backendGuidance ? 'vt-backend-guidance is-warning' : 'vt-backend-guidance'}>
            {backendGuidance || activeBackendChoice?.detail || '当前配置档未提供可用训练后端。'}
          </small>
        </fieldset>

        <div className="vt-start-row is-top">
          <button
            type="button"
            className="vt-button is-primary is-large"
            onClick={onStart}
            disabled={startDisabled}
            title={
              activeJob
                ? '已有任务进行中'
                : optionErrors[0] || backendGuidance || undefined
            }
          >
            {starting ? (
              <LoaderCircle size={15} className="vt-spin" aria-hidden="true" />
            ) : (
              <Play size={15} aria-hidden="true" />
            )}
            {activeJob ? '任务进行中' : starting ? '正在提交…' : '开始训练'}
          </button>
          <small>
            当前项目第 {projectRevision} 版；本次训练固定使用当前已审样本，后续标注不影响结果。
          </small>
        </div>

        {optionErrors.length > 0 && (
          <ul className="vt-messages is-error" aria-label="启动前校验">
            {optionErrors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
        {actionError && (
          <p className="vt-inline-alert is-error" role="alert">
            {actionError}
          </p>
        )}
        {actionMessage && (
          <p className="vt-inline-alert is-ok" role="status">
            {actionMessage}
          </p>
        )}

        <div className="vt-number-grid">
          <label className="vt-field">
            <span>轮数 epochs</span>
            <input
              type="number"
              min={TRAIN_LIMITS.epochs.min}
              max={TRAIN_LIMITS.epochs.max}
              step={TRAIN_LIMITS.epochs.step}
              value={Number.isNaN(options.epochs) ? '' : options.epochs}
              onChange={(event) => onOption('epochs', finiteNumber(event.target.value))}
              aria-describedby="vt-epochs-hint"
            />
            <small id="vt-epochs-hint">1–500</small>
          </label>
          <label className="vt-field">
            <span>输入尺寸 imgsz</span>
            <input
              type="number"
              min={TRAIN_LIMITS.imgsz.min}
              max={TRAIN_LIMITS.imgsz.max}
              step={TRAIN_LIMITS.imgsz.step}
              value={Number.isNaN(options.imgsz) ? '' : options.imgsz}
              onChange={(event) => onOption('imgsz', finiteNumber(event.target.value))}
              aria-describedby="vt-imgsz-hint"
            />
            <small id="vt-imgsz-hint">128–1280，步长 32</small>
          </label>
          <label className="vt-field">
            <span>批大小 batch</span>
            <input
              type="number"
              min={TRAIN_LIMITS.batch.min}
              max={TRAIN_LIMITS.batch.max}
              step={TRAIN_LIMITS.batch.step}
              value={Number.isNaN(options.batch) ? '' : options.batch}
              onChange={(event) => onOption('batch', finiteNumber(event.target.value))}
              aria-describedby="vt-batch-hint"
            />
            <small id="vt-batch-hint">1–32</small>
          </label>
        </div>

        <fieldset className="vt-fieldset">
          <legend>训练设备</legend>
          {activeBackend === 'burn' ? (
            <div className="vt-choice-grid">
              <label className="vt-choice is-selected">
                <input
                  type="radio"
                  name="vt-device"
                  value="auto"
                  checked
                  onChange={() => onOption('device', 'auto')}
                />
                <span>
                  <strong>自动（WGPU）</strong>
                  <small>Burn 训练仅支持 auto 设备，由 WGPU 选择可用图形设备。</small>
                </span>
              </label>
            </div>
          ) : (
            <div className="vt-choice-grid is-three">
              {(
                [
                  ['auto', '自动', '自动选择合适的本机设备'],
                  ['cpu', 'CPU', '使用本机处理器'],
                  [
                    '0',
                    'GPU 0',
                    runtime ? (runtime.cuda ? 'CUDA 可用' : 'CUDA 不可用') : '需先检查本机环境',
                  ],
                ] as Array<[TrainDevice, string, string]>
              ).map(([value, label, detail]) => (
                <label key={value} className={`vt-choice ${options.device === value ? 'is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="vt-device"
                    value={value}
                    checked={options.device === value}
                    disabled={starting || Boolean(activeJob)}
                    onChange={() => onOption('device', value)}
                  />
                  <span>
                    <strong>{label}</strong>
                    <small>{detail}</small>
                  </span>
                </label>
              ))}
            </div>
          )}
        </fieldset>

        <fieldset className="vt-fieldset">
          <legend>起始权重</legend>
          <div className="vt-choice-list">
            {(
              [
                ['scratch', '从头训练', '从头学习，不下载、不复用外部权重'],
                [
                  'pretrained',
                  '本地预训练',
                  activeBackend === 'burn'
                    ? backends.burnPretrained
                      ? '复用本机已配置的 Burn 预训练权重'
                      : '未配置 Burn 预训练权重'
                    : runtime
                      ? runtime.pretrained
                        ? '复用本机已提供的预训练权重'
                        : '本机未发现可用预训练权重'
                      : '选用前请先检查本机环境',
                ],
                [
                  'previous',
                  '上一版继续',
                  latestModel
                    ? `同后端继续 · ${shortJobId(latestModel.id)}`
                    : activeBackend === 'burn'
                      ? '暂无原生 .bpk 成功版本'
                      : '暂无原生 .pt 成功版本',
                ],
              ] as Array<[TrainBase, string, string]>
            ).map(([value, label, detail]) => (
              <label key={value} className={`vt-choice ${options.base === value ? 'is-selected' : ''}`}>
                <input
                  type="radio"
                  name="vt-base"
                  value={value}
                  checked={options.base === value}
                  onChange={() => onOption('base', value)}
                />
                <span>
                  <strong>{label}</strong>
                  <small>{detail}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <section className="vt-environment" aria-labelledby="vt-environment-title">
          <div className="vt-heading-row">
            <div>
              <h3 id="vt-environment-title">本机环境</h3>
              <p>只在你点击后检查；不会自动安装或下载依赖。</p>
            </div>
            <button
              type="button"
              className="vt-button"
              onClick={onCheckRuntime}
              disabled={runtimeLoading || !canCheckRuntime}
            >
              {runtimeLoading ? (
                <LoaderCircle size={14} className="vt-spin" aria-hidden="true" />
              ) : (
                <Search size={14} aria-hidden="true" />
              )}
              检查环境
            </button>
          </div>
          <dl className="vt-backend-status" aria-label="本机后端配置">
            <div className={backends.python ? 'is-ok' : 'is-off'}>
              <dt>Python</dt>
              <dd>{backends.python ? '已配置' : '未配置'}</dd>
            </div>
            <div className={backends.onnx ? 'is-ok' : 'is-off'}>
              <dt>ONNX</dt>
              <dd>{backends.onnx ? '已配置' : '未配置'}</dd>
            </div>
            <div className={backends.ocr ? 'is-ok' : 'is-off'}>
              <dt>Rust OCR</dt>
              <dd>{backends.ocr ? '已配置' : '未配置'}</dd>
            </div>
            <div className={backends.burn ? 'is-ok' : 'is-off'}>
              <dt>Burn</dt>
              <dd>{backends.burn ? '已配置' : '未配置'}</dd>
            </div>
            <div className={backends.burnPretrained ? 'is-ok' : 'is-off'}>
              <dt>Burn 预训练</dt>
              <dd>{backends.burnPretrained ? '可用' : '未配置'}</dd>
            </div>
            <div>
              <dt>配置档</dt>
              <dd>{visionProfileLabel(profile)}</dd>
            </div>
          </dl>
          {!hasTrainingBackend && (
            <p className="vt-inline-alert" role="status">
              未配置训练后端（Python / Burn）。仍可查看训练历史与批量预标注；请设置{' '}
              <code>MERIDIAN_VISION_PYTHON</code> 或启用 Burn 组件后再训练。
            </p>
          )}
          {runtimeError && (
            <p className="vt-inline-alert is-error" role="alert">
              {runtimeError}
            </p>
          )}
          {runtime && (
            <div className={`vt-runtime ${runtime.ready ? 'is-ready' : 'is-not-ready'}`}>
              <div className="vt-runtime-status">
                {runtime.ready ? (
                  <CheckCircle2 size={15} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={15} aria-hidden="true" />
                )}
                <strong>
                  {runtime.ready
                    ? 'Python 环境就绪'
                    : activeBackend === 'python'
                      ? 'Python 环境未就绪'
                      : 'Python 未就绪（当前使用 Burn）'}
                </strong>
                <span>
                  {runtime.message ||
                    (runtime.ready
                      ? '可开始 Python 训练'
                      : activeBackend === 'burn'
                        ? 'Burn 提交不依赖 Python 探测结果，但仍需本机 Burn 配置。'
                        : '请检查依赖')}
                </span>
              </div>
              <dl className="vt-runtime-grid">
                <div>
                  <dt>Python</dt>
                  <dd title={runtime.python}>{runtime.python || '—'}</dd>
                </div>
                <div>
                  <dt>Ultralytics</dt>
                  <dd>{runtime.ultralytics || '—'}</dd>
                </div>
                <div>
                  <dt>Torch</dt>
                  <dd>{runtime.torch || '—'}</dd>
                </div>
                <div>
                  <dt>设备</dt>
                  <dd>{runtime.device || (runtime.cuda ? 'CUDA' : 'CPU')}</dd>
                </div>
                <div>
                  <dt>CUDA</dt>
                  <dd>{runtime.cuda ? '可用' : '不可用'}</dd>
                </div>
                <div>
                  <dt>Python OCR</dt>
                  <dd>{runtime.ocr ? '可用' : '不可用'}</dd>
                </div>
                <div>
                  <dt>Python 预训练</dt>
                  <dd>{runtime.pretrained ? '本地可用' : '不可用'}</dd>
                </div>
              </dl>
            </div>
          )}
          {!runtime && !runtimeError && canCheckRuntime && (
            <p className="vt-hint">
              {activeBackend === 'burn'
                ? '尚未检查。Burn 仅使用自动 WGPU；提交前请确认已配置 Burn 及所需预训练权重。'
                : '尚未检查。CPU 或自动设备配合从头训练可直接开始；缺少本地权重时仍可从头训练；选用 GPU 或本地预训练前请先检查。'}
            </p>
          )}
        </section>
      </section>
    </>
  );
}
