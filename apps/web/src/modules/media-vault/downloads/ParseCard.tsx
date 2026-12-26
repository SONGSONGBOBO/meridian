import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  Calendar,
  Clock,
  Eye,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  User,
  X,
} from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { formatViews } from '../../../lib/files';
import type { ParseItem } from '../../../lib/types';
import {
  cn,
  formatCompactNumber,
  formatDuration,
  formatRelative,
  formatUploadDate,
  secondsSince,
  truncate,
} from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import { MediaThumb } from '../../../components/MediaThumb';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Spinner } from '../../../components/ui/spinner';
import { StatusPill } from '../../../components/ui/status-pill';

const DEFAULT_FORMAT = 'best-mp4';

interface ParseCardProps {
  item: ParseItem;
  now: number;
  formatKey: string;
  onFormatChange: (key: string) => void;
  /** Normalized, debounced download directory. */
  downloadDir: string;
  dirError: string | null;
  onDownload: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onRemove: () => void;
  busyStarting: boolean;
  pendingAction: 'cancel' | 'retry' | 'remove' | null;
}

export function ParseCard({
  item,
  now,
  formatKey,
  onFormatChange,
  downloadDir,
  dirError,
  onDownload,
  onCancel,
  onRetry,
  onRemove,
  busyStarting,
  pendingAction,
}: ParseCardProps) {
  const ready = item.status === 'ready' && Boolean(item.info);
  const selectedFormatKey = item.info?.formats.some((format) => format.key === formatKey)
    ? formatKey
    : item.info?.formats[0]?.key ?? DEFAULT_FORMAT;
  const selectedFormat = item.info?.formats.find((format) => format.key === selectedFormatKey);

  // Event-driven duplicate checks: initial fetch plus format/dir changes via the
  // query key; SSE parse/files/history events and the queue watcher invalidate
  // ['downloads', 'check'] globally. No per-card polling interval.
  const duplicateQ = useQuery({
    queryKey: ['downloads', 'check', item.id, selectedFormatKey, downloadDir],
    queryFn: () =>
      api.downloads.check({
        parseId: item.id,
        formatKey: selectedFormatKey,
        downloadDir,
      }),
    enabled: ready && !dirError,
    staleTime: 30_000,
    retry: false,
  });

  if (item.status === 'parsing' || item.status === 'queued') {
    const parsing = item.status === 'parsing';
    const seconds = secondsSince(parsing ? item.startedAt ?? item.updatedAt : item.createdAt, now);
    return (
      <article className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5 sm:flex-row sm:items-start">
        <div className="flex size-12 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
          {parsing ? (
            <Spinner size={20} />
          ) : (
            <span className="text-center leading-none">
              <span className="block text-sm font-semibold tabular-nums text-foreground">
                #{item.position ?? '·'}
              </span>
              <span className="mt-0.5 block text-[10px] text-muted-foreground">排队</span>
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={parsing ? 'info' : 'neutral'} dot={parsing}>
              {parsing ? '正在解析' : '等待解析'}
            </StatusPill>
            <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
              <Clock size={12} aria-hidden="true" />
              {parsing
                ? `已用时 ${formatDuration(seconds, '0:00')}`
                : `已等待 ${formatDuration(seconds, '0:00')}`}
            </span>
          </div>
          <div className="text-sm font-medium text-foreground">
            {parsing
              ? '正在读取媒体信息…'
              : item.position === 1
                ? '下一条就轮到你'
                : `队列第 ${item.position ?? '—'} 位`}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground" title={item.url}>
            {truncate(item.url, 110)}
          </div>
          <div className="text-[11px] leading-relaxed text-muted-foreground">
            {parsing
              ? '封面、时长与可选格式会在解析完成后出现。'
              : '解析完成后会保留在列表里，可以稍后再挑选格式。'}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {parsing ? (
            <Button variant="secondary" size="sm" onClick={onCancel} loading={pendingAction === 'cancel'}>
              {pendingAction !== 'cancel' ? <X size={14} aria-hidden="true" /> : null}
              取消解析
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              onClick={onRemove}
              loading={pendingAction === 'remove'}
              aria-label="从队列移除"
            >
              {pendingAction !== 'remove' ? <Trash2 size={14} aria-hidden="true" /> : null}
              移除
            </Button>
          )}
        </div>
      </article>
    );
  }

  if (item.status === 'error' || item.status === 'canceled') {
    const failed = item.status === 'error';
    return (
      <article
        className={cn(
          'flex flex-col gap-3 rounded-lg border bg-card p-3.5 sm:flex-row sm:items-start',
          failed ? 'border-danger/30' : 'border-border',
        )}
      >
        <div
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-md border',
            failed
              ? 'border-danger/25 bg-danger-soft text-danger'
              : 'border-border bg-muted text-muted-foreground',
          )}
        >
          {failed ? (
            <TriangleAlert size={18} aria-hidden="true" />
          ) : (
            <X size={18} aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={failed ? 'danger' : 'neutral'}>
              {failed ? '解析失败' : '已取消解析'}
            </StatusPill>
            <span className="text-[11px] text-muted-foreground">
              {formatRelative(item.finishedAt ?? item.updatedAt)}
            </span>
          </div>
          <div className="text-sm font-medium text-foreground">
            {failed ? '这条链接暂时没能解析出来' : '解析已取消'}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground" title={item.url}>
            {truncate(item.url, 120)}
          </div>
          {failed && item.error ? (
            <div className="break-words rounded-md border border-danger/20 bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
              {item.error}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button variant="soft" size="sm" onClick={onRetry} loading={pendingAction === 'retry'}>
            {pendingAction !== 'retry' ? <RotateCcw size={14} aria-hidden="true" /> : null}
            重试解析
          </Button>
          <Button variant="ghost" size="sm" onClick={onRemove} loading={pendingAction === 'remove'}>
            {pendingAction !== 'remove' ? <Trash2 size={14} aria-hidden="true" /> : null}
            移除
          </Button>
        </div>
      </article>
    );
  }

  const info = item.info;
  if (!info) return null;

  const formatOptions: SelectOption[] = info.formats.map((format) => ({
    value: format.key,
    label: format.label,
    hint: format.detail,
  }));

  let duplicateNode: ReactNode;
  if (dirError) {
    duplicateNode = (
      <span className="inline-flex items-center gap-1 text-[11px] text-warning">
        <ShieldAlert size={13} aria-hidden="true" />
        保存目录有误，修正后才能查重
      </span>
    );
  } else if (duplicateQ.isPending) {
    duplicateNode = (
      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
        <Spinner size={12} />
        正在检查重复…
      </span>
    );
  } else if (duplicateQ.isError) {
    duplicateNode = (
      <span
        className="inline-flex items-center gap-1 text-[11px] text-warning"
        title={errorMessage(duplicateQ.error)}
      >
        <ShieldAlert size={13} aria-hidden="true" />
        查重暂不可用，提交时仍会检查
      </span>
    );
  } else if ((duplicateQ.data?.items.length ?? 0) > 0) {
    duplicateNode = (
      <span
        className="inline-flex items-center gap-1 text-[11px] text-warning"
        title={duplicateQ.data?.items.map((entry) => entry.reason).join('\n')}
      >
        <ShieldAlert size={13} aria-hidden="true" />
        发现 {duplicateQ.data?.items.length} 个疑似重复项
      </span>
    );
  } else {
    duplicateNode = (
      <span className="inline-flex items-center gap-1 text-[11px] text-success">
        <ShieldCheck size={13} aria-hidden="true" />
        未发现重复
      </span>
    );
  }

  const durationLabel = info.isLive
    ? '直播'
    : info.durationSecs
      ? formatDuration(info.durationSecs)
      : null;
  const extension = selectedFormat?.ext ? `.${selectedFormat.ext}` : '.*';

  return (
    <article className="flex flex-col overflow-hidden rounded-lg border border-border bg-card sm:flex-row">
      <MediaThumb
        src={item.videoId ? api.videos.thumbUrl(item.videoId) : info.thumbnailUrl}
        title={info.title}
        uploader={info.uploader}
        extractor={info.extractor}
        className="w-full shrink-0 rounded-none border-0 border-b border-border sm:aspect-auto sm:h-auto sm:min-h-[128px] sm:w-44 sm:self-stretch sm:border-b-0 sm:border-r"
      >
        <div className="absolute left-2 top-2 flex max-w-[calc(100%-1rem)] flex-wrap gap-1">
          <StatusPill tone="neutral" className="border-border bg-card/90">
            {info.extractor}
          </StatusPill>
          {info.engine && info.engine !== 'yt-dlp' ? (
            <StatusPill tone="info" className="border-border bg-card/90">
              {info.engine === 'lux'
                ? 'Lux 引擎'
                : info.engine === 'you-get'
                  ? 'You-Get 引擎'
                  : info.engine}
            </StatusPill>
          ) : null}
        </div>
        {durationLabel ? (
          <span className="absolute bottom-2 right-2 rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-foreground">
            {durationLabel}
          </span>
        ) : null}
      </MediaThumb>

      <div className="min-w-0 flex-1 space-y-2 p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <h3
              className="line-clamp-2 text-sm font-medium leading-snug text-foreground"
              title={info.title}
            >
              {info.title}
            </h3>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              {info.uploader ? (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <User size={12} aria-hidden="true" />
                  <span className="truncate">{info.uploader}</span>
                </span>
              ) : null}
              {info.viewCount !== null ? (
                <span
                  className="inline-flex items-center gap-1"
                  title={formatViews(info.viewCount)}
                >
                  <Eye size={12} aria-hidden="true" />
                  <span className="tabular-nums">{formatCompactNumber(info.viewCount)}</span>{' '}
                  次观看
                </span>
              ) : null}
              {info.uploadDate ? (
                <span className="inline-flex items-center gap-1">
                  <Calendar size={12} aria-hidden="true" />
                  {formatUploadDate(info.uploadDate)}
                </span>
              ) : null}
            </div>
          </div>
          <IconButton
            label="移除这条解析结果"
            title="移除解析结果（不会删除资料库档案）"
            size="sm"
            onClick={onRemove}
            disabled={pendingAction === 'remove'}
          >
            {pendingAction === 'remove' ? <Spinner size={13} /> : <X size={15} aria-hidden="true" />}
          </IconButton>
        </div>

        {info.description ? (
          <p
            className="line-clamp-2 text-xs leading-relaxed text-muted-foreground"
            title={info.description}
          >
            {truncate(info.description, 160)}
          </p>
        ) : null}

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Select
            value={selectedFormatKey}
            onValueChange={onFormatChange}
            options={formatOptions}
            ariaLabel="选择下载格式"
            className="w-full sm:min-w-0 sm:flex-1"
          />
          <Button
            variant="primary"
            onClick={onDownload}
            loading={busyStarting}
            disabled={Boolean(dirError)}
            title={dirError ?? '把这条结果加入下载队列'}
            className="w-full sm:w-auto"
          >
            {!busyStarting ? <ArrowDownToLine size={15} aria-hidden="true" /> : null}
            下载此视频
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          {duplicateNode}
          <span
            className="min-w-0 truncate text-[11px] text-muted-foreground"
            title={`${info.suggestedStem}${extension}`}
          >
            保存为{' '}
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
              {truncate(`${info.suggestedStem}${extension}`, 72)}
            </code>
          </span>
        </div>
      </div>
    </article>
  );
}
