import {
  Copy,
  Download,
  Eye,
  Link2,
  Play,
  Tag,
} from 'lucide-react';
import type { FileEntry } from '../../../lib/types';
import {
  extensionOf,
  fileKindLabel,
  isPreviewable,
} from '../../../lib/files';
import {
  formatBytes,
  formatDateTime,
} from '../../../lib/utils';
import { FileIcon } from '../../../components/FileIcon';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import { ScrollArea } from '../../../components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '../../../components/ui/dialog';
import { StatusPill } from '../../../components/ui/status-pill';

interface FileDetailSheetProps {
  entry: FileEntry | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPreview: (entry: FileEntry) => void;
  onDownload: (entry: FileEntry) => void;
  onCopyLink: (entry: FileEntry) => void;
  onCopyPath: (entry: FileEntry) => void;
  onEditTags?: (entry: FileEntry) => void;
}

export function FileDetailSheet({
  entry,
  open,
  onOpenChange,
  onPreview,
  onDownload,
  onCopyLink,
  onCopyPath,
  onEditTags,
}: FileDetailSheetProps) {
  if (!entry) {
    return (
      <Sheet open={false} onOpenChange={onOpenChange}>
        <span />
      </Sheet>
    );
  }

  const previewable = isPreviewable(entry.kind);
  const showPreviewAction = previewable && (entry.kind !== 'video' || entry.size !== 0);
  const playLabel =
    entry.kind === 'video' || entry.kind === 'audio' ? '播放' : '预览';
  const metaRows: { label: string; value: string }[] = [
    { label: '文件类型', value: fileKindLabel(entry.kind) },
    {
      label: '扩展名',
      value: entry.extension ? entry.extension.toUpperCase() : extensionOf(entry.name).toUpperCase() || '—',
    },
    { label: '文件大小', value: entry.size > 0 ? formatBytes(entry.size) : '—' },
    {
      label: '修改时间',
      value: entry.modifiedAt > 0 ? formatDateTime(entry.modifiedAt) : '—',
    },
  ];

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="sm:w-[460px]" aria-label={`文件详情：${entry.name}`}>
        <div className="flex shrink-0 items-start gap-3 border-b border-border px-4 py-4 pr-12">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone="neutral">{fileKindLabel(entry.kind)}</StatusPill>
              {entry.extension ? (
                <span className="font-mono text-[11px] uppercase text-muted-foreground">
                  {entry.extension}
                </span>
              ) : null}
            </div>
            <SheetTitle className="break-words text-base font-semibold leading-snug text-foreground">
              {entry.name}
            </SheetTitle>
            <SheetDescription className="text-xs">
              共享路径内支持编辑与管理 · 标签与详情仅保存在本地
            </SheetDescription>
          </div>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-4 p-4">
            <div className="flex min-h-32 items-center justify-center rounded-lg border border-border bg-muted/35">
              <FileIcon kind={entry.kind} size="xl" />
            </div>

            <section className="space-y-2">
              <h3 className="text-xs font-medium text-foreground">文件信息</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg border border-border bg-card p-3">
                {metaRows.map((row) => (
                  <div key={row.label} className="min-w-0">
                    <div className="text-[11px] text-muted-foreground">{row.label}</div>
                    <div className="mt-0.5 truncate text-xs text-foreground" title={row.value}>
                      {row.value}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="text-xs font-medium text-foreground">路径</h3>
              <div className="flex items-start gap-2 rounded-lg border border-border bg-card p-2.5">
                <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed text-foreground">
                  /{entry.path}
                </code>
                <IconButton
                  label="复制文件路径"
                  size="sm"
                  onClick={() => onCopyPath(entry)}
                >
                  <Copy size={13} aria-hidden="true" />
                </IconButton>
              </div>
            </section>

            {entry.video ? (
              <section className="space-y-2">
                <h3 className="text-xs font-medium text-foreground">关联媒体档案</h3>
                <div className="space-y-1.5 rounded-lg border border-border bg-card p-3">
                  <div className="text-xs font-medium text-foreground">{entry.video.title}</div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <span>{entry.video.uploader || '未知作者'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{entry.video.extractor}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">#{entry.video.sourceId}</span>
                  </div>
                </div>
              </section>
            ) : null}

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-foreground">标签</h3>
                {onEditTags && <Button variant="ghost" size="sm" onClick={() => onEditTags(entry)}>
                  <Tag size={12} aria-hidden="true" />
                  管理标签
                </Button>}
              </div>
              {entry.tags.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
                  尚未添加标签。
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5 rounded-lg border border-border bg-card p-3">
                  {entry.tags.map((tag) => (
                    <span
                      key={tag.name}
                      className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-1 text-[11px] leading-none text-foreground"
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tag.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{tag.name}</span>
                    </span>
                  ))}
                </div>
              )}
            </section>
          </div>
        </ScrollArea>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          {showPreviewAction ? (
            <Button variant="primary" size="sm" onClick={() => onPreview(entry)}>
              {entry.kind === 'video' || entry.kind === 'audio' ? (
                <Play size={13} aria-hidden="true" />
              ) : (
                <Eye size={13} aria-hidden="true" />
              )}
              {playLabel}
            </Button>
          ) : null}
          <Button variant="secondary" size="sm" onClick={() => onDownload(entry)}>
            <Download size={13} aria-hidden="true" />
            下载
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onCopyLink(entry)}>
            <Link2 size={13} aria-hidden="true" />
            分享文件
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
