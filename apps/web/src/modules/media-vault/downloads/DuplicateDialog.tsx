import { useState } from 'react';
import {
  ArrowDownToLine,
  RefreshCw,
  Replace,
  FileText,
  ListVideo,
  ShieldAlert,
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
  canRefresh: boolean;
  canReplace: boolean;
  onFileAction: (action: 'refresh' | 'replace', path: string) => void;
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
  canRefresh,
  canReplace,
  onFileAction,
  actionLabel = '仍然下载',
  onConfirm,
}: DuplicateDialogProps) {
  const [selected, setSelected] = useState<string | null>(null);
  if (!report) return null;
  const hasFiles = report.items.some(item => item.kind === 'file' && item.path);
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
              保存位置为「{targetDir || '共享根目录'}」。{hasFiles ? '请核对文件名和匹配原因，再选择要处理的文件。' : '队列中已有同源任务，仍可另行下载。'}
            </DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="space-y-2">
            {report.items.map((item, index) => {
              const confidence = confidenceInfo(item.confidence);
              const name = item.kind === 'queue' ? item.title : item.fileName || item.title;
              const details = itemDetails(item);
              const path = item.kind === 'file' ? item.path : null;
              const confirming = !!path && selected === path;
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
                        className="min-w-0 flex-1 break-all text-xs font-medium text-foreground"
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
                    {path && (canRefresh || canReplace) && (
                      <div className="pt-1.5">
                        {confirming ? (
                          <div className="space-y-2 rounded-md border border-danger/20 bg-danger-soft p-2.5">
                            <p className="break-all text-xs leading-relaxed text-foreground">
                              将替换「{path}」并保留原文件名。格式变化时更新扩展名。下载失败、取消或原文件变化时保留原件。
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <Button size="sm" variant="destructive" disabled={busy}
                                onClick={() => onFileAction('replace', path)}>确认下载并替换</Button>
                              <Button size="sm" variant="ghost" disabled={busy}
                                onClick={() => setSelected(null)}>返回</Button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-2">
                            {canRefresh && <Button size="sm" variant="soft" disabled={busy}
                              onClick={() => onFileAction('refresh', path)}>
                              <RefreshCw size={13} aria-hidden="true" />刷新文件信息
                            </Button>}
                            {canReplace && <Button size="sm" disabled={busy}
                              onClick={() => setSelected(path)}>
                              <Replace size={13} aria-hidden="true" />下载并替换
                            </Button>}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {hasFiles && (
            <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
              {canRefresh && <p>刷新文件信息会补充资料库关联，保留文件和标签，无需重新下载。</p>}
              {canReplace && <p>替换后沿用所选文件的名称，其他重复项会保留。</p>}
              <p>保留原件时，新文件与已有文件重名会自动添加数字后缀。</p>
            </div>
          )}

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
          <Button variant="primary" onClick={onConfirm} disabled={!!selected || busy}>
            {busy ? '正在处理…' : hasFiles ? actionLabel : '仍然下载'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
