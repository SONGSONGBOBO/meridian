import {
  Database,
  FolderOpen,
  HardDrive,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Label } from '../../components/ui/label';
import { StatusPill } from '../../components/ui/status-pill';
import { Switch } from '../../components/ui/switch';
import type { FileIndexKind, FileIndexStatus } from '../../lib/types.ts';
import {
  FILE_INDEX_KINDS,
  FILE_INDEX_KIND_LABELS,
  normalizeFileIndexKinds,
  toggleFileIndexKind,
  type FileIndexTargetInfo,
} from './model.ts';

interface FileIndexTargetFormProps {
  target: FileIndexTargetInfo | null;
  targetError: string | null;
  status: FileIndexStatus;
  persistent: boolean;
  watch: boolean;
  kinds: readonly FileIndexKind[];
  confirmed: boolean;
  showTarget: boolean;
  canClear: boolean;
  locked: boolean;
  building: boolean;
  onOpenPicker: () => void;
  onPersistentChange: (value: boolean) => void;
  onWatchChange: (value: boolean) => void;
  onKindsChange: (value: FileIndexKind[]) => void;
  onConfirmedChange: (value: boolean) => void;
  onStart: () => void;
  onOpenClear: () => void;
}

export function FileIndexTargetForm({
  target,
  targetError,
  status,
  persistent,
  watch,
  kinds,
  confirmed,
  showTarget,
  canClear,
  locked,
  building,
  onOpenPicker,
  onPersistentChange,
  onWatchChange,
  onKindsChange,
  onConfirmedChange,
  onStart,
  onOpenClear,
}: FileIndexTargetFormProps) {
  const watchDisabled =
    locked ||
    !persistent ||
    !target?.watchAllowed ||
    !status.watchSupported;
  const watchHint = !status.watchSupported
    ? '当前版本不可用'
    : target && !target.watchAllowed
      ? '整盘不可监听'
      : !persistent
        ? '需先保存'
        : '持久目录增量更新';
  const needsConfirmation = target?.confirmation === 'volume';
  const selectedKinds = normalizeFileIndexKinds(kinds);
  const allKinds = selectedKinds.length === 0;
  const kindButtonClass = (selected: boolean) =>
    selected
      ? 'h-8 rounded-full border border-accent/35 bg-accent-soft px-2.5 text-xs font-medium text-accent outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50'
      : 'h-8 rounded-full border border-border bg-card px-2.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50';
  const startLabel = building
    ? '正在启动…'
    : status.ready
      ? '重建索引'
      : '立即建立索引';

  return (
    <section
      aria-label="索引设置"
      className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-3"
    >
      {targetError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger"
        >
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{targetError}</span>
        </div>
      ) : null}

      {showTarget ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              {target?.kind === 'drive-root' ||
              target?.kind === 'filesystem-root' ||
              target?.kind === 'network-root' ? (
                <HardDrive size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <FolderOpen size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className="min-w-0 truncate text-sm font-medium text-foreground">
                {target?.label ?? '尚未选择文件夹'}
              </span>
              {target?.confirmation === 'volume' ? (
                <StatusPill tone="danger">整盘</StatusPill>
              ) : null}
            </div>
            <code
              className="mt-0.5 block break-all font-mono text-xs text-muted-foreground"
              title={target?.physicalPath}
            >
              {target?.physicalPath || '请选择一个文件夹或磁盘'}
            </code>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="min-h-10 w-full sm:w-auto"
            disabled={locked}
            onClick={onOpenPicker}
          >
            <FolderOpen size={14} aria-hidden="true" />
            选择文件夹或磁盘
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">索引范围已选</span>
          <Button
            variant="ghost"
            size="sm"
            disabled={locked}
            onClick={onOpenPicker}
          >
            <FolderOpen size={14} aria-hidden="true" />
            更改目录
          </Button>
        </div>
      )}

      {target?.confirmation === 'volume' ? (
        <div className="space-y-2 rounded-md border border-danger/25 bg-danger-soft px-3 py-2.5 text-xs leading-relaxed text-danger">
          <p className="flex items-start gap-1.5 font-medium">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>这是磁盘根目录</span>
          </p>
          <p>
            递归读取整盘可能耗时较长，并占用较多内存或磁盘空间；整盘不能启用文件监听。
          </p>
          <label className="flex cursor-pointer items-start gap-2 font-medium">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={locked}
              onChange={(event) => onConfirmedChange(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
            />
            <span>我了解整盘开销并同意继续</span>
          </label>
        </div>
      ) : null}

      <div
        role="group"
        aria-label="收录内容"
        className="flex flex-wrap items-center gap-1.5"
      >
        <span className="mr-0.5 text-xs font-medium text-foreground">收录内容</span>
        <button
          type="button"
          aria-pressed={allKinds}
          disabled={locked}
          className={kindButtonClass(allKinds)}
          onClick={() => onKindsChange([])}
        >
          全部
        </button>
        {FILE_INDEX_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={selectedKinds.includes(kind)}
            disabled={locked}
            className={kindButtonClass(selectedKinds.includes(kind))}
            onClick={() => onKindsChange(toggleFileIndexKind(selectedKinds, kind))}
          >
            {FILE_INDEX_KIND_LABELS[kind]}
          </button>
        ))}
        <span className="text-xs text-muted-foreground">仅影响收录，重建后生效</span>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="min-w-0 rounded-md border border-border p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="file-index-persistent">保存到磁盘</Label>
            <Switch
              id="file-index-persistent"
              checked={persistent}
              disabled={locked}
              onCheckedChange={onPersistentChange}
              aria-label="保存到磁盘"
            />
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {persistent ? '写入持久快照' : '仅保留在内存'}
          </p>
        </div>
        <div className="min-w-0 rounded-md border border-border p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="file-index-watch">监听变化</Label>
            <Switch
              id="file-index-watch"
              checked={watch}
              disabled={watchDisabled}
              onCheckedChange={onWatchChange}
              aria-label="监听变化"
            />
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {watchHint}
          </p>
        </div>
      </div>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-h-10">
          {canClear && !locked ? (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-10 w-full text-danger hover:bg-danger-soft hover:text-danger sm:w-auto"
              onClick={onOpenClear}
            >
              <Trash2 size={14} aria-hidden="true" />
              清除索引…
            </Button>
          ) : null}
        </div>
        <Button
          variant="primary"
          className="min-h-10 w-full sm:w-auto sm:min-w-36"
          disabled={locked || !target || (needsConfirmation && !confirmed)}
          loading={building}
          onClick={onStart}
        >
          {!building ? <Database size={14} aria-hidden="true" /> : null}
          {startLabel}
        </Button>
      </div>
    </section>
  );
}
