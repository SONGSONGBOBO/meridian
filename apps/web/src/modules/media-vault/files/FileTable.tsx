import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Play } from 'lucide-react';
import { api } from '../../../lib/api';
import type { FileEntry, FileSort } from '../../../lib/types';
import {
  SORT_OPTIONS,
  fileKindLabel,
  hasVideoPreview,
  parentRel,
} from '../../../lib/files';
import { cn, formatBytes, formatShortDate } from '../../../lib/utils';
import { FileIcon } from '../../../components/FileIcon';
import { Skeleton } from '../../../components/ui/skeleton';
import { FileRowActions, folderClickProps, type FileActionHandlers } from './FileActions';
import { AuthorPill, PathChip, TagPill } from './FilePills';

function EntryThumb({ entry }: { entry: FileEntry }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [entry.path, entry.modifiedAt]);
  const isVideo = hasVideoPreview(entry);
  const showPlayAffordance = __VIDEOS__ && isVideo;
  const showThumb = !entry.isDir && !failed && (isVideo || entry.kind === 'image');
  if (!showThumb && !showPlayAffordance) {
    return <FileIcon kind={entry.isDir ? 'folder' : entry.kind} size="md" className="mt-0.5" />;
  }
  return (
    <span className="relative mt-0.5 flex h-9 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted">
      {showThumb ? (
        <img
          src={isVideo ? api.files.thumbUrl(entry.path) : api.files.imageUrl(entry.path, 192, entry.modifiedAt)}
          alt=""
          decoding="async"
          loading="lazy"
          onError={() => setFailed(true)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <FileIcon kind={entry.isDir ? 'folder' : entry.kind} size="md" />
      )}
      {showPlayAffordance ? (
        <span
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
          aria-hidden="true"
        >
          <span className="flex size-6 items-center justify-center rounded-full bg-scrim text-white shadow-sm">
            <Play size={11} fill="currentColor" aria-hidden="true" />
          </span>
        </span>
      ) : null}
    </span>
  );
}

export interface SortMeta {
  field: 'name' | 'size' | 'mtime' | 'type';
  dir: 'asc' | 'desc';
}

export function sortMeta(sort: FileSort): SortMeta {
  const [field, dir] = sort.split('-');
  return {
    field: (field ?? 'name') as SortMeta['field'],
    dir: dir === 'desc' ? 'desc' : 'asc',
  };
}

export function sortLabel(sort: FileSort): string {
  return SORT_OPTIONS.find((item) => item.value === sort)?.label ?? sort;
}

type SortField = 'name' | 'size' | 'mtime';

interface FileTableProps extends FileActionHandlers {
  entries: FileEntry[];
  sort: FileSort;
  searchMode: boolean;
  onSortField: (field: SortField) => void;
}

function SortableHeader({
  field,
  label,
  align = 'left',
  sort,
  disabled,
  onSortField,
}: {
  field: SortField;
  label: string;
  align?: 'left' | 'right';
  sort: FileSort;
  disabled: boolean;
  onSortField: (field: SortField) => void;
}) {
  const meta = sortMeta(sort);
  const active = !disabled && meta.field === field;
  const direction = active ? meta.dir : null;
  const Icon = direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ArrowUpDown;
  return (
    <div
      role="columnheader"
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cn('flex min-w-0 items-center', align === 'right' && 'justify-end')}
    >
      <button
        type="button"
        onClick={() => onSortField(field)}
        disabled={disabled}
        title={disabled ? '搜索模式下不排序' : `按${label}排序`}
        className={cn(
          'inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-[11px] font-medium uppercase tracking-wide transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent',
          active ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {label}
        <Icon
          size={12}
          className={cn(active ? 'text-accent' : 'text-subtle-foreground')}
          aria-hidden="true"
        />
      </button>
    </div>
  );
}

function FileSubline({ entry, searchMode, onOpenDir, onFilterTag, onFilterAuthor }: {
  entry: FileEntry;
  searchMode: boolean;
  onOpenDir: (path: string) => void;
  onFilterTag: (entry: FileEntry, tagName: string) => void;
  onFilterAuthor: (entry: FileEntry, author: string) => void;
}) {
  const uploader = entry.video?.uploader;
  const hasTags = entry.tags.length > 0;
  if (!entry.isDir && !hasTags && !uploader && !searchMode) {
    return (
      <span className="text-[11px] text-muted-foreground">
        {fileKindLabel(entry.kind)}
        {entry.extension ? ` · ${entry.extension.toUpperCase()}` : ''}
      </span>
    );
  }
  if (entry.isDir && !searchMode) {
    return <span className="text-[11px] text-muted-foreground">文件夹</span>;
  }
  return (
    <>
      {searchMode ? (
        <PathChip path={parentRel(entry.path)} onClick={() => onOpenDir(parentRel(entry.path))} />
      ) : null}
      {!entry.isDir
        ? entry.tags.map((tag) => (
            <TagPill key={tag.name} tag={tag} onClick={() => onFilterTag(entry, tag.name)} />
          ))
        : null}
      {!entry.isDir && uploader ? (
        <AuthorPill author={uploader} onClick={() => onFilterAuthor(entry, uploader)} />
      ) : null}
      {entry.isDir && searchMode ? (
        <span className="text-[11px] text-muted-foreground">文件夹</span>
      ) : null}
    </>
  );
}

export function FileTable({
  entries,
  sort,
  searchMode,
  onSortField,
  onOpen,
  onOpenDir,
  onFilterTag,
  onFilterAuthor,
  ...actions
}: FileTableProps) {
  return (
    <div role="table" aria-label="文件列表" className="text-sm">
      <div
        role="row"
        className="hidden grid-cols-[minmax(0,1fr)_88px_140px_180px] items-center gap-3 border-b border-border bg-muted/40 px-3 py-2 sm:grid"
      >
        <SortableHeader
          field="name"
          label="名称"
          sort={sort}
          disabled={searchMode}
          onSortField={onSortField}
        />
        <SortableHeader
          field="size"
          label="大小"
          align="right"
          sort={sort}
          disabled={searchMode}
          onSortField={onSortField}
        />
        <SortableHeader
          field="mtime"
          label="修改时间"
          align="right"
          sort={sort}
          disabled={searchMode}
          onSortField={onSortField}
        />
        <div
          role="columnheader"
          className="text-right text-[11px] font-medium uppercase tracking-wide text-muted-foreground"
        >
          操作
        </div>
      </div>

      {entries.map((entry) => (
        <div
          role="row"
          key={entry.path}
          style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 62px' }}
          className="file-entry group grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-muted/40 sm:grid-cols-[minmax(0,1fr)_88px_140px_180px] sm:items-center"
        >
          <div role="cell" className="min-w-0">
            <div className="flex min-w-0 items-start gap-2.5">
              <EntryThumb entry={entry} />
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  {...(entry.isDir ? folderClickProps(entry.path, onOpenDir, actions.onOpenTab) : { onClick: () => onOpen(entry) })}
                  title={
                    entry.isDir
                      ? `打开文件夹 ${entry.name}`
                      : __VIDEOS__ && entry.kind === 'video' && entry.size !== 0
                        ? `播放视频 ${entry.name}`
                        : `打开 ${entry.name}`
                  }
                  aria-label={
                    entry.isDir
                      ? "打开文件夹 " + entry.name
                      : __VIDEOS__ && entry.kind === 'video' && entry.size !== 0
                        ? "播放视频 " + entry.name
                        : "打开 " + entry.name
                  }
                  className="file-open block max-w-full truncate rounded-sm text-left text-sm font-medium text-foreground outline-none transition-colors hover:text-accent focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {entry.extension && entry.name.length > entry.extension.length + 1 ? (
                    <><span className="truncate">{entry.name.slice(0, -entry.extension.length - 1)}</span><span className="shrink-0">{entry.name.slice(-entry.extension.length - 1)}</span></>
                  ) : <span className="truncate">{entry.name}</span>}
                </button>
                <div className={cn("file-subline mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1", !searchMode && !entry.tags.length && !entry.video?.uploader && !entry.isDir && "simple")}>
                  <FileSubline
                    entry={entry}
                    searchMode={searchMode}
                    onOpenDir={onOpenDir}
                    onFilterTag={onFilterTag}
                    onFilterAuthor={onFilterAuthor}
                  />
                </div>
                {!entry.isDir ? (
                  <div className="file-meta mt-1 flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground sm:hidden">
                    {formatBytes(entry.size)} · {formatShortDate(entry.modifiedAt)}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <div
            role="cell"
            className="hidden text-right text-xs tabular-nums text-muted-foreground sm:block"
          >
            {entry.isDir ? '—' : formatBytes(entry.size)}
          </div>
          <div
            role="cell"
            className="hidden text-right text-xs tabular-nums text-muted-foreground sm:block"
          >
            {formatShortDate(entry.modifiedAt)}
          </div>
          <div role="cell" className="flex justify-end">
            <FileRowActions entry={entry} {...actions} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function FileTableSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <div aria-label="正在读取目录" role="status" className="divide-y divide-border">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          className="flex items-center gap-3 px-3 py-3"
        >
          <Skeleton className="size-8 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3.5" style={{ width: `${32 + ((index * 13) % 34)}%` }} />
            <Skeleton className="h-2.5 w-24" />
          </div>
          <Skeleton className="hidden h-3 w-12 sm:block" />
          <Skeleton className="hidden h-3 w-20 sm:block" />
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}
