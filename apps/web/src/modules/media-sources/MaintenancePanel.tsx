import { useState } from 'react';
import {
  ChevronDown,
  Database,
  Minimize2,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { MediaSourceStatus } from '../../lib/types';
import { cn, formatBytes } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import type { MaintenanceAction, MediaSourceBusyAction } from './actions';
import { MaintenanceConfirm } from './MaintenanceConfirm';

export function MaintenancePanel({
  status,
  busy,
  scanning,
  error,
  onRun,
}: {
  status: MediaSourceStatus;
  busy: MediaSourceBusyAction;
  scanning: boolean;
  error: string | null;
  onRun: (action: MaintenanceAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<MaintenanceAction | null>(null);

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => {
            if (value) setConfirmAction(null);
            return !value;
          });
        }}
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left outline-none transition-colors hover:bg-muted/25 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
          <Database size={14} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-foreground">维护与存储</span>
          <span className="mt-0.5 block text-xs text-muted-foreground">
            索引 {status.indexedFiles.toLocaleString('zh-CN')} 条 · 可回收 {formatBytes(status.reclaimableBytes)}
          </span>
        </span>
        <ChevronDown
          size={15}
          className={cn('shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div className="space-y-3 border-t border-border px-3 py-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-md border border-border bg-muted/25 px-3 py-2">
              <div className="text-xs text-muted-foreground">当前工作区索引</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                {status.indexedFiles.toLocaleString('zh-CN')}
              </div>
            </div>
            <div className="rounded-md border border-border bg-muted/25 px-3 py-2">
              <div className="text-xs text-muted-foreground">可回收空间（估算）</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                {formatBytes(status.reclaimableBytes)}
              </div>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            清除仅移除当前工作区索引；压缩仅整理整个索引库。两者都不会删除共享文件、下载元数据、标签或其他共享根，也不会自动执行。
          </p>
          <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap">
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full text-danger sm:min-h-0 sm:w-auto"
              disabled={Boolean(busy) || scanning || status.indexedFiles === 0}
              title={
                scanning
                  ? '请先取消正在进行的扫描'
                  : status.indexedFiles === 0
                    ? '当前工作区没有可清除的索引'
                    : undefined
              }
              onClick={() => setConfirmAction('clear')}
            >
              <Trash2 size={13} aria-hidden="true" />
              清除当前索引
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              disabled={Boolean(busy) || scanning || status.reclaimableBytes <= 0}
              title={
                scanning
                  ? '请先取消正在进行的扫描'
                  : status.reclaimableBytes <= 0
                    ? '当前没有估算的可回收空间'
                    : undefined
              }
              onClick={() => setConfirmAction('compact')}
            >
              <Minimize2 size={13} aria-hidden="true" />
              压缩整个库
            </Button>
          </div>
          {scanning ? (
            <p className="text-xs text-muted-foreground">扫描中，请先取消扫描再维护。</p>
          ) : null}
          {error ? (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}
          {confirmAction ? (
            <MaintenanceConfirm
              action={confirmAction}
              busy={busy}
              onCancel={() => setConfirmAction(null)}
              onConfirm={() => {
                const action = confirmAction;
                setConfirmAction(null);
                onRun(action);
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
