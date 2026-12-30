import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { Film, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { api } from '../../lib/api';
import { formatDuration } from '../../lib/utils';
import type { VideoItem } from './model';
import type { WatchQueueMode } from './usePlayerQueue';

export interface WatchQueueProps {
  open: boolean;
  mode: WatchQueueMode;
  items: VideoItem[];
  currentPath?: string;
  currentOrdinal?: number;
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
  active,
  local,
  rootRef,
  onSelect,
}: {
  item: VideoItem;
  index: number;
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
          {active || duration ? (
            <span className="watch-queue-meta">{active ? '播放中' : duration}</span>
          ) : null}
        </span>
      </button>
    </li>
  );
});

export const WatchQueue = memo(function WatchQueue({
  open,
  mode,
  items,
  currentPath,
  currentOrdinal,
  total,
  loading,
  error,
  windowed,
  onSelect,
  onClose,
  onRetry,
}: WatchQueueProps) {
  const listRef = useRef<HTMLOListElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    const activeRow = list.querySelector<HTMLElement>(
      '.watch-queue-row[aria-current="true"]',
    );
    if (!activeRow) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = activeRow.getBoundingClientRect();
    const margin = 8;
    if (rowRect.top < listRect.top + margin) {
      list.scrollTop -= listRect.top + margin - rowRect.top;
    } else if (rowRect.bottom > listRect.bottom - margin) {
      list.scrollTop += rowRect.bottom - (listRect.bottom - margin);
    }
  }, [currentOrdinal, currentPath, items, open]);

  if (!open) return null;
  const positionLabel =
    typeof currentOrdinal === 'number' && currentOrdinal > 0 && total > 0
      ? `第 ${currentOrdinal} / ${total} 个`
      : total > 0
        ? `共 ${total} 个`
        : '暂无视频';
  const local = mode === 'local';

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

      {loading && !error ? (
        <div className="watch-queue-notice" role="status">
          <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
          正在加载队列…
        </div>
      ) : windowed ? (
        <div className="watch-queue-notice">
          长目录仅加载当前位置附近的 {items.length} 个视频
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

      {items.length > 0 ? (
        <ol ref={listRef} className="watch-queue-list">
          {items.map((item, index) => (
            <QueueRow
              key={item.path}
              item={item}
              index={index}
              active={item.path === currentPath}
              local={local}
              rootRef={listRef}
              onSelect={onSelect}
            />
          ))}
        </ol>
      ) : (
        <div className="watch-queue-empty">播放队列为空</div>
      )}
    </aside>
  );
});
