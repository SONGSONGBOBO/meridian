import {
  ChevronLeft,
  ChevronRight,
  Download,
  FolderOpen,
  History,
  ListVideo,
  Play,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { ParseDiagnostics } from './ParseDiagnostics';
import type { DownloadTask, ParseHistoryItem } from '../../../lib/types';
import { api, errorMessage } from '../../../lib/api';
import { kindFromName } from '../../../lib/files';
import {
  formatBytes,
  formatDateTime,
  formatRelative,
  truncate,
} from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { IconButton } from '../../../components/ui/icon-button';
import { MediaThumb } from '../../../components/MediaThumb';
import { Skeleton } from '../../../components/ui/skeleton';
import { Spinner } from '../../../components/ui/spinner';
import { StatusPill, type PillTone } from '../../../components/ui/status-pill';

export interface HistorySectionState<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  onPrev: () => void;
  onNext: () => void;
  onRetry: () => void;
}

interface HistoryPanelProps {
  parse: HistorySectionState<ParseHistoryItem>;
  downloads: HistorySectionState<DownloadTask>;
  clearing: 'parse' | 'downloads' | null;
  pendingHistoryAction: string | null;
  pendingRetryId: string | null;
  onClearParse: () => void;
  onClearDownloads: () => void;
  onRemoveParse: (id: string) => void;
  onRemoveDownload: (id: string) => void;
  onRetryFailed: () => void;
  onRetryDownload: (task: DownloadTask) => void;
  onOpenFile: (task: DownloadTask) => void;
  onOpenDir: (task: DownloadTask) => void;
  onGoCurrent: () => void;
}

function parseStatusMeta(item: ParseHistoryItem): { label: string; tone: PillTone } {
  switch (item.downloadStatus) {
    case 'done':
      return { label: '下载完成', tone: 'success' };
    case 'error':
      return { label: '下载失败', tone: 'danger' };
    case 'canceled':
      return { label: '已取消', tone: 'neutral' };
    case 'queued':
      return { label: '下载排队中', tone: 'info' };
    case 'paused': return { label: '已暂停', tone: 'neutral' };
    case 'pausing': return { label: '正在暂停', tone: 'neutral' };
    case 'resuming': return { label: '检查断点', tone: 'info' };
    case 'retry_wait': return { label: '等待重试', tone: 'info' };
    case 'interrupted': return { label: '等待继续', tone: 'neutral' };
    case 'restart_required': return { label: '需从头下载', tone: 'danger' };
    case 'downloading':
      return { label: '下载中', tone: 'info' };
    case 'processing':
      return { label: '合并处理中', tone: 'info' };
    case 'verifying':
      return { label: '校验中', tone: 'violet' };
    default:
      return {
        label: item.downloadJobId ? '下载记录已清理' : '历史记录',
        tone: 'neutral',
      };
  }
}

function downloadStatusMeta(task: DownloadTask): { label: string; tone: PillTone } {
  if (task.status === 'done') return { label: '已完成', tone: 'success' };
  if (task.status === 'canceled') return { label: '已取消', tone: 'neutral' };
  return { label: '下载失败', tone: 'danger' };
}

function HistorySkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" aria-label="正在加载历史记录" className="divide-y divide-border">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="aspect-video w-20 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-3/5" />
            <Skeleton className="h-2.5 w-2/5" />
          </div>
          <Skeleton className="h-6 w-16 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function Pagination<T>({ state, label }: { state: HistorySectionState<T>; label: string }) {
  if (state.total <= 0 || state.items.length === 0) return null;
  const from = state.offset + 1;
  const to = Math.min(state.offset + state.limit, state.total);
  const page = Math.floor(state.offset / state.limit) + 1;
  const pages = Math.max(1, Math.ceil(state.total / state.limit));
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-[11px] text-muted-foreground">
      <span className="tabular-nums">
        第 {from}–{to} 条 · 共 {state.total} 条{label}
      </span>
      <div className="flex items-center gap-1.5">
        <Button
          variant="secondary"
          size="sm"
          onClick={state.onPrev}
          disabled={state.offset === 0 || state.isFetching}
          aria-label="上一页历史"
        >
          <ChevronLeft size={14} aria-hidden="true" />
          上一页
        </Button>
        <span className="px-1 tabular-nums">
          {page} / {pages}
        </span>
        <Button
          variant="secondary"
          size="sm"
          onClick={state.onNext}
          disabled={state.offset + state.limit >= state.total || state.isFetching}
          aria-label="下一页历史"
        >
          下一页
          <ChevronRight size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function HistoryParseRow({
  item,
  removing,
  onRemove,
}: {
  item: ParseHistoryItem;
  removing: boolean;
  onRemove: () => void;
}) {
  const info = item.info;
  const status = parseStatusMeta(item);
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <MediaThumb
        src={item.videoId ? api.videos.thumbUrl(item.videoId) : info?.thumbnailUrl}
        title={info?.title ?? item.url}
        uploader={info?.uploader}
        extractor={info?.extractor}
        className="w-20 shrink-0 self-start sm:w-24"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="truncate text-sm font-medium text-foreground" title={info?.title ?? item.url}>
          {info?.title || item.url}
        </div>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
          <span>{info?.uploader || info?.extractor || '未知来源'}</span>
          <span aria-hidden="true">·</span>
          <span>归档于 {formatRelative(item.archivedAt)}</span>
          {info?.durationSecs ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {Math.floor(info.durationSecs / 60)}:
                {String(Math.floor(info.durationSecs % 60)).padStart(2, '0')}
              </span>
            </>
          ) : null}
        </div>
        <ParseDiagnostics id={item.id} />
        {item.downloadStatus === 'error' && item.downloadError ? (
          <div className="break-words rounded-md border border-danger/20 bg-danger-soft px-2 py-1 text-[11px] text-danger">
            {truncate(item.downloadError, 170)}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <StatusPill tone={status.tone} dot>
          {status.label}
        </StatusPill>
        <IconButton
          label="移除这条历史解析"
          title="移除记录（不删除文件与档案）"
          size="sm"
          onClick={onRemove}
          disabled={removing}
        >
          {removing ? <Spinner size={13} /> : <X size={15} aria-hidden="true" />}
        </IconButton>
      </div>
    </div>
  );
}

function HistoryDownloadRow({
  task,
  removing,
  retrying,
  onRemove,
  onRetry,
  onOpenFile,
  onOpenDir,
}: {
  task: DownloadTask;
  removing: boolean;
  retrying: boolean;
  onRemove: () => void;
  onRetry: () => void;
  onOpenFile: () => void;
  onOpenDir: () => void;
}) {
  const status = downloadStatusMeta(task);
  const isVideo =
    __VIDEOS__ && Boolean(task.fileRel && kindFromName(task.fileRel) === 'video');
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-start gap-3">
        <MediaThumb
          src={task.videoId ? api.videos.thumbUrl(task.videoId) : task.thumbnailUrl}
          title={task.title}
          uploader={task.uploader}
          extractor={task.extractor}
          className="w-20 shrink-0 self-start sm:w-24"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="truncate text-sm font-medium text-foreground" title={task.title}>
            {task.title}
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
            <span>{task.uploader || task.extractor}</span>
            <span aria-hidden="true">·</span>
            <span>{task.formatLabel}</span>
            {task.fileSize ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{formatBytes(task.fileSize)}</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{formatDateTime(task.finishedAt ?? task.updatedAt)}</span>
          </div>
          <div
            className="truncate font-mono text-[11px] text-muted-foreground"
            title={task.fileRel ? `/${task.fileRel}` : `保存到 /${task.downloadDir}`}
          >
            {task.fileRel ? `/${task.fileRel}` : `保存到 /${task.downloadDir}`}
          </div>
          {task.replacePath && <div className="break-all text-[11px] text-muted-foreground">
            {task.replacementNote || '旧文件已保留'} · {task.replacePath}
          </div>}
          {task.status === 'error' ? (
            <div className="break-words rounded-md border border-danger/20 bg-danger-soft px-2 py-1 text-[11px] text-danger">
              {task.error || '下载未完成'}
            </div>
          ) : null}
          {task.status === 'canceled' && task.error ? (
            <div className="text-[11px] text-muted-foreground">{task.error}</div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <StatusPill tone={status.tone} dot>
            {status.label}
          </StatusPill>
          <IconButton
            label="移除这条历史下载"
            title="移除记录（不删除已下载文件）"
            size="sm"
            onClick={onRemove}
            disabled={removing}
          >
            {removing ? <Spinner size={13} /> : <X size={15} aria-hidden="true" />}
          </IconButton>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-0 sm:pl-[108px]">
        {task.status === 'done' && task.fileRel ? (
          <>
            <Button
              variant="soft"
              size="sm"
              onClick={onOpenFile}
              aria-label={isVideo ? `播放：${task.title}` : undefined}
            >
              <Play size={13} aria-hidden="true" />
              {isVideo ? '播放' : '打开文件'}
            </Button>
            <Button variant="ghost" size="sm" onClick={onOpenDir}>
              <FolderOpen size={13} aria-hidden="true" />
              所在目录
            </Button>
          </>
        ) : (
          <Button variant="soft" size="sm" onClick={onRetry} loading={retrying}>
            {!retrying ? <RotateCcw size={13} aria-hidden="true" /> : null}
            重试下载
          </Button>
        )}
      </div>
    </div>
  );
}

export function HistoryPanel({
  parse,
  downloads,
  clearing,
  pendingHistoryAction,
  pendingRetryId,
  onClearParse,
  onRetryFailed,
  onClearDownloads,
  onRemoveParse,
  onRemoveDownload,
  onRetryDownload,
  onOpenFile,
  onOpenDir,
  onGoCurrent,
}: HistoryPanelProps) {
  return (
    <div className="space-y-4">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <History size={15} aria-hidden="true" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">历史解析</h2>
                <StatusPill tone="neutral">{parse.total} 条</StatusPill>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                点击「下载此视频」后，解析快照会归档到这里，并同步关联下载状态。
              </p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClearParse}
            disabled={parse.total === 0}
            loading={clearing === 'parse'}
          >
            {clearing !== 'parse' ? <Trash2 size={13} aria-hidden="true" /> : null}
            清空历史解析
          </Button>
        </div>

        {parse.isError ? (
          <ErrorState compact message={errorMessage(parse.error)} onRetry={parse.onRetry} />
        ) : parse.isLoading ? (
          <HistorySkeleton />
        ) : parse.items.length === 0 ? (
          <EmptyState
            compact
            icon={<ListVideo size={22} aria-hidden="true" />}
            title="还没有历史解析"
            description="当你在解析结果里点击「下载此视频」时，原来的解析快照就会被归档到这里。"
            action={
              <Button variant="soft" size="sm" onClick={onGoCurrent}>
                返回当前队列
              </Button>
            }
          />
        ) : (
          <div className="divide-y divide-border">
            {parse.items.map((item) => (
              <HistoryParseRow
                key={item.id}
                item={item}
                removing={pendingHistoryAction === `parse:${item.id}`}
                onRemove={() => onRemoveParse(item.id)}
              />
            ))}
          </div>
        )}
        <Pagination state={parse} label="" />
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-start gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <ShieldCheck size={15} aria-hidden="true" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">历史下载</h2>
                <StatusPill tone="neutral">{downloads.total} 条</StatusPill>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                完成、失败和取消的任务都会归档；成功的记录可以一键打开文件或所在目录。
              </p>
            </div>
          </div>
          {downloads.items.some(item => item.status === 'error') && <Button size="sm" disabled={!!pendingRetryId} onClick={onRetryFailed}>重试本页失败任务</Button>}
          <Button
            variant="ghost"
            size="sm"
            onClick={onClearDownloads}
            disabled={downloads.total === 0}
            loading={clearing === 'downloads'}
          >
            {clearing !== 'downloads' ? <Trash2 size={13} aria-hidden="true" /> : null}
            清空历史下载
          </Button>
        </div>

        {downloads.isError ? (
          <ErrorState compact message={errorMessage(downloads.error)} onRetry={downloads.onRetry} />
        ) : downloads.isLoading ? (
          <HistorySkeleton />
        ) : downloads.items.length === 0 ? (
          <EmptyState
            compact
            icon={<Download size={22} aria-hidden="true" />}
            title="还没有历史下载"
            description="下载任务结束后会自动归档到这里。即使失败或被取消，也会留下完整记录供你回查。"
            action={
              <Button variant="soft" size="sm" onClick={onGoCurrent}>
                返回当前队列
              </Button>
            }
          />
        ) : (
          <div className="divide-y divide-border">
            {downloads.items.map((task) => (
              <HistoryDownloadRow
                key={task.id}
                task={task}
                removing={pendingHistoryAction === `download:${task.id}`}
                retrying={pendingRetryId === task.id}
                onRemove={() => onRemoveDownload(task.id)}
                onRetry={() => onRetryDownload(task)}
                onOpenFile={() => onOpenFile(task)}
                onOpenDir={() => onOpenDir(task)}
              />
            ))}
          </div>
        )}
        <Pagination state={downloads} label="" />
      </Card>
    </div>
  );
}
