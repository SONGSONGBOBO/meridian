import type { FileEntry, FileListing, LibraryResponse } from '../../lib/types';
import {
  isSafeLogicalPath,
  isTrustedModifiedAt,
  isTrustedSize,
  isVideoPath,
  titleFor,
  videosFromLibrary,
  type VideoItem,
} from './model.ts';

export const DEFAULT_VIDEO_PAGE_SIZE = 24;
export const DEFAULT_FOLDER_PAGE_SIZE = 60;
export const MAX_VIDEO_PAGE_SIZE = 100;
export const MAX_FOLDER_PAGE_SIZE = 200;

export type MediaInfo = {
  path: string;
  size: number;
  modifiedAt: number;
  subtitles: string[];
};

export type LibraryVideoPage = {
  items: VideoItem[];
  nextOffset: number | null;
};

export type FolderVideoPage = {
  items: VideoItem[];
  offset: number;
  total: number;
  index?: number;
};

const MAX_TIMESTAMP = 8_640_000_000_000_000;

export function normalizeOffset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function normalizeLimit(
  value: unknown,
  fallback: number,
  max = MAX_VIDEO_PAGE_SIZE,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(value)));
}

export function pageFromLibraryResponse(
  response: Pick<LibraryResponse, 'items' | 'total'> | null | undefined,
  offset: number,
): LibraryVideoPage {
  if (!response || typeof response !== 'object') return { items: [], nextOffset: null };
  const rawItems = Array.isArray(response.items) ? response.items : [];
  const items = videosFromLibrary(rawItems);
  const pageOffset = normalizeOffset(offset);
  const total =
    typeof response.total === 'number' && Number.isFinite(response.total) && response.total > 0
      ? Math.trunc(response.total)
      : 0;
  const next = pageOffset + rawItems.length;
  return {
    items,
    nextOffset: rawItems.length > 0 && next < total ? next : null,
  };
}

export function videoFromFileEntry(entry: FileEntry | null | undefined): VideoItem | null {
  if (!entry || typeof entry !== 'object' || entry.isDir === true) return null;
  const path = typeof entry.path === 'string' ? entry.path : '';
  if (!isSafeLogicalPath(path) || !isVideoPath(path) || !isTrustedSize(entry.size)) return null;
  if (typeof entry.kind === 'string' && entry.kind && entry.kind.toLowerCase() !== 'video') {
    return null;
  }

  const video: VideoItem = {
    path,
    title: titleFor(path),
    size: entry.size,
  };
  if (isTrustedModifiedAt(entry.modifiedAt)) video.modifiedAt = entry.modifiedAt;
  const duration = entry.video?.durationSecs;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    video.duration = duration;
  }
  return video;
}

export function folderPageFromListing(
  listing: Pick<FileListing, 'entries' | 'matched' | 'previewIndex'> | null | undefined,
  options: { around?: string; offset?: number; limit?: number } = {},
): FolderVideoPage {
  const entries = Array.isArray(listing?.entries) ? listing.entries : [];
  const seen = new Set<string>();
  const items: VideoItem[] = [];
  for (const entry of entries) {
    const video = videoFromFileEntry(entry);
    if (!video || seen.has(video.path)) continue;
    seen.add(video.path);
    items.push(video);
  }

  const total =
    typeof listing?.matched === 'number' && Number.isFinite(listing.matched)
      ? Math.max(0, Math.floor(listing.matched))
      : items.length;
  const limit = normalizeLimit(
    options.limit,
    DEFAULT_FOLDER_PAGE_SIZE,
    MAX_FOLDER_PAGE_SIZE,
  );
  const requestedOffset = normalizeOffset(options.offset);
  const hasAround = typeof options.around === 'string' && options.around.trim().length > 0;
  const preview = listing?.previewIndex;
  const index =
    hasAround && typeof preview === 'number' && Number.isFinite(preview) && preview >= 0
      ? Math.floor(preview)
      : undefined;
  const pageOffset = index !== undefined ? Math.floor(index / limit) * limit : requestedOffset;

  const result: FolderVideoPage = { items, offset: pageOffset, total };
  if (index !== undefined) result.index = index;
  return result;
}

export function normalizeMediaInfo(raw: unknown, requestedPath: string): MediaInfo {
  if (!isSafeLogicalPath(requestedPath)) throw new Error('无效的视频路径');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('媒体信息响应无效');
  }

  const data = raw as Record<string, unknown>;
  if (
    typeof data.size !== 'number' ||
    !Number.isSafeInteger(data.size) ||
    data.size < 0
  ) {
    throw new Error('媒体信息响应无效');
  }
  if (!Array.isArray(data.subtitles)) throw new Error('媒体信息响应无效');

  const modifiedAt =
    typeof data.modifiedAt === 'number' &&
    Number.isFinite(data.modifiedAt) &&
    data.modifiedAt > 0 &&
    data.modifiedAt <= MAX_TIMESTAMP
      ? data.modifiedAt
      : 0;
  const subtitles: string[] = [];
  const seen = new Set<string>();
  for (const item of data.subtitles) {
    if (typeof item !== 'string' || !isSafeLogicalPath(item) || seen.has(item)) continue;
    seen.add(item);
    subtitles.push(item);
  }
  const path =
    typeof data.path === 'string' && isSafeLogicalPath(data.path) ? data.path : requestedPath;

  return { path, size: data.size, modifiedAt, subtitles };
}
