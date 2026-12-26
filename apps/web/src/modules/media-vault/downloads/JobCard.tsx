import { Ban, LoaderCircle, ShieldCheck, Pause, Play, RotateCcw, Trash2 } from 'lucide-react';
import { canPause, canResume } from './downloadPolicy';
import type { DownloadTask, DownloadAction } from '../../../lib/types';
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
  now: number;
  onControl: (action: DownloadAction) => void;
  onCancel: () => void;
}

export function JobCard({ job, position, canceling, now, onControl, onCancel }: JobCardProps) {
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
  const stopped = canResume(job) || job.status === 'restart_required';
  const waiting = job.status === 'retry_wait';
  const fallback = job.engine && job.engine !== 'yt-dlp';
  const saved = job.downloadedBytes > 0 ? `已保留 ${formatBytes(job.downloadedBytes)} · ` : '';
  if (job.status === 'pausing') {
    label = '正在暂停';
    detail = '正在停止下载并保存进度…';
  } else if (job.status === 'paused') {
    label = '已暂停';
    pillTone = 'neutral';
    detail = saved + (fallback ? '备用引擎继续时会从头下载' : '重启后仍保持暂停');
  } else if (job.status === 'interrupted' || job.status === 'restart_required') {
    label = job.status === 'restart_required' ? '需重新下载' : '等待继续';
    pillTone = job.status === 'restart_required' ? 'danger' : 'neutral';
    detail = saved + (job.error || '点击继续，重新检查下载来源');
  } else if (waiting) {
    label = '等待重试';
    detail = saved + `${Math.max(0, Math.ceil(((job.retryAt ?? now) - now) / 1000))} 秒后第 ${job.retryCount} 次重试 · ${job.error ?? ''}`;
  } else if (job.status === 'resuming') {
    label = '正在恢复';
    detail = saved + '正在检查来源和断点…';
  } else if (isCanceled) {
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

  const meta = job.status !== 'downloading'
    ? detail
    : `${formatBytes(job.downloadedBytes)}${knownTotal ? ` / ${formatBytes(knownTotal)}` : ' 已下载'} · 速度 ${formatSpeed(job.speedBps)} · 剩余 ${formatEta(job.etaSecs)}`;
  const indeterminate =
    !stopped && !isQueued && !isTerminal && (percent === null || isProcessing || isVerifying);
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
        <div className="flex flex-wrap items-start justify-between gap-1">
          <div className="min-w-[5rem] flex-1 truncate text-sm font-medium text-foreground" title={job.title}>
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
            {canPause(job) && <IconButton label={`暂停下载 ${job.title}`} size="sm" disabled={canceling} onClick={() => onControl('pause')}><Pause size={14} /></IconButton>}
            {!isTerminal && job.status !== 'pausing' ? (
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

        {job.replacePath && <div className="break-all text-[11px] text-warning">
          下载成功后替换 · {job.replacePath}
        </div>}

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
            <span className="min-w-0 break-all">{truncate(meta, 180)}</span>
          )}
          {job.durationSecs ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatDuration(job.durationSecs)}</span>
            </>
          ) : null}
        </div>
        {stopped && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs">
          {canResume(job) && <button type="button" disabled={canceling} onClick={() => onControl('resume')} className="inline-flex items-center gap-1 font-medium text-primary hover:underline"><Play size={12} />{waiting ? '立即重试' : '继续下载'}</button>}
          <button type="button" disabled={canceling} onClick={() => onControl('restart')} className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"><RotateCcw size={12} />从头下载</button>
          <button type="button" disabled={canceling} onClick={() => onControl('remove')} className="inline-flex items-center gap-1 text-muted-foreground hover:text-destructive"><Trash2 size={12} />删除任务</button>
        </div>}
      </div>
    </article>
  );
}
