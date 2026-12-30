import type { FileSearchParams } from '../../lib/fileSearch.ts';
import type { FileEntry } from '../../lib/types.ts';
import { isSafeLogicalPath, type VideoItem } from './model.ts';
import { videoItemFromFileEntry } from './navigationState.ts';
import { logicalVideoPath } from './WatchUtils.ts';

export const INDEXED_VIDEO_LIMIT = 24;

export function indexedVideoSearchParams(query: string): FileSearchParams {
  return {
    engine: 'index',
    kind: 'video',
    global: true,
    q: query.trim(),
    limit: INDEXED_VIDEO_LIMIT,
  };
}

export function videosFromIndexedEntries(entries: readonly FileEntry[]): VideoItem[] {
  const result: VideoItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || entry.isDir) continue;
    if (entry.kind !== 'video') continue;
    if (!isSafeLogicalPath(entry.path) || !logicalVideoPath(entry.path)) continue;
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) continue;
    const item = videoItemFromFileEntry(entry);
    if (!item || seen.has(item.path)) continue;
    seen.add(item.path);
    result.push(item);
  }
  return result;
}
