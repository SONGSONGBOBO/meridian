import { useEffect, useRef, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Info,
  Link2,
  RefreshCw,
  Tag,
  TriangleAlert,
  X,
} from 'lucide-react';
import { ApiError, api, errorMessage } from '../../../lib/api';
import type { FileEntry, SystemInfo } from '../../../lib/types';
import { extensionOf, fileKindLabel, isPreviewable } from '../../../lib/files';
import { formatBytes, formatDateTime } from '../../../lib/utils';
import { FileIcon } from '../../../components/FileIcon';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Separator } from '../../../components/ui/separator';
import { Spinner } from '../../../components/ui/spinner';

interface PreviewDialogProps {
  entry: FileEntry | null;
  index: number;
  total: number;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onDownload: (entry: FileEntry) => void;
  onEditTags?: (entry: FileEntry) => void;
  onCopyLink: (entry: FileEntry) => void;
  onOpenDetails?: (entry: FileEntry) => void;
}

function PreviewError({
  message,
  onRetry,
  onDownload,
}: {
  message: string;
  onRetry: () => void;
  onDownload: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 px-4 py-8 text-center"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border border-danger/25 bg-danger-soft text-danger">
        <TriangleAlert size={20} aria-hidden="true" />
      </div>
      <div className="text-sm font-medium text-foreground">无法预览此文件</div>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">{message}</p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        <Button variant="secondary" size="sm" onClick={onRetry}>
          <RefreshCw size={13} aria-hidden="true" />
          重试
        </Button>
        <Button variant="primary" size="sm" onClick={onDownload}>
          <Download size={13} aria-hidden="true" />
          下载文件
        </Button>
      </div>
    </div>
  );
}

export function PreviewDialog({
  entry,
  index,
  total,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onClose,
  onDownload,
  onEditTags,
  onCopyLink,
  onOpenDetails,
}: PreviewDialogProps) {
  const queryClient = useQueryClient();
  const system = useOutletContext<SystemInfo | undefined>();
  const kind = entry?.kind ?? 'other';
  const swipe = useRef<{x:number; y:number} | null>(null);
  const [originalPath, setOriginal] = useState('');
  const [mediaError, setMediaError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setMediaError(false);
    setOriginal('');
  }, [entry?.path]);

  // Stop an in-flight bounded text preview fetch when the dialog closes or the
  // user jumps to another file.
  useEffect(() => {
    const path = entry?.path;
    if (!path) return;
    return () => {
      void queryClient.cancelQueries({ queryKey: ['files', 'text', path] });
    };
  }, [entry?.path, queryClient]);

  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, video, audio, [contenteditable="true"]')) {
        return;
      }
      if (event.key === 'ArrowLeft' && canPrev) {
        event.preventDefault();
        onPrev();
      } else if (event.key === 'ArrowRight' && canNext) {
        event.preventDefault();
        onNext();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [entry, canPrev, canNext, onPrev, onNext]);

  const probeQ = useQuery({
    queryKey: ['files', 'probe', entry?.path, retryNonce],
    queryFn: async ({ signal }) => {
      const current = entry;
      if (!current) throw new Error('文件不存在');
      const response = await fetch(api.files.rawUrl(current.path), {
        headers: { Range: 'bytes=0-0' },
        signal,
      });
      try {
        await response.body?.cancel();
      } catch {
        // The body is intentionally not consumed for this existence probe.
      }
      if (response.status === 401) {
        window.dispatchEvent(new CustomEvent('meridian:unauthorized'));
        throw new ApiError('需要访问令牌', 401, 'unauthorized');
      }
      if (response.status === 404) {
        throw new ApiError('文件不存在，可能已被移动或删除', 404, 'not_found');
      }
      // 416 means the file exists but is empty (Range 0-0 unsatisfiable).
      if (!response.ok && response.status !== 416) {
        throw new ApiError(`无法读取文件（${response.status}）`, response.status);
      }
      return true;
    },
    enabled: Boolean(entry) && kind === 'pdf',
    retry: false,
    staleTime: 5000,
    gcTime: 30_000,
  });

  const textQ = useQuery({
    queryKey: ['files', 'text', entry?.path],
    queryFn: async ({ signal }) => {
      const current = entry;
      if (!current) throw new Error('文件不存在');
      // Only fetch a bounded prefix (enough for 300,000 four-byte code points)
      // instead of materialising a potentially gigabyte-sized log in memory.
      const response = await fetch(api.files.rawUrl(current.path), {
        headers: { Range: 'bytes=0-1299999' },
        signal,
      });
      if (response.status === 416) return '';
      if (response.status === 404) throw new ApiError('文件不存在，可能已被移动或删除', 404, 'not_found');
      if (response.status === 401) {
        window.dispatchEvent(new CustomEvent('meridian:unauthorized'));
        throw new ApiError('需要访问令牌', 401, 'unauthorized');
      }
      if (!response.ok) throw new ApiError(`无法读取文本（${response.status}）`, response.status);
      return response.text();
    },
    enabled: Boolean(entry) && kind === 'text',
    staleTime: 20_000,
    gcTime: 60_000,
    retry: false,
  });

  if (!entry) {
    return (
      <Dialog open={false} onOpenChange={() => undefined}>
        <span />
      </Dialog>
    );
  }

  const raw = api.files.rawUrl(entry.path);
  const previewUrl = kind === 'image' && entry.path !== originalPath && entry.extension?.toLowerCase() !== 'gif'
    ? api.files.imageUrl(entry.path, 1600, entry.modifiedAt) : raw;
  const retry = () => {
    setMediaError(false);
    setRetryNonce((value) => value + 1);
    if (kind === 'text') void textQ.refetch();
  };

  const renderBody = () => {
    if (!isPreviewable(kind)) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-4 py-10 text-center">
          <FileIcon kind={kind} size="xl" />
          <div>
            <div className="text-sm font-medium text-foreground">
              这种文件类型不支持在浏览器里直接预览
            </div>
            <p className="mt-1 text-xs text-muted-foreground">下载到本地后用对应的应用打开即可。</p>
          </div>
          <Button variant="primary" onClick={() => onDownload(entry)}>
            <Download size={15} aria-hidden="true" />
            下载文件
          </Button>
        </div>
      );
    }

    if (kind === 'pdf' && probeQ.isPending) {
      return (
        <div className="flex h-full min-h-[240px] items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner size={16} />
          正在读取文件…
        </div>
      );
    }

    if (kind === 'pdf' && probeQ.isError) {
      return (
        <PreviewError
          message={errorMessage(probeQ.error)}
          onRetry={retry}
          onDownload={() => onDownload(entry)}
        />
      );
    }

    if (mediaError) {
      return (
        <PreviewError
          message="浏览器无法加载或解码这个媒体文件，可以重试或下载到本地查看。"
          onRetry={retry}
          onDownload={() => onDownload(entry)}
        />
      );
    }

    if (kind === 'image') {
      return (
        <div className="flex h-full min-h-[160px] items-center justify-center"
          onTouchStart={event => {
            const point = event.touches[0];
            swipe.current = event.touches.length === 1 && point.clientX > 28 && point.clientX < innerWidth - 28
              ? { x: point.clientX, y: point.clientY } : null;
          }}
          onTouchCancel={() => { swipe.current = null; }}
          onTouchEnd={event => {
            const start = swipe.current;
            swipe.current = null;
            if (!start || event.touches.length || (window.visualViewport?.scale ?? 1) > 1.01) return;
            const dx = event.changedTouches[0].clientX - start.x;
            const dy = event.changedTouches[0].clientY - start.y;
            if (Math.abs(dx) < Math.max(60, Math.abs(dy) * 2)) return;
            if (dx < 0 && canNext) onNext();
            else if (dx > 0 && canPrev) onPrev();
          }}>
          {previewUrl !== raw && <Button className="absolute bottom-4 right-4" size="sm" onClick={() => setOriginal(entry.path)}>查看原图</Button>}
          <img
            key={`${entry.path}-${retryNonce}`}
            src={previewUrl}
            alt={entry.name}
            referrerPolicy="no-referrer"
            className="max-h-full max-w-full rounded-md object-contain"
            onError={() => previewUrl === raw ? setMediaError(true) : setOriginal(entry.path)}
          />
        </div>
      );
    }

    if (kind === 'video') {
      return (
        <div className="flex h-full min-h-[240px] items-center justify-center">
          <video
            key={`${entry.path}-${retryNonce}`}
            src={previewUrl}
            poster={api.files.thumbUrl(entry.path)}
            controls
            playsInline
            preload="metadata"
            className="max-h-full max-w-full rounded-md bg-black"
            onError={() => setMediaError(true)}
          />
        </div>
      );
    }

    if (kind === 'audio') {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-4 py-8">
          <FileIcon kind="audio" size="xl" />
          <div className="text-center">
            <div className="text-sm font-medium text-foreground">{entry.name}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {formatBytes(entry.size)} · {extensionOf(entry.name).toUpperCase() || '音频'}
            </div>
          </div>
          <audio
            key={`${entry.path}-${retryNonce}`}
            src={previewUrl}
            controls
            preload="metadata"
            className="w-full max-w-md"
            onError={() => setMediaError(true)}
          />
          {__MUSIC__ && system && !system.directoryOnly && (
            <Button asChild variant="secondary" size="sm">
              <Link to="/music" state={{ musicFile: { path: entry.path, size: entry.size, modified: entry.modifiedAt } }}>在音乐中播放</Link>
            </Button>
          )}
        </div>
      );
    }

    if (kind === 'pdf') {
      return (
        <iframe
          key={`${entry.path}-${retryNonce}`}
          src={previewUrl}
          title={`PDF 预览：${entry.name}`}
          className="h-[calc(100dvh-10rem)] min-h-[320px] w-full rounded-md border border-border bg-card"
        />
      );
    }

    if (kind === 'text') {
      if (textQ.isPending) {
        return (
          <div className="flex h-full min-h-[240px] items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner size={16} />
            正在读取文本…
          </div>
        );
      }
      if (textQ.isError) {
        return (
          <PreviewError
            message={errorMessage(textQ.error)}
            onRetry={retry}
            onDownload={() => onDownload(entry)}
          />
        );
      }
      const content = textQ.data ?? '';
      return (
        <div className="space-y-2">
          {content.length >= 300_000 ? (
            <div className="rounded-md border border-border bg-muted/60 px-3 py-2 text-[11px] text-muted-foreground">
              内容较大，这里只预览前 300,000 个字符；完整内容请下载查看。
            </div>
          ) : null}
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed text-foreground">
            {content.slice(0, 300_000)}
          </pre>
        </div>
      );
    }

    return (
      <PreviewError
        message="这种文件类型暂时无法预览。"
        onRetry={retry}
        onDownload={() => onDownload(entry)}
      />
    );
  };

  return (
    <Dialog
      open={Boolean(entry)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="file-preview" size="full" showClose={false} aria-label={`预览 ${entry.name}`}>
        <div className="preview-toolbar flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2.5 sm:flex-row sm:items-center sm:px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileIcon kind={entry.kind} size="sm" />
            <div className="min-w-0">
              <DialogTitle className="truncate text-sm font-semibold">{entry.name}</DialogTitle>
              <DialogDescription className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                <span>{fileKindLabel(entry.kind)}</span>
                {entry.size > 0 ? <span className="tabular-nums">{formatBytes(entry.size)}</span> : null}
                {entry.modifiedAt > 0 ? (
                  <span className="tabular-nums">{formatDateTime(entry.modifiedAt)}</span>
                ) : null}
                <span className="max-w-full truncate font-mono">/{entry.path}</span>
              </DialogDescription>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:ml-auto">
            <div className="mr-1 flex items-center gap-1.5" role="group" aria-label="切换预览项">
              <Button
                variant="secondary"
                size="sm"
                onClick={onPrev}
                disabled={!canPrev}
                aria-label="上一项（←）"
                title="上一项（键盘 ←）"
                className="h-9 border-border-strong bg-card px-3 text-xs font-medium shadow-xs"
              >
                <ChevronLeft size={18} strokeWidth={2.2} aria-hidden="true" />
                <span className="preview-direction">上一项</span>
              </Button>
              {index >= 0 && total > 0 ? (
                <span className="min-w-[3.5rem] px-1 text-center text-[11px] tabular-nums text-muted-foreground">
                  第 {index + 1} / {total} 项
                </span>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={onNext}
                disabled={!canNext}
                aria-label="下一项（→）"
                title="下一项（键盘 →）"
                className="h-9 border-border-strong bg-card px-3 text-xs font-medium shadow-xs"
              >
                <span className="preview-direction">下一项</span>
                <ChevronRight size={18} strokeWidth={2.2} aria-hidden="true" />
              </Button>
            </div>
            {onOpenDetails ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOpenDetails(entry)}
                aria-label={entry.kind === 'video' ? '查看视频详情' : '查看文件详情'}
                title={entry.kind === 'video' ? '查看视频详情' : '查看文件详情'}
                className="h-8 border-border-strong bg-card px-2.5 text-xs font-medium shadow-xs"
              >
                <Info size={14} aria-hidden="true" />
                <span className="preview-direction">{entry.kind === 'video' ? '视频详情' : '文件详情'}</span>
              </Button>
            ) : null}
            <Separator orientation="vertical" className="mx-1 hidden h-5 sm:block" />
            {onEditTags && <IconButton label="管理标签" size="sm" onClick={() => onEditTags(entry)}>
              <Tag size={15} aria-hidden="true" />
            </IconButton>}
            <IconButton label="分享文件" size="sm" onClick={() => onCopyLink(entry)}>
              <Link2 size={15} aria-hidden="true" />
            </IconButton>
            <Button aria-label="下载文件" variant="secondary" size="sm" onClick={() => onDownload(entry)}>
              <Download size={14} aria-hidden="true" />
              <span className="hidden sm:inline">下载</span>
            </Button>
            <IconButton label="关闭预览（Esc）" size="sm" onClick={onClose}>
              <X size={16} aria-hidden="true" />
            </IconButton>
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-auto bg-background/50 p-3 sm:p-4">{renderBody()}</div>
      </DialogContent>
    </Dialog>
  );
}
