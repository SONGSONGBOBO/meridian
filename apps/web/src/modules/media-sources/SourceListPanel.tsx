import {
  FolderOpen,
  FolderTree,
  HardDrive,
  Plus,
  X,
} from 'lucide-react';
import type { MediaSourceConfig, SystemInfo } from '../../lib/types';
import { cn } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import { IconButton } from '../../components/ui/icon-button';
import {
  MEDIA_SOURCE_LIMIT,
  describeMediaSourcePath,
} from './model';
import { PanelSection } from './PanelSection';

function SourceRow({
  path,
  system,
  disabled,
  onRemove,
}: {
  path: string;
  system: SystemInfo;
  disabled: boolean;
  onRemove: () => void;
}) {
  const description = describeMediaSourcePath(path, system);
  return (
    <div className="flex items-center gap-2.5 px-3 py-2.5">
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-md border',
          description.missingRoot
            ? 'border-danger/25 bg-danger-soft text-danger'
            : description.scopeKind === 'primary'
              ? 'border-accent/25 bg-accent-soft text-accent'
              : 'border-border bg-muted text-muted-foreground',
        )}
      >
        {description.scopeKind === 'primary'
          ? <HardDrive size={14} aria-hidden="true" />
          : <FolderOpen size={14} aria-hidden="true" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {description.scopeLabel}
          </span>
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {description.scopeName}
          </span>
        </div>
        <code className="mt-0.5 block break-all font-mono text-xs text-muted-foreground">
          {description.subpath}
        </code>
        {description.missingRoot ? (
          <p className="mt-0.5 text-xs text-danger">共享权限已撤销或目录已移除，请移除后保存。</p>
        ) : null}
      </div>
      <IconButton
        label={`移除来源 ${description.scopeName} ${description.subpath}`}
        size="sm"
        className="size-9 sm:size-7"
        disabled={disabled}
        onClick={onRemove}
      >
        <X size={14} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

export function SourceListPanel({
  system,
  draft,
  locked,
  onOpenPicker,
  onRemoveSource,
}: {
  system: SystemInfo;
  draft: MediaSourceConfig;
  locked: boolean;
  onOpenPicker: () => void;
  onRemoveSource: (index: number) => void;
}) {
  const empty = draft.paths.length === 0;
  return (
    <PanelSection
      title="来源文件夹"
      description="选择已共享的文件夹，最多 32 个。"
      icon={<FolderTree size={15} aria-hidden="true" />}
    >
      {empty ? (
        <p className="px-3 py-4 text-xs text-muted-foreground">还没有添加共享文件夹。</p>
      ) : (
        <div className="divide-y divide-border">
          {draft.paths.map((path, index) => (
            <SourceRow
              key={`${path}-${index}`}
              path={path}
              system={system}
              disabled={locked}
              onRemove={() => onRemoveSource(index)}
            />
          ))}
        </div>
      )}
      <div className="flex flex-col gap-2 border-t border-border bg-muted/15 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        <Button
          variant={empty ? 'primary' : 'secondary'}
          size="sm"
          className="order-1 min-h-10 w-full sm:order-2 sm:min-h-0 sm:w-auto"
          disabled={locked || draft.paths.length >= MEDIA_SOURCE_LIMIT}
          onClick={onOpenPicker}
        >
          <Plus size={14} aria-hidden="true" />
          添加来源
        </Button>
        <span className="order-2 text-center text-xs tabular-nums text-muted-foreground sm:order-1 sm:text-left">
          {draft.paths.length} / {MEDIA_SOURCE_LIMIT}
        </span>
      </div>
    </PanelSection>
  );
}
