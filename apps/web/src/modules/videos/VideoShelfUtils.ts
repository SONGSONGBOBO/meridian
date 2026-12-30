import type { LibraryScanProgress } from '../../lib/types';
import {
  savedPosition,
  titleFor,
  type VideoItem,
  type WatchRecord,
} from './model.ts';

export type VideoShelfTab = 'home' | 'all' | 'favorites' | 'history';

export const VIDEO_SHELF_PAGE_SIZE = 24;
export const VIDEO_SHELF_RECENT_LIMIT = 12;
export const VIDEO_SHELF_SEARCH_DELAY = 300;
export const VIDEO_SCAN_LIST_REFRESH_MS = 10_000;

export function emptyLibraryDescription(showSourceSettings: boolean): string {
  return showSourceSettings
    ? '选择媒体来源收录视频，或直接打开本机文件。本机文件不会上传。'
    : '可直接打开本机文件播放。本机文件不会上传。';
}

const VIDEO_FILE_EXTENSION =
  /\.(?:mp4|m4v|mov|mkv|webm|avi|flv|wmv|ts|m2ts|mpg|mpeg|3gp|ogv)$/i;

export function mediaTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function validDuration(...values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (value !== null && value !== undefined && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

export function displayVideoTitle(title: string, path: string): string {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (!clean) return titleFor(path);
  if (clean === path.trim()) return titleFor(path);
  const readable = clean.replace(VIDEO_FILE_EXTENSION, '').trim();
  return readable || clean;
}

export function watchProgressRatio(
  position: number | null | undefined,
  duration: number | null | undefined,
): number | null {
  if (
    position === null ||
    position === undefined ||
    !Number.isFinite(position) ||
    position < 0 ||
    duration === null ||
    duration === undefined ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return null;
  }
  return Math.min(1, Math.max(0, position / duration));
}

export function isHistoryRecord(record: WatchRecord): boolean {
  return Number.isFinite(record.updatedAt) && record.updatedAt > 0;
}

export function isUnfinishedRecord(record: WatchRecord): boolean {
  return savedPosition(record.position, record.duration) > 0;
}

export function favoriteRecords(records: readonly WatchRecord[]): WatchRecord[] {
  return records.filter((record) => record.favorite);
}

export function historyRecords(records: readonly WatchRecord[]): WatchRecord[] {
  return records.filter(isHistoryRecord);
}

export function filterWatchRecords(
  records: readonly WatchRecord[],
  query: string,
): WatchRecord[] {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...records];
  return records.filter((record) => {
    const haystack = `${record.title}\n${record.path}`.toLocaleLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function localPage<T>(
  items: readonly T[],
  requestedPage: number,
  pageSize: number = VIDEO_SHELF_PAGE_SIZE,
) {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const numericPage = Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 0;
  const page = Math.min(pages - 1, Math.max(0, numericPage));
  const offset = page * size;
  return {
    items: items.slice(offset, offset + size),
    page,
    pages,
    offset,
    total,
  };
}

export function advanceServerPage(
  offsets: readonly number[],
  targetPage: number,
  nextOffset: number | null,
): number[] | null {
  if (nextOffset === null || !Number.isFinite(nextOffset) || nextOffset < 0 || targetPage < 1) {
    return null;
  }
  return [...offsets.slice(0, targetPage), nextOffset];
}

export function folderLabel(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  if (!normalized) return '共享根目录';
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return '共享根目录';
  if (slash === 0) return '/';
  return normalized.slice(0, slash);
}

export function mediaVersion(item: Pick<VideoItem, 'size' | 'modifiedAt'>): string {
  if (item.size === undefined && item.modifiedAt === undefined) return '';
  return `${item.size ?? ''}:${item.modifiedAt ?? ''}`;
}

export function scanPercent(scan: LibraryScanProgress | null | undefined): number | null {
  if (!scan || scan.error) return null;
  if (!scan.running) return scan.lastResult ? 100 : null;
  if (!scan.totalFiles || scan.totalFiles <= 0 || !Number.isFinite(scan.indexed)) return null;
  return Math.min(99, Math.max(0, Math.floor((scan.indexed / scan.totalFiles) * 100)));
}

export function scanListRefreshDelay({
  active,
  running,
  needsRefresh,
  elapsedMs,
}: {
  active: boolean;
  running: boolean;
  needsRefresh: boolean;
  elapsedMs: number;
}): number | null {
  if (!active || !needsRefresh) return null;
  if (!running) return 0;
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  return Math.max(0, VIDEO_SCAN_LIST_REFRESH_MS - elapsed);
}

export function shouldLoadHeroInfo({
  tab,
  searchActive,
  query,
  backgroundActive,
  documentVisible,
  hasCandidate,
}: {
  tab: VideoShelfTab;
  searchActive: boolean;
  query: string;
  backgroundActive: boolean;
  documentVisible: boolean;
  hasCandidate: boolean;
}): boolean {
  return (
    tab === 'home' &&
    !searchActive &&
    !query.trim() &&
    backgroundActive &&
    documentVisible &&
    hasCandidate
  );
}
