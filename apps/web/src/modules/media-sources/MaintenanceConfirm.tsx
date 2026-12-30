import { Minimize2, Trash2, TriangleAlert } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import type { MaintenanceAction, MediaSourceBusyAction } from './actions';

export function MaintenanceConfirm({
  action,
  busy,
  onCancel,
  onConfirm,
}: {
  action: MaintenanceAction;
  busy: MediaSourceBusyAction;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const clear = action === 'clear';
  const title = clear ? '确认清除当前索引？' : '确认压缩整个库？';
  const description = clear
    ? '只移除当前工作区的索引记录，不会删除共享文件、下载元数据、标签或其他共享根。'
    : '只整理整个本地索引库的存储空间，不会改动共享文件。';
  const confirming = busy === action;
  return (
    <div
      role="alertdialog"
      aria-label={title}
      className={cn(
        'space-y-2 rounded-md border px-2.5 py-2',
        clear
          ? 'border-danger/25 bg-danger-soft/60'
          : 'border-warning/30 bg-warning-soft/60',
      )}
    >
      <div className="flex items-start gap-2">
        <TriangleAlert
          size={14}
          className={clear ? 'mt-0.5 shrink-0 text-danger' : 'mt-0.5 shrink-0 text-warning'}
          aria-hidden="true"
        />
        <div>
          <div className="text-sm font-medium text-foreground">{title}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={confirming} onClick={onCancel}>
          取消
        </Button>
        <Button
          variant={clear ? 'destructive' : 'secondary'}
          size="sm"
          className="min-h-10 sm:min-h-0"
          loading={confirming}
          disabled={Boolean(busy) && !confirming}
          onClick={onConfirm}
        >
          {clear
            ? <Trash2 size={13} aria-hidden="true" />
            : <Minimize2 size={13} aria-hidden="true" />}
          {clear ? '确认清除当前索引' : '确认压缩整个库'}
        </Button>
      </div>
    </div>
  );
}
