import { request, toQuery } from '../../lib/api';
import type { FileListing, LibraryResponse, LibraryScanProgress } from '../../lib/types';
import {
  DEFAULT_FOLDER_PAGE_SIZE,
  DEFAULT_VIDEO_PAGE_SIZE,
  MAX_FOLDER_PAGE_SIZE,
  MAX_VIDEO_PAGE_SIZE,
  folderPageFromListing,
  normalizeLimit,
  normalizeMediaInfo,
  normalizeOffset,
  pageFromLibraryResponse,
  type MediaInfo,
} from './dataModel';
import { isSafeLogicalPath, type VideoItem } from './model';

const EMPTY_SCAN: LibraryScanProgress = {
  runId: 0,
  revision: 0,
  contentRevision: 0,
  running: false,
  visited: 0,
  discovered: 0,
  indexed: 0,
  mediaFiles: 0,
  totalFiles: null,
  lastResult: null,
  error: null,
};

export async function listVideos(
  q: string,
  offset: number,
  limit: number,
  signal?: AbortSignal,
): Promise<{
  items: VideoItem[];
  nextOffset: number | null;
  scan: LibraryScanProgress;
  truncated: boolean;
}> {
  const query = typeof q === 'string' ? q.trim() : '';
  const pageOffset = normalizeOffset(offset);
  const pageLimit = normalizeLimit(limit, DEFAULT_VIDEO_PAGE_SIZE, MAX_VIDEO_PAGE_SIZE);
  const response = await request<LibraryResponse>(
    `/api/media/videos${toQuery({ q: query, limit: pageLimit, offset: pageOffset })}`,
    { signal },
  );
  if (!response || typeof response !== 'object') {
    throw new Error('视频列表响应无效');
  }
  const page = pageFromLibraryResponse(response, pageOffset);
  return {
    items: page.items,
    nextOffset: page.nextOffset,
    scan: response.scan ?? EMPTY_SCAN,
    truncated: response.truncated === true,
  };
}

export async function mediaInfo(
  path: string,
  signal?: AbortSignal,
): Promise<MediaInfo> {
  if (!isSafeLogicalPath(path)) throw new Error('无效的视频路径');
  const response = await request<unknown>(`/api/media/info${toQuery({ path })}`, { signal });
  return normalizeMediaInfo(response, path);
}

export async function folderVideos(
  path: string,
  options: {
    around?: string;
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<{ items: VideoItem[]; offset: number; total: number; index?: number }> {
  const folder = typeof path === 'string' ? path : '';
  if (folder && !isSafeLogicalPath(folder)) throw new Error('无效的文件夹路径');
  const aroundInput = options.around;
  const around =
    typeof aroundInput === 'string' && aroundInput.trim().length > 0 ? aroundInput : undefined;
  if (around && !isSafeLogicalPath(around)) throw new Error('无效的视频路径');

  const pageOffset = normalizeOffset(options.offset);
  const pageLimit = normalizeLimit(
    options.limit,
    DEFAULT_FOLDER_PAGE_SIZE,
    MAX_FOLDER_PAGE_SIZE,
  );
  const response = await request<FileListing>(
    `/api/media/folder${toQuery({
      path: folder,
      around,
      offset: pageOffset,
      limit: pageLimit,
    })}`,
    { signal: options.signal },
  );
  if (!response || typeof response !== 'object') {
    throw new Error('视频目录响应无效');
  }
  return folderPageFromListing(response, {
    around,
    offset: pageOffset,
    limit: pageLimit,
  });
}
