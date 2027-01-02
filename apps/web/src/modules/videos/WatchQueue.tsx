import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  LoaderCircle,
  LocateFixed,
  RefreshCw,
  X,
} from 'lucide-react';
import { parentRel } from '../../lib/files.ts';
import { api } from '../../lib/api';
import { formatDuration } from '../../lib/utils';
import { folderVideos } from './data';
import type { VideoItem } from './model';
import type { WatchQueueMode } from './usePlayerQueue';
import {
  WATCH_QUEUE_PAGE_SIZE,
  queuePageRange,
  queuePageRequest,
  watchErrorMessage,
} from './WatchUtils';

export interface WatchQueueProps {
  open: boolean;
  mode: WatchQueueMode;
  workspaceId?: string;
  items: VideoItem[];
  currentPath?: string;
  currentOrdinal?: number;
  offset: number;
  total: number;
  loading: boolean;
  error: string | null;
  windowed: boolean;
  onSelect: (item: VideoItem, index: number) => void;
  onClose: () => void;
  onRetry: () => void;
}

const QueueThumb = memo(function QueueThumb({
  item,
  local,
  rootRef,
}: {
  item: VideoItem;
  local: boolean;
  rootRef: RefObject<HTMLOListElement | null>;
}) {
  const frameRef = useRef<HTMLSpanElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (local || failed || shouldLoad) return;
    const target = frameRef.current;
    if (!target) return;
    if (typeof IntersectionObserver === 'undefined') {
      setShouldLoad(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      {
        root: rootRef.current,
        rootMargin: '120px 0px',
        threshold: 0.01,
      },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [failed, local, rootRef, shouldLoad]);

  const showImage = !local && !failed && shouldLoad;
  return (
    <span ref={frameRef} className="watch-queue-thumb" aria-hidden="true">
      <Film size={18} />
      {showImage ? (
        <img
          src={api.files.thumbUrl(item.path)}
          alt=""
          decoding="async"
          fetchPriority="low"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : null}
    </span>
  );
});

const QueueRow = memo(function QueueRow({
  item,
  index,
  ordinal,
  active,
  local,
  rootRef,
  onSelect,
}: {
  item: VideoItem;
  index: number;
  ordinal: number;
  active: boolean;
  local: boolean;
  rootRef: RefObject<HTMLOListElement | null>;
  onSelect: (item: VideoItem, index: number) => void;
}) {
  const duration = formatDuration(item.duration, '');
  return (
    <li>
      <button
        type="button"
        className={`watch-queue-row${active ? ' is-active' : ''}`}
        onClick={() => onSelect(item, index)}
        aria-current={active ? 'true' : undefined}
        title={item.title}
      >
        <QueueThumb item={item} local={local} rootRef={rootRef} />
        <span className="watch-queue-info">
          <span className="watch-queue-title">{item.title}</span>
          <span className="watch-queue-meta">
            <span className="watch-queue-number">#{ordinal}</span>
            {active ? ' · 播放中' : duration ? ` · ${duration}` : ''}
          </span>
        </span>
      </button>
    </li>
  );
});

function OpenWatchQueue({
  mode,
  workspaceId,
  items,
  currentPath,
  currentOrdinal,
  offset,
  total,
  loading,
  error,
  windowed,
  onSelect,
  onClose,
  onRetry,
}: Omit<WatchQueueProps, 'open'>) {
  const listRef = useRef<HTMLOListElement>(null);
  const [browse, setBrowse] = useState<{
    path?: string;
    workspaceId?: string;
    offset: number;
  } | null>(null);
  const isFolder = mode === 'folder';
  const parent = isFolder && currentPath ? parentRel(currentPath) : '';
  const browseOffset =
    isFolder &&
    browse &&
    browse.path === currentPath &&
    browse.workspaceId === workspaceId
      ? browse.offset
      : null;

  const pageQuery = useQuery({
    queryKey: ['watch-queue', workspaceId ?? '', parent, browseOffset],
    queryFn: async ({ signal }) => {
      const response = await folderVideos(parent, {
        offset: browseOffset ?? 0,
        limit: WATCH_QUEUE_PAGE_SIZE,
        signal,
      });
      if (response.items.length === 0 && response.total > 0) {
        const lastOffset =
          Math.floor((response.total - 1) / WATCH_QUEUE_PAGE_SIZE) *
          WATCH_QUEUE_PAGE_SIZE;
        if (lastOffset !== browseOffset) {
          return folderVideos(parent, {
            offset: lastOffset,
            limit: WATCH_QUEUE_PAGE_SIZE,
            signal,
          });
        }
      }
      return response;
    },
    enabled: isFolder && browseOffset !== null,
    gcTime: 0,
    retry: false,
    placeholderData: (previous, previousQuery) =>
      previous &&
      previousQuery?.queryKey[0] === 'watch-queue' &&
      previousQuery.queryKey[1] === (workspaceId ?? '') &&
      previousQuery.queryKey[2] === parent
        ? previous
        : undefined,
  });

  const page = browseOffset === null ? null : pageQuery.data;
  const displayItems = page?.items ?? items;
  const displayOffset = page?.offset ?? offset;
  const displayTotal = page?.total ?? total;
  const busy = isFolder
    ? browseOffset === null
      ? loading
      : pageQuery.isFetching
    : loading;
  const pageError =
    isFolder && browseOffset !== null && pageQuery.isError
      ? `${watchErrorMessage(pageQuery.error, '目录翻页加载失败。')} 请重试。`
      : null;
  const showingCurrent =
    Boolean(currentPath) &&
    displayItems.some((item) => item.path === currentPath);
  const playbackReady =
    isFolder &&
    !loading &&
    !error &&
    Boolean(currentPath) &&
    items.some((item) => item.path === currentPath);
  const canReturn = isFolder && !showingCurrent && playbackReady;
  const range = queuePageRange(
    displayOffset,
    displayItems.length,
    displayTotal,
  );
  const positionLabel = range
    ? range.start === range.end
      ? `第 ${range.start} 个 · 共 ${range.total} 个`
      : `第 ${range.start}–${range.end} 个 · 共 ${range.total} 个`
    : displayTotal > 0
      ? `共 ${displayTotal} 个`
      : '暂无视频';
  const canPage = isFolder && range !== null && range.pages > 1;
  const local = mode === 'local';
  const showReturn = isFolder && !showingCurrent && canReturn;
  const showFolderNotice =
    isFolder &&
    !busy &&
    (windowed || (!showingCurrent && displayItems.length > 0));

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeRow = list.querySelector<HTMLElement>(
      '.watch-queue-row[aria-current="true"]',
    );
    if (!activeRow) {
      list.scrollTop = 0;
      return;
    }
    const listRect = list.getBoundingClientRect();
    const rowRect = activeRow.getBoundingClientRect();
    const margin = 8;
    if (rowRect.top < listRect.top + margin) {
      list.scrollTop -= listRect.top + margin - rowRect.top;
    } else if (rowRect.bottom > listRect.bottom - margin) {
      list.scrollTop += rowRect.bottom - (listRect.bottom - margin);
    }
  }, [currentOrdinal, currentPath, displayItems, displayOffset]);

  const goPage = (direction: -1 | 1) => {
    if (!isFolder) return;
    const request = queuePageRequest(
      parent,
      displayOffset,
      displayTotal,
      direction,
    );
    if (!request) return;
    if (request.offset === browseOffset) {
      void pageQuery.refetch();
      return;
    }
    setBrowse({
      path: currentPath,
      workspaceId,
      offset: request.offset,
    });
  };

  const returnToCurrent = () => setBrowse(null);

  return (
    <aside id="watch-queue-panel" className="watch-queue" aria-label="播放队列">
      <div className="watch-queue-head">
        <div className="watch-queue-heading">
          <h2>播放队列</h2>
          <p>{positionLabel}</p>
        </div>
        <button
          type="button"
          className="watch-queue-close"
          onClick={onClose}
          aria-label="收起播放队列"
          title="收起播放队列"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      {busy ? (
        <div className="watch-queue-notice" role="status">
          <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
          <span>{browseOffset !== null ? '正在翻页…' : '正在加载队列…'}</span>
          {showReturn ? (
            <button
              type="button"
              className="watch-queue-return"
              onClick={returnToCurrent}
              title="回到正在播放项"
            >
              <LocateFixed size={13} aria-hidden="true" />
              回到正在播放
            </button>
          ) : null}
        </div>
      ) : showFolderNotice ? (
        <div className="watch-queue-notice">
          {showingCurrent ? (
            <span>长目录按页浏览 · 翻页不改变播放</span>
          ) : (
            <>
              <span>
                {typeof currentOrdinal === 'number' && currentOrdinal > 0
                  ? `正在播放第 ${currentOrdinal} 个`
                  : '正在播放当前视频'}
              </span>
              {showReturn ? (
                <button
                  type="button"
                  className="watch-queue-return"
                  onClick={returnToCurrent}
                  title="回到正在播放项"
                >
                  <LocateFixed size={13} aria-hidden="true" />
                  回到正在播放
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {error ? (
        <div className="watch-queue-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={onRetry} disabled={loading}>
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      ) : null}

      {pageError ? (
        <div className="watch-queue-error" role="alert">
          <span>{pageError}</span>
          <button
            type="button"
            onClick={() => void pageQuery.refetch()}
            disabled={pageQuery.isFetching}
          >
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      ) : null}

      {displayItems.length > 0 ? (
        <ol
          ref={listRef}
          className={`watch-queue-list${canPage ? ' has-pager' : ''}`}
          aria-busy={busy || undefined}
        >
          {displayItems.map((item, index) => (
            <QueueRow
              key={item.path}
              item={item}
              index={index}
              ordinal={displayOffset + index + 1}
              active={item.path === currentPath}
              local={local}
              rootRef={listRef}
              onSelect={onSelect}
            />
          ))}
        </ol>
      ) : !busy ? (
        <div className="watch-queue-empty">播放队列为空</div>
      ) : null}

      {canPage && range ? (
        <div className="watch-queue-pager" role="group" aria-label="播放队列翻页">
          <button
            type="button"
            className="watch-control-button watch-queue-page-button"
            onClick={() => goPage(-1)}
            disabled={!range.hasPrevPage || busy}
            aria-label="上一页"
            title="上一页"
          >
            <ChevronLeft size={17} aria-hidden="true" />
            <span>上一页</span>
          </button>
          <span className="watch-queue-page-status" aria-live="polite">
            第 {range.page} / {range.pages} 页
          </span>
          <button
            type="button"
            className="watch-control-button watch-queue-page-button"
            onClick={() => goPage(1)}
            disabled={!range.hasNextPage || busy}
            aria-label="下一页"
            title="下一页"
          >
            <span>下一页</span>
            <ChevronRight size={17} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </aside>
  );
}

export const WatchQueue = memo(function WatchQueue({
  open,
  ...props
}: WatchQueueProps) {
  if (!open) return null;
  return <OpenWatchQueue {...props} />;
});
