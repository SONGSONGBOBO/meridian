import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUp,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  Info,
  TriangleAlert,
} from 'lucide-react';
import { ApiError, api, errorMessage } from '../../../lib/api';
import {
  breadcrumbsFromPath,
  normalizeDownloadDir,
  parentRel,
  validateDownloadDir,
} from '../../../lib/files';
import type { SystemInfo } from '../../../lib/types';
import { formatShortDate } from '../../../lib/utils';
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
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { Skeleton } from '../../../components/ui/skeleton';

interface DirectoryPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialPath: string;
  onSelect: (path: string) => void;
}

export function DirectoryPicker({ open, onOpenChange, initialPath, onSelect }: DirectoryPickerProps) {
  const system = useOutletContext<SystemInfo | undefined>();
  const rootName = system?.shareRootName || '共享根目录';
  const [input, setInput] = useState('');
  const [browsePath, setBrowsePath] = useState('');

  useEffect(() => {
    if (open) {
      const normalized = normalizeDownloadDir(initialPath);
      setInput(normalized);
      setBrowsePath(normalized);
    }
  }, [open, initialPath]);

  const selectionError = validateDownloadDir(input);
  const normalizedInput = normalizeDownloadDir(input);

  // Auto-follow valid manual input after a short pause so the folder list stays
  // in sync while still allowing arbitrary (not yet existing) paths.
  useEffect(() => {
    if (!open || selectionError || browsePath === normalizedInput) return;
    const timer = window.setTimeout(() => setBrowsePath(normalizedInput), 260);
    return () => window.clearTimeout(timer);
  }, [open, selectionError, normalizedInput, browsePath]);

  const dirsQ = useQuery({
    queryKey: ['system', 'dirs', browsePath],
    queryFn: () => api.systemDirs(browsePath),
    enabled: open,
    retry: false,
    staleTime: 3000,
  });

  const currentPath = selectionError ? browsePath : normalizedInput;
  const breadcrumbs = breadcrumbsFromPath(currentPath, rootName);
  const browseError = dirsQ.isError ? dirsQ.error : null;
  const browseNotFound = browseError instanceof ApiError && browseError.status === 404;
  const notExisting =
    !selectionError && browsePath === normalizedInput && browseNotFound;
  const hardError =
    !selectionError && browsePath === normalizedInput && browseError && !browseNotFound
      ? browseError
      : null;
  const directories = dirsQ.data?.entries ?? [];
  const confirmDisabled = Boolean(selectionError) || Boolean(hardError);

  const applyPath = (next: string) => {
    const normalized = normalizeDownloadDir(next);
    setInput(normalized);
    setBrowsePath(normalized);
  };

  const goUp = () => {
    if (!currentPath) return;
    applyPath(parentRel(currentPath));
  };

  const handleConfirm = () => {
    if (confirmDisabled) return;
    onSelect(normalizedInput);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="sm:max-w-2xl">
        <DialogHeader>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <FolderOpen size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <DialogTitle>选择保存目录</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">
              目录位于共享空间内；可以直接输入尚不存在的新目录，下载时会自动创建。
            </DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="directory-picker-input">保存目录（相对共享根目录）</Label>
            <div className="flex gap-2">
              <Input
                id="directory-picker-input"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    if (!selectionError) setBrowsePath(normalizedInput);
                  }
                }}
                placeholder="留空表示共享根目录；例如 Downloads/电影"
                className="font-mono text-xs"
                spellCheck={false}
                autoComplete="off"
                aria-invalid={Boolean(selectionError)}
              />
              <Button
                variant="secondary"
                onClick={() => applyPath('')}
                className="shrink-0"
                title="选择共享根目录"
              >
                <HardDrive size={14} aria-hidden="true" />
                根目录
              </Button>
            </div>
            {selectionError ? (
              <p className="text-xs text-danger" role="alert">
                {selectionError}
              </p>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            <IconButton
              label="返回上一级"
              variant="secondary"
              size="sm"
              onClick={goUp}
              disabled={!currentPath}
            >
              <ArrowUp size={14} aria-hidden="true" />
            </IconButton>
            <nav
              className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5"
              aria-label="当前目录路径"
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
                      onClick={() => applyPath(crumb.path)}
                      aria-current={last ? 'page' : undefined}
                      className={
                        last
                          ? 'max-w-[9rem] truncate rounded-sm px-1.5 py-0.5 text-xs font-medium text-foreground'
                          : 'max-w-[9rem] truncate rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50'
                      }
                    >
                      {crumb.name}
                    </button>
                  </span>
                );
              })}
            </nav>
          </div>

          <div className="overflow-hidden rounded-lg border border-border">
            <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground">
              <span>子文件夹</span>
              <span className="truncate font-mono">{currentPath ? `/${currentPath}` : '/（根目录）'}</span>
            </div>
            <div
              role="listbox"
              aria-label="子文件夹"
              className="max-h-56 overflow-y-auto p-1"
            >
              {dirsQ.isPending ? (
                Array.from({ length: 5 }).map((_, index) => (
                  <div key={index} className="flex items-center gap-2.5 px-2 py-2">
                    <Skeleton className="size-4 rounded-sm" />
                    <Skeleton className="h-3.5" style={{ width: `${34 + index * 8}%` }} />
                  </div>
                ))
              ) : dirsQ.isError ? (
                notExisting ? (
                  <div className="flex items-start gap-2.5 px-3 py-4 text-xs text-muted-foreground">
                    <Info size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>
                      这个目录还不存在，可以直接确认，下载时会自动创建。也可以返回上一级选择已有目录。
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2 px-4 py-5 text-center" role="alert">
                    <TriangleAlert size={18} className="text-danger" aria-hidden="true" />
                    <span className="text-xs text-muted-foreground">
                      {errorMessage(dirsQ.error)}
                    </span>
                    {hardError && currentPath ? (
                      <Button variant="secondary" size="sm" onClick={goUp}>
                        返回上一级
                      </Button>
                    ) : null}
                  </div>
                )
              ) : directories.length === 0 ? (
                <div className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-muted-foreground">
                  <Folder size={16} aria-hidden="true" />
                  这个目录里没有子文件夹，可以直接选择当前目录。
                </div>
              ) : (
                directories.map((dir) => (
                  <button
                    key={dir.path}
                    type="button"
                    role="option"
                    aria-selected={false}
                    aria-label={`进入文件夹 ${dir.name}`}
                    onClick={() => applyPath(dir.path)}
                    className="flex w-full items-center gap-2.5 rounded-sm px-2 py-2 text-left text-sm text-foreground transition-colors outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Folder size={16} className="shrink-0 text-accent" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{dir.name}</span>
                    <span className="hidden shrink-0 text-[11px] text-subtle-foreground tabular-nums sm:inline">
                      {formatShortDate(dir.modifiedAt)}
                    </span>
                    <ChevronRight
                      size={14}
                      className="shrink-0 text-subtle-foreground"
                      aria-hidden="true"
                    />
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-foreground">保存到</span>
              <code className="font-mono text-foreground">
                {normalizedInput ? `/${normalizedInput}` : '(共享根目录)'}
              </code>
              {notExisting ? (
                <span className="inline-flex items-center gap-1 text-warning">
                  <Info size={12} aria-hidden="true" />
                  将在下载时自动创建
                </span>
              ) : null}
            </div>
          </div>
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" onClick={handleConfirm} disabled={confirmDisabled}>
            <Check size={15} aria-hidden="true" />
            {normalizedInput ? '选择此文件夹' : '选择共享根目录'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
