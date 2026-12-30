import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parentRel } from '../../lib/files.ts';
import { folderVideos } from './data';
import type { VideoItem } from './model';
import {
  WATCH_QUEUE_PAGE_SIZE,
  adjacentQueueMove,
  isAbortError,
  resolveAdjacentPage,
  sanitizeVideoQueue,
  watchErrorMessage,
} from './WatchUtils';

export type WatchQueueMode = 'folder' | 'provided' | 'local';

export interface UsePlayerQueueOptions {
  mode: WatchQueueMode;
  currentPath?: string;
  currentItem?: VideoItem | null;
  provided?: readonly VideoItem[] | null;
  localItems?: readonly VideoItem[];
  localIndex?: number | null;
}

export interface PlayerQueueController {
  mode: WatchQueueMode;
  items: VideoItem[];
  index: number;
  offset: number;
  total: number;
  loading: boolean;
  error: string | null;
  hasPrev: boolean;
  hasNext: boolean;
  windowed: boolean;
  goAdjacent: (direction: -1 | 1) => Promise<VideoItem | null>;
  retry: () => void;
}

interface FolderWindowState {
  parent: string;
  items: VideoItem[];
  index: number;
  offset: number;
  total: number;
  loading: boolean;
  error: string | null;
  ready: boolean;
}

function safeTotal(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

export function usePlayerQueue({
  mode,
  currentPath,
  currentItem,
  provided,
  localItems,
  localIndex,
}: UsePlayerQueueOptions): PlayerQueueController {
  const parent = currentPath ? parentRel(currentPath) : '';
  const providedItems = useMemo(
    () => (mode === 'provided' ? sanitizeVideoQueue(provided ?? [], currentItem) : []),
    [mode, provided, currentItem],
  );
  const local: VideoItem[] = mode === 'local' ? [...(localItems ?? [])] : [];

  const [folder, setFolder] = useState<FolderWindowState>(() => ({
    parent,
    items: currentItem ? [currentItem] : [],
    index: currentItem ? 0 : -1,
    offset: 0,
    total: currentItem ? 1 : 0,
    loading: mode === 'folder' && Boolean(currentPath),
    error: null,
    ready: false,
  }));

  const folderRef = useRef(folder);
  const currentItemRef = useRef(currentItem ?? null);
  const parentRef = useRef(parent);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(folder.loading);
  const [retryToken, setRetryToken] = useState(0);
  currentItemRef.current = currentItem ?? null;
  parentRef.current = parent;

  const commitFolder = useCallback((next: FolderWindowState) => {
    folderRef.current = next;
    loadingRef.current = next.loading;
    setFolder(next);
  }, []);

  useEffect(() => {
    requestIdRef.current += 1;
    abortRef.current?.abort();
    const requestId = requestIdRef.current;
    if (mode !== 'folder' || !currentPath) {
      loadingRef.current = false;
      return () => {
        requestIdRef.current += 1;
        abortRef.current?.abort();
      };
    }
    const snapshot = folderRef.current;
    if (snapshot.parent === parent && snapshot.ready && snapshot.items.length > 0) {
      const found = snapshot.items.findIndex((item) => item.path === currentPath);
      if (found >= 0) {
        if (snapshot.index !== found || snapshot.error || snapshot.loading) {
          commitFolder({ ...snapshot, index: found, loading: false, error: null });
        }
        return () => {
          requestIdRef.current += 1;
          abortRef.current?.abort();
        };
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    const fallback = currentItemRef.current ? [currentItemRef.current] : [];
    commitFolder({
      parent,
      items: fallback,
      index: fallback.length ? 0 : -1,
      offset: 0,
      total: fallback.length,
      loading: true,
      error: null,
      ready: false,
    });

    void folderVideos(parent, {
      around: currentPath,
      limit: WATCH_QUEUE_PAGE_SIZE,
      signal: controller.signal,
    })
      .then((response) => {
        if (requestId !== requestIdRef.current || controller.signal.aborted) return;
        const items = sanitizeVideoQueue(response.items, currentItemRef.current);
        const found = items.findIndex((item) => item.path === currentPath);
        const offset =
          Number.isInteger(response.offset) && response.offset >= 0 ? response.offset : 0;
        if (found < 0) {
          commitFolder({
            parent,
            items: fallback,
            index: fallback.length ? 0 : -1,
            offset: 0,
            total: fallback.length,
            loading: false,
            error: '当前视频不在目录队列中，仍可单独播放。',
            ready: true,
          });
          return;
        }
        commitFolder({
          parent,
          items,
          index: found,
          offset,
          total: Math.max(safeTotal(response.total, offset + items.length), offset + items.length),
          loading: false,
          error: null,
          ready: true,
        });
      })
      .catch((error) => {
        if (
          requestId !== requestIdRef.current ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        commitFolder({
          parent,
          items: fallback,
          index: fallback.length ? 0 : -1,
          offset: 0,
          total: fallback.length,
          loading: false,
          error: `${watchErrorMessage(error, '目录队列加载失败。')} 仍可单独播放当前视频。`,
          ready: true,
        });
      });

    return () => {
      requestIdRef.current += 1;
      abortRef.current?.abort();
    };
  }, [mode, currentPath, parent, retryToken, commitFolder]);

  let items: VideoItem[];
  let index = -1;
  let offset = 0;
  let total = 0;
  let loading = false;
  let error: string | null = null;

  if (mode === 'local') {
    items = local;
    index =
      typeof localIndex === 'number' && localIndex >= 0 && localIndex < items.length
        ? localIndex
        : -1;
    total = items.length;
  } else if (mode === 'provided') {
    items = providedItems;
    index = currentPath ? items.findIndex((item) => item.path === currentPath) : -1;
    total = items.length;
  } else if (folder.parent === parent) {
    items = folder.items;
    index = folder.index;
    offset = folder.offset;
    total = folder.total;
    loading = folder.loading;
    error = folder.error;
    const currentIndex = currentPath
      ? items.findIndex((item) => item.path === currentPath)
      : -1;
    if (currentIndex >= 0) index = currentIndex;
  } else {
    items = currentItem ? [currentItem] : [];
    index = items.length ? 0 : -1;
    total = items.length;
    loading = Boolean(currentPath);
  }

  const prevMove =
    mode === 'folder'
      ? adjacentQueueMove(index, items.length, offset, total, -1)
      : adjacentQueueMove(index, items.length, 0, items.length, -1);
  const nextMove =
    mode === 'folder'
      ? adjacentQueueMove(index, items.length, offset, total, 1)
      : adjacentQueueMove(index, items.length, 0, items.length, 1);

  const viewRef = useRef({ mode, items, index, offset, total });
  viewRef.current = { mode, items, index, offset, total };

  const goAdjacent = useCallback(
    async (direction: -1 | 1): Promise<VideoItem | null> => {
      const view = viewRef.current;
      if (view.mode !== 'folder') {
        const move = adjacentQueueMove(
          view.index,
          view.items.length,
          0,
          view.items.length,
          direction,
        );
        return move.kind === 'in-window' ? view.items[move.index] ?? null : null;
      }
      if (loadingRef.current) return null;
      const state = folderRef.current;
      const move = adjacentQueueMove(
        state.index,
        state.items.length,
        state.offset,
        state.total,
        direction,
      );
      if (move.kind === 'none') return null;
      if (move.kind === 'in-window') return state.items[move.index] ?? null;

      requestIdRef.current += 1;
      const requestId = requestIdRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      commitFolder({ ...state, loading: true, error: null });
      try {
        const boundaryOffset = direction < 0 ? state.offset : move.offset;
        const response = await folderVideos(parentRef.current, {
          offset: move.offset,
          limit: move.limit,
          signal: controller.signal,
        });
        if (requestId !== requestIdRef.current || controller.signal.aborted) return null;
        const cleaned = sanitizeVideoQueue(response.items, currentItemRef.current);
        const resolved = resolveAdjacentPage(direction, boundaryOffset, {
          offset: response.offset,
          items: cleaned,
        });
        if (!resolved || !cleaned[resolved.index]) {
          commitFolder({
            ...state,
            loading: false,
            error: '目录队列已变化，已停止翻页以避免跳过视频。请重试。',
          });
          return null;
        }
        const target = cleaned[resolved.index];
        commitFolder({
          parent: parentRef.current,
          items: cleaned,
          index: resolved.index,
          offset: resolved.offset,
          total: Math.max(
            safeTotal(response.total, resolved.offset + cleaned.length),
            resolved.offset + cleaned.length,
          ),
          loading: false,
          error: null,
          ready: true,
        });
        return target;
      } catch (caught) {
        if (
          requestId !== requestIdRef.current ||
          controller.signal.aborted ||
          isAbortError(caught)
        ) {
          return null;
        }
        commitFolder({
          ...state,
          loading: false,
          error: `${watchErrorMessage(caught, '目录队列加载失败。')} 请重试。`,
        });
        return null;
      }
    },
    [commitFolder],
  );

  const retry = useCallback(() => {
    requestIdRef.current += 1;
    abortRef.current?.abort();
    const next = { ...folderRef.current, ready: false, error: null };
    folderRef.current = next;
    loadingRef.current = next.loading;
    setFolder(next);
    setRetryToken((value) => value + 1);
  }, []);

  return {
    mode,
    items,
    index,
    offset,
    total,
    loading,
    error,
    hasPrev: prevMove.kind !== 'none',
    hasNext: nextMove.kind !== 'none',
    windowed: mode === 'folder' && total > items.length,
    goAdjacent,
    retry,
  };
}
