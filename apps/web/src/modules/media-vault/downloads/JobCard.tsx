import { Ban, LoaderCircle, ShieldCheck } from 'lucide-react';
import type { DownloadTask } from '../../../lib/types';
import { api } from '../../../lib/api';
import { formatBytes, formatDuration, formatEta, formatSpeed, truncate } from '../../../lib/utils';
import { IconButton } from '../../../components/ui/icon-button';
import { MediaThumb } from '../../../components/MediaThumb';
import { Progress } from '../../../components/ui/progress';
import { Spinner } from '../../../components/ui/spinner';
import { StatusPill } from '../../../components/ui/status-pill';

interface JobCardProps {
  job: DownloadTask;
  position: number | null;
  canceling: boolean;
  onCancel: () => void;
}

export function JobCard({ job, position, canceling, onCancel }: JobCardProps) {
  const knownTotal = job.totalBytes && job.totalBytes > 0 ? job.totalBytes : null;
  const percent =
    knownTotal !== null ? Math.min(100, Math.round((job.downloadedBytes / knownTotal) * 100)) : null;
  const isQueued = job.status === 'queued';
  const isVerifying = job.status === 'verifying';
  const isProcessing = job.status === 'processing';
  const isCanceled = job.status === 'canceled';
  const isFailed = job.status === 'error';
  const isDone = job.status === 'done';
  const isTerminal = isCanceled || isFailed || isDone;

  let label = '准备下载';
  let pillTone: 'neutral' | 'info' | 'violet' | 'success' | 'danger' = 'info';
  let detail = '';
  if (isCanceled) {
    label = '已取消';
    pillTone = 'neutral';
    detail = '任务已取消，正在归档…';
  } else if (isFailed) {
    label = '下载失败';
    pillTone = 'danger';
    detail = job.error || '下载失败';
  } else if (isDone) {
    label = '已完成';
    pillTone = 'success';
    detail = '下载和归档已完成';
  } else if (isQueued) {
    label = '排队中';
    pillTone = 'neutral';
    detail = `队列第 ${position ?? '—'} 位 · 已有 ${job.fragmentThreads} 个分片线程待命`;
  } else if (job.status === 'downloading') {
    label = percent !== null ? `下载中 ${percent}%` : '下载中';
    pillTone = 'info';
    detail = `速度 ${formatSpeed(job.speedBps)} · 剩余 ${formatEta(job.etaSecs)}`;
  } else if (isProcessing) {
    label = '合并处理中';
    pillTone = 'info';
    detail = '正在合并音视频流并封装文件…';
  } else if (isVerifying) {
    label = '校验完整性';
    pillTone = 'violet';
    detail = '正在无转码扫描媒体时长，确认文件没有截断…';
  }

  const meta = isTerminal || isQueued || isProcessing || isVerifying
    ? detail
    : `${formatBytes(job.downloadedBytes)}${knownTotal ? ` / ${formatBytes(knownTotal)}` : ' 已下载'} · 速度 ${formatSpeed(job.speedBps)} · 剩余 ${formatEta(job.etaSecs)}`;
  const indeterminate =
    !isQueued && !isTerminal && (percent === null || isProcessing || isVerifying);
  const saveLabel = job.downloadDir ? `/${job.downloadDir}` : '(共享根目录)';

  return (
    <article className="flex gap-3 rounded-lg border border-border bg-card p-3.5">
      <MediaThumb
        src={job.videoId ? api.videos.thumbUrl(job.videoId) : job.thumbnailUrl}
        title={job.title}
        uploader={job.uploader}
        extractor={job.extractor}
        className="w-[72px] shrink-0 self-start sm:w-24"
      />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={job.title}>
            {job.title}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <StatusPill tone={pillTone} dot={isQueued || job.status === 'downloading'}>
              {job.status === 'downloading' || isProcessing ? (
                <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
              ) : null}
              {isVerifying ? <ShieldCheck size={11} aria-hidden="true" /> : null}
              {label}
            </StatusPill>
            {!isTerminal ? (
              <IconButton
                label={`取消下载 ${job.title}`}
                size="sm"
                onClick={onCancel}
                disabled={canceling}
              >
                {canceling ? <Spinner size={12} /> : <Ban size={14} aria-hidden="true" />}
              </IconButton>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
          <span>{job.uploader || job.extractor}</span>
          <span aria-hidden="true">·</span>
          <span>{job.formatLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="truncate font-mono" title={`保存到 ${saveLabel}`}>
            保存到 {saveLabel}
          </span>
        </div>

        {!isQueued && !isTerminal ? (
          <div className="flex items-center gap-2">
            <Progress
              value={percent}
              indeterminate={indeterminate}
              aria-label={`${job.title} 下载进度`}
              className="flex-1"
            />
            {percent !== null && !indeterminate ? (
              <span className="w-9 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                {percent}%
              </span>
            ) : null}
          </div>
        ) : null}

        <div
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground"
          title={detail}
        >
          {job.status === 'downloading' && knownTotal ? (
            <>
              <span>
                {formatBytes(job.downloadedBytes)} / {formatBytes(knownTotal)}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatSpeed(job.speedBps)}</span>
              <span aria-hidden="true">·</span>
              <span>剩余 {formatEta(job.etaSecs)}</span>
            </>
          ) : (
            <span className="break-words">{truncate(meta, 180)}</span>
          )}
          {job.durationSecs ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatDuration(job.durationSecs)}</span>
            </>
          ) : null}
        </div>
      </div>
    </article>
  );
}
