import { Film, HardDrive, History, Play } from 'lucide-react';
import type { LibraryItem, LibraryLocalFile } from '../../../lib/types';
import { api } from '../../../lib/api';
import { kindFromName, parentRel } from '../../../lib/files';
import { formatBytes, formatCompactNumber, formatDuration, formatRelative, formatUploadDate, initialOf, truncate } from '../../../lib/utils';
import { MediaThumb } from '../../../components/MediaThumb';
import { Button } from '../../../components/ui/button';
import { StatusPill } from '../../../components/ui/status-pill';
import {
  isEmptyVideoFile,
  isExistingVideoFile,
  isPlayableVideoFile,
  isPreviewableNonVideoFile,
} from './playableVideo';

export function LibraryCard({
  item,
  onOpen,
  onPlay,
}: {
  item: LibraryItem;
  onOpen: (item: LibraryItem) => void;
  onPlay?: (item: LibraryItem, file: LibraryLocalFile) => void;
}) {
  const existingFiles = item.localFiles.filter((file) => file.exists).length;
  const missingFiles = item.localFiles.length - existingFiles;
  const isFileItem = item.origin === 'file';
  const localVideo = item.localFiles.find(isExistingVideoFile);
  const localVideoIsEmpty = localVideo ? isEmptyVideoFile(localVideo) : false;
  const localVideoForThumb = localVideo && !localVideoIsEmpty ? localVideo : null;
  const localImage = item.localFiles.find(
    (file) => file.exists && kindFromName(file.fileName) === 'image',
  );
  const playableFile =
    item.localFiles.find(isPlayableVideoFile) ??
    item.localFiles.find(isPreviewableNonVideoFile);
  const coverSrc = localVideoIsEmpty
    ? null
    : isFileItem
      ? localVideoForThumb
        ? api.files.thumbUrl(localVideoForThumb.fileRel)
        : localImage
          ? api.files.imageUrl(localImage.fileRel, 480)
          : null
      : localVideoForThumb
        ? api.files.thumbUrl(localVideoForThumb.fileRel)
        : api.videos.thumbUrl(item.id);
  const coverFallback =
    localVideoIsEmpty || isFileItem
      ? null
      : localVideoForThumb
        ? api.videos.thumbUrl(item.id)
        : null;
  const fileRel = item.fileRel ?? item.localFiles[0]?.fileRel ?? '';
  const fileDirectory = parentRel(fileRel);

  return (
    <div className="relative flex min-w-0">
      <button
        type="button"
        onClick={() => onOpen(item)}
        aria-label={`查看资料详情：${item.title}`}
        className="group flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card text-left shadow-xs transition-colors outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring/50"
      >
      <MediaThumb
        src={coverSrc}
        fallbackSrc={coverFallback}
        title={item.title}
        uploader={item.uploader}
        extractor={isFileItem ? undefined : item.extractor}
        kind={isFileItem && item.category === 'audio' ? 'audio' : 'video'}
        className="rounded-none border-0 border-b border-border"
      >
        <div className="absolute left-2 top-2">
          <StatusPill tone="neutral" className="border-border bg-card/90">
            {isFileItem ? '目录文件' : item.extractor}
          </StatusPill>
        </div>
        <div className="absolute bottom-2 right-2">
          {item.isLive ? (
            <span className="rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium leading-none text-foreground">
              直播
            </span>
          ) : item.durationSecs ? (
            <span className="rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-foreground">
              {formatDuration(item.durationSecs)}
            </span>
          ) : null}
        </div>
      </MediaThumb>

      <div className="flex flex-1 flex-col gap-2 p-3">
        <h3
          className="line-clamp-2 text-sm font-medium leading-snug text-foreground"
          title={item.title}
        >
          {item.title}
        </h3>

        {isFileItem ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1">
              <HardDrive size={12} aria-hidden="true" />
              <span className="max-w-[14rem] truncate">
                {fileDirectory ? `/${fileDirectory}` : '共享根目录'}
              </span>
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[9px] font-semibold text-muted-foreground">
                {initialOf(item.uploader || item.extractor)}
              </span>
              <span className="max-w-[10rem] truncate">{item.uploader || '未知作者'}</span>
            </span>
            {item.uploadDate ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{formatUploadDate(item.uploadDate)}</span>
              </>
            ) : null}
          </div>
        )}

        <p
          className={
            item.description
              ? 'line-clamp-2 text-xs leading-relaxed text-muted-foreground'
              : 'line-clamp-2 text-xs leading-relaxed text-subtle-foreground'
          }
          title={item.description ?? undefined}
        >
          {isFileItem
            ? truncate(`/${fileRel}`, 130)
            : item.description
              ? truncate(item.description, 130)
              : '这条档案暂时没有简介。'}
        </p>

        {isFileItem ? (
          <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <HardDrive size={12} aria-hidden="true" />
              <span className="tabular-nums">
                {item.fileSize !== null ? formatBytes(item.fileSize) : '—'}
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatRelative(item.fileModifiedAt ?? item.lastParsedAt)}</span>
            <span className="ml-auto">共享目录文件</span>
          </div>
        ) : (
          <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border pt-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Film size={12} aria-hidden="true" />
              <span className="tabular-nums">{item.formatsCount}</span> 个格式
            </span>
            {item.viewCount !== null ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{formatCompactNumber(item.viewCount)} 次观看</span>
              </>
            ) : null}
            <span
              className="ml-auto inline-flex items-center gap-1"
              title={`最近解析于 ${formatRelative(item.lastParsedAt)}`}
            >
              <History size={12} aria-hidden="true" />
              解析 <span className="tabular-nums">{item.parsedCount}</span> 次 ·{' '}
              {formatRelative(item.lastParsedAt)}
            </span>
          </div>
        )}

        {!isFileItem && item.localFiles.length > 0 ? (
          <div className="flex items-center gap-1.5">
            <StatusPill tone={existingFiles > 0 ? 'success' : 'warning'} dot>
              <HardDrive size={11} aria-hidden="true" />
              本地文件 {item.localFiles.length}
              {missingFiles > 0 ? `（${missingFiles} 个缺失）` : ''}
            </StatusPill>
          </div>
        ) : null}
      </div>
      </button>
      {playableFile && onPlay ? (
        <Button
          variant="primary"
          size="sm"
          onClick={() => onPlay(item, playableFile)}
          aria-label={`直接播放：${item.title}`}
          title="直接播放本地文件"
          className="absolute right-2 top-2 z-10 h-7 px-2.5 text-[11px] shadow-sm"
        >
          <Play size={12} aria-hidden="true" />
          播放
        </Button>
      ) : null}
    </div>
  );
}
