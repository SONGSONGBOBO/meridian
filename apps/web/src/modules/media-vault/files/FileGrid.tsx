import { useEffect, useState } from 'react';
import { FolderOpen, Play } from 'lucide-react';
import { api } from '../../../lib/api';
import type { FileEntry } from '../../../lib/types';
import { fileKindLabel, hasVideoPreview, parentRel } from '../../../lib/files';
import { formatBytes, formatShortDate } from '../../../lib/utils';
import { FileIcon } from '../../../components/FileIcon';
import { Skeleton } from '../../../components/ui/skeleton';
import { FileRowActions, folderClickProps, type FileActionHandlers } from './FileActions';
import { AuthorPill, PathChip, TagPill } from './FilePills';

interface FileGridProps extends FileActionHandlers {
  entries: FileEntry[];
  searchMode: boolean;
}

interface GridCardProps extends FileActionHandlers {
  entry: FileEntry;
  searchMode: boolean;
}

function GridCard({
  entry,
  searchMode,
  onOpen,
  onOpenDir,
  onFilterTag,
  onFilterAuthor,
  ...actions
}: GridCardProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
    setVideoFailed(false);
  }, [entry.path, entry.modifiedAt]);

  const uploader = entry.video?.uploader;
  const showImage = !entry.isDir && entry.kind === 'image' && !imageFailed;
  const isVideo = hasVideoPreview(entry);
  const showVideo = isVideo && !videoFailed;
  const showPlayAffordance = __VIDEOS__ && isVideo;
  const hasSubline = searchMode || (!entry.isDir && (entry.tags.length > 0 || Boolean(uploader)));

  return (
    <div
      role="listitem"
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 180px" }}
      className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xs transition-colors hover:border-border-strong"
    >
      <button
        type="button"
        {...(entry.isDir ? folderClickProps(entry.path, onOpenDir, actions.onOpenTab) : { onClick: () => onOpen(entry) })}
        aria-label={
          entry.isDir
            ? `打开文件夹 ${entry.name}`
            : showPlayAffordance
              ? `播放视频 ${entry.name}`
              : `打开 ${entry.name}`
        }
        className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        {showImage ? (
          <img
            src={api.files.imageUrl(entry.path, 480, entry.modifiedAt)}
            alt=""
            decoding="async"
            loading="lazy"
            className="absolute inset-0 h-full w-full object-cover"
            onError={() => setImageFailed(true)}
          />
        ) : showVideo ? (
          <img
            src={api.files.thumbUrl(entry.path)}
            alt=""
            decoding="async"
            loading="lazy"
            className="pointer-events-none absolute inset-0 h-full w-full object-cover"
            onError={() => setVideoFailed(true)}
          />
        ) : (
          <FileIcon kind={entry.isDir ? 'folder' : entry.kind} size="xl" />
        )}
        {showPlayAffordance ? (
          <span
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
            aria-hidden="true"
          >
            <span className="flex size-9 items-center justify-center rounded-full bg-scrim text-white shadow-sm">
              <Play size={16} fill="currentColor" aria-hidden="true" />
            </span>
          </span>
        ) : null}
        <span className="absolute bottom-2 left-2 rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
          {entry.isDir ? (
            <span className="inline-flex items-center gap-1">
              <FolderOpen size={10} aria-hidden="true" />
              文件夹
            </span>
          ) : (
            entry.extension?.toUpperCase() || fileKindLabel(entry.kind)
          )}
        </span>
      </button>

      <div className="flex min-w-0 flex-1 flex-col gap-1 p-2.5">
        <div className="flex min-w-0 items-start justify-between gap-1">
          <button
            type="button"
            {...(entry.isDir ? folderClickProps(entry.path, onOpenDir, actions.onOpenTab) : { onClick: () => onOpen(entry) })}
            title={entry.name}
            className="min-w-0 flex-1 truncate rounded-sm text-left text-sm font-medium text-foreground outline-none transition-colors hover:text-accent focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {entry.name}
          </button>
          <FileRowActions entry={entry} mode="grid" {...actions} />
        </div>
        <div className="text-[11px] tabular-nums text-muted-foreground">
          {entry.isDir
            ? '文件夹'
            : `${formatBytes(entry.size)} · ${formatShortDate(entry.modifiedAt)}`}
        </div>
        {hasSubline ? (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 pt-0.5">
            {searchMode ? (
              <PathChip
                path={parentRel(entry.path)}
                onClick={() => onOpenDir(parentRel(entry.path))}
              />
            ) : null}
            {!entry.isDir
              ? entry.tags.map((tag) => (
                  <TagPill
                    key={tag.name}
                    tag={tag}
                    onClick={() => onFilterTag(entry, tag.name)}
                  />
                ))
              : null}
            {!entry.isDir && uploader ? (
              <AuthorPill author={uploader} onClick={() => onFilterAuthor(entry, uploader)} />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function FileGrid({
  entries,
  searchMode,
  onOpen,
  onOpenDir,
  onFilterTag,
  onFilterAuthor,
  ...actions
}: FileGridProps) {
  return (
    <div
      role="list"
      aria-label="文件网格"
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
    >
      {entries.map((entry) => (
        <GridCard
          key={entry.path}
          entry={entry}
          searchMode={searchMode}
          onOpen={onOpen}
          onOpenDir={onOpenDir}
          onFilterTag={onFilterTag}
          onFilterAuthor={onFilterAuthor}
          {...actions}
        />
      ))}
    </div>
  );
}

export function FileGridSkeleton({ count = 10 }: { count?: number }) {
  return (
    <div
      role="status"
      aria-label="正在读取目录"
      className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
    >
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} className="overflow-hidden rounded-lg border border-border bg-card">
          <Skeleton className="aspect-video w-full rounded-none" />
          <div className="space-y-2 p-2.5">
            <Skeleton className="h-3.5 w-4/5" />
            <Skeleton className="h-2.5 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}
