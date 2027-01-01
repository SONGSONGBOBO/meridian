import { Download, Layers, LoaderCircle, RefreshCw, Square } from 'lucide-react';
import { jobBackend, jobBackendLabel, jobSupportsRuntimeExport } from '../backends';
import type { Job } from '../types';
import {
  jobProgressPercent,
  jobTimeText,
  metricText,
  shortJobId,
} from './model';

const STATUS_LABEL: Record<Job['status'], string> = {
  queued: '排队中',
  running: '训练中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const METRICS: Array<{ key: string; label: string }> = [
  { key: 'map50', label: 'mAP50' },
  { key: 'map5095', label: 'mAP50-95' },
  { key: 'precision', label: 'Precision' },
  { key: 'recall', label: 'Recall' },
];

interface JobHistoryProps {
  jobs: Job[];
  selectedJob: Job | null;
  selectedJobId: string | null;
  loading: boolean;
  error: string;
  cancellingId: string | null;
  downloadingKey: string | null;
  onSelectJob: (id: string) => void;
  onRefresh: () => void;
  onCancel: (job: Job) => void;
  onDownload: (job: Job, format?: 'model' | 'onnx' | 'runtime') => void;
}

export function JobHistory({
  jobs,
  selectedJob,
  selectedJobId,
  loading,
  error,
  cancellingId,
  downloadingKey,
  onSelectJob,
  onRefresh,
  onCancel,
  onDownload,
}: JobHistoryProps) {
  const progressPercent = selectedJob ? jobProgressPercent(selectedJob) : 0;
  const activeSelection =
    selectedJob && selectedJobId === selectedJob.id ? selectedJob.id : selectedJob?.id;
  const activeJob = jobs.find(
    (job) => job.status === 'queued' || job.status === 'running',
  );
  const selectedBackend = selectedJob ? jobBackend(selectedJob) : 'python';
  const selectedExtension = selectedBackend === 'burn' ? 'bpk' : 'pt';
  const selectedDownloadingModel =
    selectedJob && downloadingKey === `${selectedJob.id}:model`;
  const selectedDownloadingOnnx =
    selectedJob && downloadingKey === `${selectedJob.id}:onnx`;
  const selectedDownloadingRuntime =
    selectedJob && downloadingKey === `${selectedJob.id}:runtime`;
  const canExportRuntime = selectedJob ? jobSupportsRuntimeExport(selectedJob) : false;

  return (
    <section className="vt-section" aria-labelledby="vt-jobs-title">
      <div className="vt-heading-row">
        <div>
          <h2 id="vt-jobs-title">任务与评价</h2>
          <p>历史最新在前；训练中的任务会自动刷新进度。</p>
        </div>
        <div className="vt-heading-actions">
          {activeJob && selectedJob?.id !== activeJob.id && (
            <button
              type="button"
              className="vt-button is-danger"
              onClick={() => onCancel(activeJob)}
              disabled={cancellingId === activeJob.id}
            >
              <Square size={13} aria-hidden="true" />
              取消进行中
            </button>
          )}
          <button
            type="button"
            className="vt-button vt-button-quiet"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'vt-spin' : undefined} aria-hidden="true" />
            刷新
          </button>
        </div>
      </div>

      {error && (
        <p className="vt-inline-alert is-error" role="alert">
          {error}
        </p>
      )}

      {selectedJob ? (
        <article className={`vt-job-detail is-${selectedJob.status}`} aria-live="polite">
          <div className="vt-job-head">
            <div>
              <span className={`vt-status is-${selectedJob.status}`}>
                {STATUS_LABEL[selectedJob.status]}
              </span>
              <strong title={selectedJob.id}>版本 {shortJobId(selectedJob.id)}</strong>
              <span className="vt-pill">后端 {jobBackendLabel(selectedJob.backend)}</span>
              <small>{jobTimeText(selectedJob.createdAt)}</small>
            </div>
            <div className="vt-job-actions">
              {(selectedJob.status === 'queued' || selectedJob.status === 'running') && (
                <button
                  type="button"
                  className="vt-button is-danger"
                  onClick={() => onCancel(selectedJob)}
                  disabled={cancellingId === selectedJob.id}
                >
                  {cancellingId === selectedJob.id ? (
                    <LoaderCircle size={14} className="vt-spin" aria-hidden="true" />
                  ) : (
                    <Square size={13} aria-hidden="true" />
                  )}
                  取消任务
                </button>
              )}
              {selectedJob.status === 'succeeded' && selectedJob.hasModel && (
                <button
                  type="button"
                  className={`vt-button ${selectedJob.hasOnnx ? '' : 'is-primary'}`}
                  onClick={() => onDownload(selectedJob, 'model')}
                  disabled={Boolean(selectedDownloadingModel)}
                >
                  {selectedDownloadingModel ? (
                    <LoaderCircle size={14} className="vt-spin" aria-hidden="true" />
                  ) : (
                    <Download size={14} aria-hidden="true" />
                  )}
                  下载 best.{selectedExtension}
                </button>
              )}
              {selectedJob.status === 'succeeded' && selectedJob.hasOnnx && (
                <button
                  type="button"
                  className={`vt-button ${selectedJob.hasModel ? '' : 'is-primary'}`}
                  onClick={() => onDownload(selectedJob, 'onnx')}
                  disabled={Boolean(selectedDownloadingOnnx)}
                >
                  {selectedDownloadingOnnx ? (
                    <LoaderCircle size={14} className="vt-spin" aria-hidden="true" />
                  ) : (
                    <Download size={14} aria-hidden="true" />
                  )}
                  下载 ONNX
                </button>
              )}
              {canExportRuntime && (
                <button
                  type="button"
                  className="vt-button"
                  onClick={() => onDownload(selectedJob, 'runtime')}
                  disabled={Boolean(selectedDownloadingRuntime)}
                >
                  {selectedDownloadingRuntime ? (
                    <LoaderCircle size={14} className="vt-spin" aria-hidden="true" />
                  ) : (
                    <Download size={14} aria-hidden="true" />
                  )}
                  导出部署包
                </button>
              )}
            </div>
          </div>

          <div className="vt-progress-block">
            <div className="vt-progress-meta">
              <span>
                训练阶段 · 轮次 {selectedJob.epoch} / {selectedJob.epochs}
              </span>
              <strong>{progressPercent}%</strong>
            </div>
            <div
              className="vt-progress"
              role="progressbar"
              aria-label="训练进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
            >
              <span style={{ width: `${progressPercent}%` }} />
            </div>
          </div>

          <div className="vt-job-meta">
            <span>后端 {jobBackendLabel(selectedJob.backend)}</span>
            <span>已审快照 v{selectedJob.revision}</span>
            <span>训练样本 {selectedJob.trainCount}</span>
            <span>验证样本 {selectedJob.valCount}</span>
            <span>
              {selectedJob.hasModel
                ? `含原生 best.${selectedExtension}`
                : selectedJob.hasOnnx
                  ? '仅 ONNX 模型'
                  : '无模型文件'}
            </span>
            {selectedJob.hasModel && selectedJob.hasOnnx && <span>ONNX 已导出</span>}
          </div>
          {canExportRuntime && (
            <p className="vt-hint vt-runtime-export-hint">
              部署包仅包含模型与类别；解压到独立视觉数据目录后运行视觉运行时。
            </p>
          )}

          {selectedJob.message && (
            <p className={`vt-job-message ${selectedJob.status === 'failed' ? 'is-error' : ''}`}>
              {selectedJob.message}
            </p>
          )}

          <div className="vt-metrics" aria-label="评价指标">
            {METRICS.map((metric) => (
              <div key={metric.key}>
                <span>{metric.label}</span>
                <strong>{metricText(selectedJob.metrics, metric.key)}</strong>
              </div>
            ))}
          </div>
          {Object.keys(selectedJob.metrics || {}).length === 0 && (
            <p className="vt-hint">尚无指标；训练进度回传后会显示 mAP、精确率与召回率。</p>
          )}
        </article>
      ) : (
        <div className="vt-empty">
          <Layers size={22} aria-hidden="true" />
          <div>
            <strong>还没有训练任务</strong>
            <p>完成数据预检并在左侧选择参数后，可显式启动第一次训练。</p>
          </div>
        </div>
      )}

      {jobs.length > 0 && (
        <div className="vt-history-block">
          <h3>版本历史</h3>
          <ol className="vt-history">
            {jobs.map((job) => (
              <li key={job.id}>
                <button
                  type="button"
                  className={`vt-history-row ${activeSelection === job.id ? 'is-active' : ''}`}
                  aria-pressed={activeSelection === job.id}
                  onClick={() => onSelectJob(job.id)}
                >
                  <span className={`vt-status is-${job.status}`}>{STATUS_LABEL[job.status]}</span>
                  <strong title={job.id}>{shortJobId(job.id)}</strong>
                  <span className="vt-history-epoch">
                    {jobBackendLabel(job.backend)} · {job.epoch}/{job.epochs} 轮
                  </span>
                  <span title={`mAP50 ${metricText(job.metrics, 'map50')}`}>
                    mAP50 {metricText(job.metrics, 'map50')}
                  </span>
                  <time dateTime={new Date(job.createdAt).toISOString()}>
                    {jobTimeText(job.createdAt)}
                  </time>
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
