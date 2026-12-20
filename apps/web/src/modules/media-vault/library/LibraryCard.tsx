import { Film, HardDrive, History } from 'lucide-react';
import type { LibraryItem } from '../../../lib/types';
import { api } from '../../../lib/api';
import { kindFromName } from '../../../lib/files';
import { formatCompactNumber, formatDuration, formatRelative, formatUploadDate, initialOf, truncate } from '../../../lib/utils';
import { MediaThumb } from '../../../components/MediaThumb';
import { StatusPill } from '../../../components/ui/status-pill';

export function LibraryCard({
  item,
  onOpen,
}: {
  item: LibraryItem;
  onOpen: (item: LibraryItem) => void;
}) {
  const existingFiles = item.localFiles.filter((file) => file.exists).length;
  const missingFiles = item.localFiles.length - existingFiles;
  const localVideo = item.localFiles.find(
    (file) => file.exists && kindFromName(file.fileName) === 'video',
  );
  const coverSrc = localVideo
    ? api.files.thumbUrl(localVideo.fileRel)
    : api.videos.thumbUrl(item.id);
  const coverFallback = localVideo ? api.videos.thumbUrl(item.id) : null;

  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      aria-label={`查看资料详情：${item.title}`}
      className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card text-left shadow-xs transition-colors outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <MediaThumb
        src={coverSrc}
        fallbackSrc={coverFallback}
        title={item.title}
        uploader={item.uploader}
        extractor={item.extractor}
        className="rounded-none border-0 border-b border-border"
      >
        <div className="absolute left-2 top-2">
          <StatusPill tone="neutral" className="border-border bg-card/90">
            {item.extractor}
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

        <p
          className={
            item.description
              ? 'line-clamp-2 text-xs leading-relaxed text-muted-foreground'
              : 'line-clamp-2 text-xs leading-relaxed text-subtle-foreground'
          }
          title={item.description ?? undefined}
        >
          {item.description ? truncate(item.description, 130) : '这条档案暂时没有简介。'}
        </p>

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

        {item.localFiles.length > 0 ? (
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
  );
}
