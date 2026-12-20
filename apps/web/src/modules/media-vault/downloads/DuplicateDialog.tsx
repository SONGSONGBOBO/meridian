import {
  ArrowDownToLine,
  FileText,
  ListVideo,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import type { DuplicateItem, DuplicateReport } from '../../../lib/types';
import { formatBytes, formatDuration } from '../../../lib/utils';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { StatusPill } from '../../../components/ui/status-pill';

interface DuplicateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  report: DuplicateReport | null;
  targetDir?: string;
  busy: boolean;
  actionLabel?: string;
  onConfirm: () => void;
}

function confidenceInfo(confidence: string): {
  label: string;
  tone: 'warning' | 'info' | 'neutral';
} {
  if (confidence === 'high') return { label: '高置信', tone: 'warning' };
  if (confidence === 'medium') return { label: '可能重复', tone: 'info' };
  return { label: '低置信', tone: 'neutral' };
}

function itemDetails(item: DuplicateItem): string {
  const parts: string[] = [];
  if (item.kind === 'queue') {
    parts.push(item.jobId ? `任务 ${item.jobId.slice(0, 12)}…` : '同源任务');
  }
  if (item.sizeBytes) parts.push(formatBytes(item.sizeBytes));
  if (item.durationSecs) parts.push(`时长 ${formatDuration(item.durationSecs)}`);
  if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
  const codecs = [item.videoCodec, item.audioCodec].filter(Boolean);
  if (codecs.length) parts.push(codecs.join(' / '));
  return parts.join(' · ');
}

export function DuplicateDialog({
  open,
  onOpenChange,
  report,
  targetDir,
  busy,
  actionLabel = '仍然下载',
  onConfirm,
}: DuplicateDialogProps) {
  if (!report) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent size="lg">
        <DialogHeader>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-warning/30 bg-warning-soft text-warning">
            <ShieldAlert size={18} aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="text-[11px] font-medium text-warning">下载前查重</div>
            <DialogTitle>发现 {report.items.length} 个疑似重复项</DialogTitle>
            <DialogDescription className="text-xs">
              在「{targetDir || '共享根目录'}」里找到了可能已经存在的内容。确认之后才会加入下载队列。
            </DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="space-y-2">
            {report.items.map((item, index) => {
              const confidence = confidenceInfo(item.confidence);
              const name = item.kind === 'queue' ? item.title : item.fileName || item.title;
              const details = itemDetails(item);
              return (
                <div
                  key={`${item.kind}-${item.fileName ?? item.jobId ?? index}`}
                  className="flex items-start gap-2.5 rounded-md border border-border bg-card px-3 py-2.5"
                >
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                    {item.kind === 'queue' ? (
                      <ListVideo size={15} aria-hidden="true" />
                    ) : item.reasonCode === 'filename_source_id' ? (
                      <ArrowDownToLine size={15} aria-hidden="true" />
                    ) : (
                      <FileText size={15} aria-hidden="true" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <div
                        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
                        title={name ?? ''}
                      >
                        {name}
                      </div>
                      <StatusPill tone={confidence.tone}>{confidence.label}</StatusPill>
                    </div>
                    <div className="text-[11px] leading-relaxed text-muted-foreground">
                      {item.reason}
                    </div>
                    {details ? (
                      <div className="font-mono text-[11px] text-muted-foreground">{details}</div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex items-start gap-2 rounded-md border border-warning/25 bg-warning-soft px-3 py-2.5 text-[11px] leading-relaxed">
            <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div className="text-muted-foreground">
              <strong className="font-medium text-foreground">
                确认不会删除或覆盖已有文件。
              </strong>
              {' '}
              新下载会写入独立暂存文件，校验后再保存；如果最终文件名已存在，会自动添加「 (2)」等后缀。高置信来自来源
              ID 或队列同源；标题相同但时长明显不同的文件不会被列为重复。
            </div>
          </div>

          {report.checkedFiles > 0 || report.probeAvailable !== undefined ? (
            <div className="text-[11px] text-muted-foreground">
              已检查 {report.checkedFiles} 个顶层媒体文件
              {report.probeAvailable
                ? ' · ffprobe 可用，可按标题 + 时长比对'
                : ' · ffprobe 不可用，仅按来源 ID 与标题比对'}
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={onConfirm} loading={busy}>
            {actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
