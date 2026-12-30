import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  TriangleAlert,
} from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import type { SystemInfo } from '../../lib/types';
import { formatShortDate } from '../../lib/utils';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { IconButton } from '../../components/ui/icon-button';
import { Skeleton } from '../../components/ui/skeleton';
import {
  MEDIA_SOURCE_LIMIT,
  mediaSourceRootOptions,
  sourcePathLabel,
  validateMediaSourceAdd,
} from './model';

const PAGE_SIZE = 100;

interface SourceDirectoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  system: SystemInfo;
  existingPaths: readonly string[];
  onSelect: (path: string) => void;
}

function joinSourcePath(base: string, name: string): string {
  return base ? `${base.replace(/\/+$/, '')}/${name}` : name;
}

function scopeForPath(
  path: string,
  roots: ReturnType<typeof mediaSourceRootOptions>,
) {
  if (path.startsWith('@root/')) {
    const id = path.slice('@root/'.length).split('/')[0];
    return roots.find((root) => root.path === `@root/${id}`) ?? roots[0];
  }
  return roots[0];
}

function relativeToRoot(path: string, rootPath: string): string {
  if (!rootPath) return path;
  if (path === rootPath) return '';
  return path.slice(rootPath.length).replace(/^\/+/, '');
}

function parentInRoot(path: string, rootPath: string): string | null {
  if (path === rootPath) return null;
  const index = path.lastIndexOf('/');
  if (index < rootPath.length) return rootPath;
  return path.slice(0, index);
}

export function SourceDirectoryDialog({
  open,
  onOpenChange,
  system,
  existingPaths,
  onSelect,
}: SourceDirectoryDialogProps) {
  const roots = useMemo(() => mediaSourceRootOptions(system), [system]);
  const [browsePath, setBrowsePath] = useState('');
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    if (open) {
      setBrowsePath('');
      setOffset(0);
    }
  }, [open]);

  const filesQuery = useQuery({
    queryKey: ['media-sources', 'browse', system.workspaceId, browsePath, offset],
    queryFn: ({ signal }) =>
      api.files.list({
        path: browsePath,
        sort: 'name-asc',
        limit: PAGE_SIZE,
        offset,
        signal,
      }),
    enabled: open,
    staleTime: 3_000,
    retry: false,
  });

  const activeRoot = scopeForPath(browsePath, roots);
  const relative = relativeToRoot(browsePath, activeRoot.rootPath);
  const goToPath = (next: string) => {
    setBrowsePath(next);
    setOffset(0);
  };
  const breadcrumbs = useMemo(() => {
    const crumbs = [{
      name: activeRoot.name,
      path: activeRoot.rootPath,
    }];
    let current = activeRoot.rootPath;
    for (const part of relative.split('/').filter(Boolean)) {
      current = joinSourcePath(current, part);
      crumbs.push({ name: part, path: current });
    }
    return crumbs;
  }, [activeRoot, relative]);
  const parentPath = parentInRoot(browsePath, activeRoot.rootPath);
  const entries = filesQuery.data?.entries ?? [];
  const directories = entries.filter((entry) => entry.isDir);
  const hasPrev = offset > 0;
  const hasNext =
    entries.length > 0 &&
    entries.every((entry) => entry.isDir) &&
    offset + entries.length < (filesQuery.data?.total ?? 0);
  const selectionError = validateMediaSourceAdd(browsePath, existingPaths, system);
  const confirmDisabled =
    Boolean(selectionError) ||
    filesQuery.isPending ||
    filesQuery.isError ||
    existingPaths.length >= MEDIA_SOURCE_LIMIT;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="sm:max-w-2xl">
        <DialogHeader>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <FolderOpen size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <DialogTitle>添加媒体来源目录</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">
              只能浏览已共享的主空间和附加目录。
            </DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-muted-foreground">共享范围</div>
            <div
              className="grid max-h-40 grid-cols-1 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-2"
              role="group"
              aria-label="选择共享范围"
            >
              {roots.map((root) => {
                const selected = activeRoot.id === root.id;
                return (
                  <button
                    key={root.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => goToPath(root.rootPath)}
                    className={
                      selected
                        ? 'flex min-w-0 items-start gap-2 rounded-md border border-accent/35 bg-accent-soft/50 px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
                        : 'flex min-w-0 items-start gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50'
                    }
                  >
                    <span className={selected ? 'mt-0.5 text-accent' : 'mt-0.5 text-muted-foreground'}>
                      {root.id === 'primary'
                        ? <HardDrive size={14} aria-hidden="true" />
                        : <FolderOpen size={14} aria-hidden="true" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {root.name}
                      </span>
                      <span className="block truncate font-mono text-xs text-muted-foreground" title={root.absolutePath}>
                        {root.absolutePath || '共享根目录'}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5">
            <div className="flex items-center gap-1.5">
              <IconButton
                label="返回上一级"
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (parentPath !== null) goToPath(parentPath);
                }}
                disabled={parentPath === null}
              >
                <ArrowUp size={14} aria-hidden="true" />
              </IconButton>
              <nav
                className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5"
                aria-label="当前共享目录路径"
              >
                {breadcrumbs.map((crumb, index) => {
                  const last = index === breadcrumbs.length - 1;
                  return (
                    <span key={`${crumb.path}-${index}`} className="inline-flex items-center gap-0.5">
                      {index > 0 ? (
                        <ChevronRight size={12} className="text-subtle-foreground" aria-hidden="true" />
                      ) : null}
                      <button
                        type="button"
                        onClick={() => goToPath(crumb.path)}
                        aria-current={last ? 'page' : undefined}
                        className={
                          last
                            ? 'max-w-[10rem] truncate rounded-sm px-1.5 py-0.5 text-sm font-medium text-foreground'
                            : 'max-w-[10rem] truncate rounded-sm px-1.5 py-0.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50'
                        }
                      >
                        {crumb.name}
                      </button>
                    </span>
                  );
                })}
              </nav>
            </div>

            <div className="overflow-hidden rounded-md border border-border bg-card">
              <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/45 px-3 py-2 text-xs text-muted-foreground">
                <span>子文件夹</span>
                <span className="truncate">
                  {sourcePathLabel(browsePath, system)}
                </span>
              </div>
              <div
                role="listbox"
                aria-label="媒体来源子文件夹"
                className="max-h-56 overflow-y-auto p-1"
              >
                {filesQuery.isPending ? (
                  Array.from({ length: 5 }).map((_, index) => (
                    <div key={index} className="flex items-center gap-2.5 px-2 py-2">
                      <Skeleton className="size-4 rounded-sm" />
                      <Skeleton className="h-3.5" style={{ width: `${36 + index * 7}%` }} />
                    </div>
                  ))
                ) : filesQuery.isError ? (
                  <div className="flex flex-col items-center gap-2 px-4 py-6 text-center" role="alert">
                    <TriangleAlert size={18} className="text-danger" aria-hidden="true" />
                    <span className="text-xs text-muted-foreground">
                      {errorMessage(filesQuery.error)}
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void filesQuery.refetch()}
                    >
                      重试
                    </Button>
                  </div>
                ) : directories.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 px-3 py-7 text-xs text-muted-foreground">
                    <Folder size={16} aria-hidden="true" />
                    这个目录里没有子文件夹，可以直接选择当前目录。
                  </div>
                ) : (
                  directories.map((dir) => {
                    const nextPath = joinSourcePath(browsePath, dir.name);
                    return (
                      <button
                        key={nextPath}
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => goToPath(nextPath)}
                        className="flex w-full items-center gap-2.5 rounded-sm px-2 py-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <Folder size={16} className="shrink-0 text-accent" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{dir.name}</span>
                        <span className="hidden shrink-0 text-xs tabular-nums text-subtle-foreground sm:inline">
                          {formatShortDate(dir.modifiedAt)}
                        </span>
                        <ChevronRight size={14} className="shrink-0 text-subtle-foreground" aria-hidden="true" />
                      </button>
                    );
                  })
                )}
              </div>
              {hasPrev || hasNext ? (
                <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/20 px-2 py-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!hasPrev || filesQuery.isFetching}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                  >
                    <ChevronLeft size={13} aria-hidden="true" />
                    上一页
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    第 {Math.floor(offset / PAGE_SIZE) + 1} 页
                  </span>
                  {hasNext ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={filesQuery.isFetching}
                      onClick={() => setOffset(offset + PAGE_SIZE)}
                    >
                      下一页
                      <ChevronRight size={13} aria-hidden="true" />
                    </Button>
                  ) : (
                    <span className="text-xs text-subtle-foreground">已到目录末尾</span>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          <div className="rounded-md border border-border bg-muted/45 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">将添加</span>
              <span className="break-all font-medium text-foreground">
                {sourcePathLabel(browsePath, system)}
              </span>
            </div>
            {selectionError ? (
              <p role="alert" className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed text-danger">
                <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                {selectionError}
              </p>
            ) : (
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                所选文件夹必须在现有共享权限范围内，整盘根目录不能作为来源。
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
            disabled={confirmDisabled}
            onClick={() => {
              if (confirmDisabled) return;
              onSelect(browsePath);
              onOpenChange(false);
            }}
          >
            <Check size={15} aria-hidden="true" />
            选择当前文件夹
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
