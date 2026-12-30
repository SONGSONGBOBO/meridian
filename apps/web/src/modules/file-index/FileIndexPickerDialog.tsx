import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUp,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  TriangleAlert,
} from 'lucide-react';
import { api, errorMessage } from '../../lib/api.ts';
import type { SystemInfo } from '../../lib/types.ts';
import { formatShortDate } from '../../lib/utils.ts';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.tsx';
import { IconButton } from '../../components/ui/icon-button';
import { Skeleton } from '../../components/ui/skeleton';
import { StatusPill } from '../../components/ui/status-pill';
import {
  describeFileIndexTarget,
  isWholeFilesystemPath,
  type FileIndexTargetInfo,
} from './model.ts';

interface FileIndexPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  system: SystemInfo;
  initialPath: string;
  onSelect: (path: string) => void;
}

export function FileIndexPickerDialog({
  open,
  onOpenChange,
  system,
  initialPath,
  onSelect,
}: FileIndexPickerDialogProps) {
  const [browsePath, setBrowsePath] = useState(initialPath);

  useEffect(() => {
    if (open) setBrowsePath(initialPath);
  }, [initialPath, open]);

  const dirsQuery = useQuery({
    queryKey: ['file-index', 'dirs', system.workspaceId, browsePath],
    queryFn: ({ signal }) => api.systemDirs(browsePath, signal),
    enabled: open && system.localAccess === true,
    staleTime: 3_000,
    retry: false,
  });

  const currentPath = dirsQuery.data?.path ?? browsePath;
  const atLocations = currentPath === '@locations';
  const result = useMemo<{
    target: FileIndexTargetInfo | null;
    error: string | null;
  }>(() => {
    if (atLocations) return { target: null, error: null };
    try {
      return { target: describeFileIndexTarget(currentPath, system), error: null };
    } catch (error) {
      return { target: null, error: errorMessage(error) };
    }
  }, [atLocations, currentPath, system]);

  const breadcrumbs = useMemo(() => {
    const crumb = (name: string, path: string) => ({ name, path });
    if (atLocations) return [crumb('位置', '@locations')];
    const tail =
      dirsQuery.data?.breadcrumbs?.length
        ? dirsQuery.data.breadcrumbs
        : [crumb(currentPath || system.shareRootName || '主共享根', currentPath)];
    return [crumb('位置', '@locations'), ...tail];
  }, [atLocations, currentPath, dirsQuery.data?.breadcrumbs, system.shareRootName]);
  const entries = dirsQuery.data?.entries ?? [];
  const goUp = () => {
    if (atLocations) return;
    const parent = dirsQuery.data?.parent;
    setBrowsePath(parent === null || parent === undefined ? '@locations' : parent);
  };
  const canSelect =
    !atLocations &&
    Boolean(result.target) &&
    !dirsQuery.isPending &&
    !dirsQuery.isError &&
    !result.error;
  const selectLabel = !result.target
    ? '选择此文件夹'
    : result.target.confirmation === 'volume'
      ? '选择整盘（需确认）'
      : '选择此文件夹';
  const locationTitle = (path: string): string => {
    if (!path) return '主共享根';
    if (path === '@locations') return '位置';
    if (path.startsWith('@root/')) {
      const id = path.slice('@root/'.length).split('/')[0];
      return system.remoteRoots.find((root) => root.id === id)?.name || '共享目录';
    }
    return path;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="sm:max-w-2xl">
        <DialogHeader>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <FolderOpen size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <DialogTitle>选择文件夹或磁盘</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">
              只浏览当前层，不会自动扫描。选择后仍需手动开始。
            </DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="flex items-center gap-1.5">
            <IconButton
              label="返回上一级"
              variant="secondary"
              size="sm"
              disabled={atLocations}
              onClick={goUp}
            >
              <ArrowUp size={14} aria-hidden="true" />
            </IconButton>
            <nav
              aria-label="当前索引目录"
              className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5"
            >
              {breadcrumbs.map((crumb, index) => {
                const last = index === breadcrumbs.length - 1;
                return (
                  <span
                    key={`${crumb.path}-${index}`}
                    className="inline-flex min-w-0 items-center gap-0.5"
                  >
                    {index > 0 ? (
                      <ChevronRight
                        size={12}
                        className="shrink-0 text-subtle-foreground"
                        aria-hidden="true"
                      />
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setBrowsePath(crumb.path)}
                      aria-current={last ? 'page' : undefined}
                      className={
                        last
                          ? 'max-w-[12rem] truncate rounded-sm px-1.5 py-1 text-xs font-medium text-foreground'
                          : 'max-w-[12rem] truncate rounded-sm px-1.5 py-1 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50'
                      }
                    >
                      {crumb.name || '主共享根'}
                    </button>
                  </span>
                );
              })}
            </nav>
          </div>

          <div className="overflow-hidden rounded-lg border border-border">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <span>{atLocations ? '本机与共享位置' : '子文件夹'}</span>
              <span className="truncate font-mono">
                {atLocations ? '位置列表' : currentPath || '(主共享根)'}
              </span>
            </div>
            <div role="listbox" aria-label="索引目录" className="max-h-64 overflow-y-auto p-1">
              {dirsQuery.isPending ? (
                Array.from({ length: 5 }).map((_, index) => (
                  <div key={index} className="flex items-center gap-2.5 px-2 py-2">
                    <Skeleton className="size-4 rounded-sm" />
                    <Skeleton
                      className="h-3.5"
                      style={{ width: `${34 + index * 9}%` }}
                    />
                  </div>
                ))
              ) : dirsQuery.isError ? (
                <div
                  role="alert"
                  className="flex flex-col items-center gap-2 px-4 py-6 text-center"
                >
                  <TriangleAlert size={18} className="text-danger" aria-hidden="true" />
                  <span className="text-xs text-muted-foreground">
                    {errorMessage(dirsQuery.error)}
                  </span>
                  <div className="flex flex-wrap justify-center gap-2">
                    {!atLocations ? (
                      <Button variant="secondary" size="sm" onClick={goUp}>
                        返回上一级
                      </Button>
                    ) : null}
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void dirsQuery.refetch()}
                    >
                      重试
                    </Button>
                  </div>
                </div>
              ) : entries.length === 0 ? (
                <div className="flex items-center justify-center gap-2 px-3 py-8 text-xs text-muted-foreground">
                  <Folder size={16} aria-hidden="true" />
                  {atLocations
                    ? '没有可浏览的位置。'
                    : '这个文件夹没有子文件夹，可以直接选择当前目录。'}
                </div>
              ) : (
                entries.map((entry) => {
                  const isDrive =
                    atLocations &&
                    (entry.path === '' ||
                      entry.path.startsWith('@root/') ||
                      entry.path.startsWith('//') ||
                      isWholeFilesystemPath(entry.path));
                  return (
                    <button
                      key={entry.path || '(primary)'}
                      type="button"
                      role="option"
                      aria-selected={false}
                      onClick={() => setBrowsePath(entry.path)}
                      className="flex w-full items-center gap-2.5 rounded-sm px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {isDrive ? (
                        <HardDrive
                          size={16}
                          className="shrink-0 text-accent"
                          aria-hidden="true"
                        />
                      ) : (
                        <Folder
                          size={16}
                          className="shrink-0 text-accent"
                          aria-hidden="true"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{entry.name}</span>
                        {atLocations ? (
                          <span className="block truncate font-mono text-xs text-muted-foreground">
                            {locationTitle(entry.path)}
                          </span>
                        ) : null}
                      </span>
                      <span className="hidden shrink-0 text-xs tabular-nums text-subtle-foreground sm:inline">
                        {formatShortDate(entry.modifiedAt)}
                      </span>
                      <ChevronRight
                        size={14}
                        className="shrink-0 text-subtle-foreground"
                        aria-hidden="true"
                      />
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="rounded-md border border-border bg-muted/25 px-3 py-2.5 text-xs">
            {result.error ? (
              <p role="alert" className="text-danger">
                {result.error}
              </p>
            ) : result.target ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-muted-foreground">将选择</span>
                  {result.target.confirmation === 'volume' ? (
                    <StatusPill tone="danger">整盘</StatusPill>
                  ) : null}
                </div>
                <p className="break-words font-medium text-foreground">
                  {result.target.label}
                </p>
                <code className="block break-all font-mono text-muted-foreground">
                  {result.target.physicalPath || '(主共享根)'}
                </code>
              </div>
            ) : (
              <p className="text-muted-foreground">
                当前是“位置”列表。进入共享目录、磁盘或文件夹后，才能选择当前目录。
              </p>
            )}
          </div>
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!canSelect}
            onClick={() => {
              if (!result.target) return;
              onSelect(result.target.path);
              onOpenChange(false);
            }}
          >
            <Check size={15} aria-hidden="true" />
            {selectLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
