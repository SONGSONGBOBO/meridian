import { memo, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  Copy,
  Ellipsis,
  Film,
  Play,
  RotateCcw,
  Star,
  Trash2,
} from 'lucide-react';
import { api } from '../../lib/api';
import { copyText } from '../../lib/utils';
import { Skeleton } from '../../components/ui/skeleton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import {
  RESUME_COMPLETE_RATIO,
  RESUME_MIN_SECONDS,
  resumeAt,
  type VideoItem,
  type WatchRecord,
} from './model.ts';
import {
  displayVideoTitle,
  folderLabel,
  isHistoryRecord,
  mediaTime,
  mediaVersion,
  validDuration,
  watchProgressRatio,
  type VideoShelfTab,
} from './VideoShelfUtils.ts';

interface VideoShelfCoverProps {
  src: string | null;
  title: string;
  variant?: 'card' | 'hero';
  className?: string;
  priority?: boolean;
  children?: ReactNode;
}

export function VideoShelfCover({
  src,
  title,
  variant = 'card',
  className,
  priority = false,
  children,
}: VideoShelfCoverProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const resolved = src?.trim() ? (failed ? null : src) : null;
  const classes = [
    'video-shelf-cover',
    `video-shelf-cover--${variant}`,
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes}>
      {resolved ? (
        <img
          src={resolved}
          alt=""
          loading={priority ? 'eager' : 'lazy'}
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          className="video-shelf-cover__image"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="video-shelf-cover__fallback" aria-hidden="true">
          <span className="video-shelf-cover__fallback-icon">
            <Film size={variant === 'hero' ? 24 : 18} />
          </span>
          <span className="video-shelf-cover__fallback-name">{title.trim() || '视频'}</span>
        </div>
      )}
      {children}
    </div>
  );
}

interface VideoShelfCardProps {
  item: VideoItem;
  record?: WatchRecord;
  tab: VideoShelfTab;
  onPlay: (item: VideoItem) => void;
  onPlayFromStart: (item: VideoItem) => void;
  onToggleFavorite: (item: VideoItem) => boolean | void;
  onRemoveRecord: (item: VideoItem) => void;
}

function VideoShelfCardImpl({
  item,
  record,
  tab,
  onPlay,
  onPlayFromStart,
  onToggleFavorite,
  onRemoveRecord,
}: VideoShelfCardProps) {
  const titleId = useId();
  const coverSrc = useMemo(() => {
    const base = api.files.thumbUrl(item.path);
    const version = mediaVersion(item);
    return version ? `${base}&v=${encodeURIComponent(version)}` : base;
  }, [item.path, item.size, item.modifiedAt]);
  const readableTitle = displayVideoTitle(item.title, item.path);
  const favorite = Boolean(record?.favorite);
  const localRecord = tab === 'favorites' || tab === 'history';
  const verifiedResume = record ? resumeAt(record, item) : 0;
  const position = verifiedResume;
  const duration = validDuration(
    item.duration,
    position > 0 ? record?.duration : undefined,
  );
  const progress = position > 0 ? watchProgressRatio(position, duration) : null;
  const durationLabel = duration ? mediaTime(duration) : '';

  let detail = '';
  if (localRecord) {
    if (!record || !isHistoryRecord(record)) {
      detail = '仅收藏';
    } else if (position < 1) {
      const completed =
        duration !== null && record.position >= duration * RESUME_COMPLETE_RATIO;
      detail =
        completed
          ? '已看完'
          : record.position < RESUME_MIN_SECONDS
            ? '已观看'
            : '进度已失效';
    } else {
      const time = mediaTime(position);
      const completed =
        duration !== null && position >= duration * RESUME_COMPLETE_RATIO;
      detail = completed ? '已看完' : time ? `看到 ${time}` : '仅收藏';
    }
  }

  const playLabel = [
    `播放 ${readableTitle}`,
    progress !== null && progress > 0 ? `已看 ${Math.round(progress * 100)}%` : null,
    favorite ? '已收藏' : null,
  ]
    .filter(Boolean)
    .join('，');

  async function handleCopyPath() {
    const copied = await copyText(item.path);
    if (copied) toast.success('已复制视频路径');
    else toast.error('无法复制路径');
  }

  return (
    <article className="video-shelf-card" aria-labelledby={titleId}>
      <div className="video-shelf-thumb-stage">
        <button
          type="button"
          className="video-shelf-thumb-play"
          onClick={() => onPlay(item)}
          aria-label={playLabel}
          title={item.path}
        >
          <VideoShelfCover src={coverSrc} title={readableTitle}>
            <span className="video-shelf-card__play" aria-hidden="true">
              <Play size={17} fill="currentColor" />
            </span>
          </VideoShelfCover>
          {durationLabel ? (
            <span className="video-shelf-card__duration" aria-hidden="true">
              {durationLabel}
            </span>
          ) : null}
          {progress !== null && progress > 0 ? (
            <span className="video-shelf-card__progress" aria-hidden="true">
              <span style={{ width: `${Math.round(progress * 100)}%` }} />
            </span>
          ) : null}
        </button>

        <div className="video-shelf-card__controls">
          <button
            type="button"
            className={favorite ? 'video-shelf-card__favorite is-favorite' : 'video-shelf-card__favorite'}
            aria-label={favorite ? `取消收藏 ${readableTitle}` : `收藏 ${readableTitle}`}
            aria-pressed={favorite}
            title={favorite ? '取消收藏' : '收藏'}
            onClick={() => {
              if (onToggleFavorite(item) === false) return;
              toast.success(favorite ? '已取消收藏' : '已收藏');
            }}
          >
            <Star size={14} fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="video-shelf-card__more"
                aria-label={`${readableTitle} 的更多操作`}
                title="更多操作"
              >
                <Ellipsis size={16} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-[18rem]">
              <DropdownMenuLabel className="py-2">
                <span
                  className="block truncate text-xs font-medium text-foreground"
                  title={item.path}
                >
                  {readableTitle}
                </span>
                <span
                  className="mt-0.5 line-clamp-2 block break-all text-[10px] font-normal leading-relaxed text-subtle-foreground"
                  title={item.path}
                >
                  {item.path}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => onPlayFromStart(item)}>
                <RotateCcw size={15} aria-hidden="true" />
                从头播放
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  if (onToggleFavorite(item) === false) return;
                  toast.success(favorite ? '已取消收藏' : '已收藏');
                }}
              >
                <Star size={15} fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />
                {favorite ? '取消收藏' : '收藏'}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleCopyPath()}>
                <Copy size={15} aria-hidden="true" />
                复制路径
              </DropdownMenuItem>
              {record && isHistoryRecord(record) ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger focus:bg-danger-soft focus:text-danger"
                    onSelect={() => onRemoveRecord(item)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    移出历史
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <button
        type="button"
        className="video-shelf-card__info"
        onClick={() => onPlay(item)}
        tabIndex={-1}
        aria-label={`播放 ${readableTitle}`}
      >
        <h3 id={titleId} className="video-shelf-card__title" title={item.path}>
          {readableTitle}
        </h3>
        <p className="video-shelf-card__path" title={item.path}>
          {folderLabel(item.path)}
          {detail ? <span> · {detail}</span> : null}
        </p>
      </button>
    </article>
  );
}

export const VideoShelfCard = memo(VideoShelfCardImpl);

export function VideoShelfSkeleton({ count = 8 }: { count?: number }) {
  return (
    <div className="video-shelf-grid" role="status" aria-label="正在加载视频">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="video-shelf-skeleton">
          <Skeleton className="aspect-video w-full rounded-lg" />
          <Skeleton className="mt-2.5 h-3.5 w-[86%]" />
          <Skeleton className="mt-2 h-2.5 w-1/2" />
        </div>
      ))}
    </div>
  );
}
