import type { Location } from 'react-router-dom';
import { baseName, extensionOf, kindFromName } from '../../lib/files.ts';
import type { FileEntry } from '../../lib/types.ts';
import type { VideoItem } from './model.ts';

export interface WatchLocationState {
  background?: Location;
  item?: VideoItem;
  queue?: VideoItem[];
  fromStart?: boolean;
  localId?: string;
}

export interface OpenVideoOptions {
  queue?: VideoItem[];
  fromStart?: boolean;
}

export const MAX_LOCAL_VIDEO_FILES = 300;
export const MAX_LOCAL_VIDEO_SESSIONS = 6;

const localVideoSessions = new Map<string, File[]>();
const NO_FILES: File[] = [];
let localVideoSequence = 0;

export function isVideoPath(path: string): boolean {
  if (typeof path !== 'string' || !path) return false;
  return kindFromName(baseName(path)) === 'video';
}

export function titleFromVideoPath(path: string): string {
  const name = baseName(path) || path;
  const extension = extensionOf(name);
  const stem = extension ? name.slice(0, -(extension.length + 1)) : name;
  return stem || '未命名视频';
}

export function isVideoFile(file: Pick<File, 'name'> & { type?: string }): boolean {
  return file.type?.toLowerCase().startsWith('video/') === true || kindFromName(file.name) === 'video';
}

export function videoItemFromFileEntry(
  entry: Pick<FileEntry, 'path' | 'size' | 'modifiedAt' | 'video'>,
): VideoItem | null {
  const path = entry.path;
  if (typeof path !== 'string' || !path) return null;
  const item: VideoItem = {
    path,
    title: entry.video?.title?.trim() || titleFromVideoPath(path),
  };
  if (typeof entry.size === 'number' && Number.isFinite(entry.size)) {
    item.size = entry.size;
  }
  if (typeof entry.modifiedAt === 'number' && Number.isFinite(entry.modifiedAt)) {
    item.modifiedAt = entry.modifiedAt;
  }
  if (
    typeof entry.video?.durationSecs === 'number' &&
    Number.isFinite(entry.video.durationSecs) &&
    entry.video.durationSecs > 0
  ) {
    item.duration = entry.video.durationSecs;
  }
  return item;
}

export function isWatchBackgroundLocation(value: unknown): value is Location {
  if (!value || typeof value !== 'object') return false;
  const location = value as Partial<Location>;
  return (
    typeof location.pathname === 'string' &&
    location.pathname.startsWith('/') &&
    location.pathname !== '/watch' &&
    typeof location.search === 'string' &&
    typeof location.hash === 'string' &&
    typeof location.key === 'string' &&
    'state' in location
  );
}

function stripNestedBackground(state: unknown): unknown {
  if (!state || typeof state !== 'object' || Array.isArray(state) || !('background' in state)) {
    return state;
  }
  const { background: _background, ...rest } = state as Record<string, unknown>;
  return rest;
}

export function backgroundForVideoOpen(
  location: Location,
): Location | undefined {
  if (location.pathname === '/watch') {
    const state =
      location.state && typeof location.state === 'object'
        ? (location.state as { background?: unknown })
        : null;
    return isWatchBackgroundLocation(state?.background) ? state.background : undefined;
  }
  const cleanState = stripNestedBackground(location.state);
  return cleanState === location.state ? location : { ...location, state: cleanState };
}

export function normalizeVideoQueue(
  item: VideoItem,
  queue: readonly VideoItem[] | undefined,
): VideoItem[] | undefined {
  if (!queue || queue.length === 0) return undefined;
  const seen = new Set<string>();
  const normalized: VideoItem[] = [];
  for (const candidate of queue) {
    const path = candidate?.path;
    if (typeof path !== 'string' || !path || seen.has(path)) continue;
    seen.add(path);
    normalized.push(candidate);
  }
  if (normalized.length === 0) return undefined;
  if (!seen.has(item.path)) normalized.unshift(item);
  return normalized;
}

export function watchPathUrl(path: string): string {
  if (!path) return '/watch';
  return `/watch?${new URLSearchParams({ path }).toString()}`;
}

export function watchLocalUrl(index: number): string {
  const safe = Number.isSafeInteger(index) && index >= 0 ? index : 0;
  return `/watch?local=${safe}`;
}

export function buildVideoWatchState(
  location: Location,
  item: VideoItem,
  options: OpenVideoOptions = {},
): WatchLocationState {
  const state: WatchLocationState = { item };
  const background = backgroundForVideoOpen(location);
  if (background) state.background = background;
  const queue = normalizeVideoQueue(item, options.queue);
  if (queue) state.queue = queue;
  if (typeof options.fromStart === 'boolean') state.fromStart = options.fromStart;
  return state;
}

export function filterLocalVideoFiles(files: readonly File[]): {
  files: File[];
  truncated: boolean;
} {
  const valid: File[] = [];
  for (const file of files) {
    if (!file || !isVideoFile(file)) continue;
    valid.push(file);
  }
  return {
    files: valid.slice(0, MAX_LOCAL_VIDEO_FILES),
    truncated: valid.length > MAX_LOCAL_VIDEO_FILES,
  };
}

export function registerLocalVideoFiles(files: readonly File[]): string | null {
  const selected = filterLocalVideoFiles(files).files;
  if (selected.length === 0) return null;
  let id = '';
  do {
    localVideoSequence += 1;
    id = `local-${localVideoSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  } while (localVideoSessions.has(id));
  while (localVideoSessions.size >= MAX_LOCAL_VIDEO_SESSIONS) {
    const oldest = localVideoSessions.keys().next().value;
    if (oldest === undefined) break;
    localVideoSessions.delete(oldest);
  }
  localVideoSessions.set(id, selected.slice());
  return id;
}

export function getLocalVideos(localId: string): File[] {
  if (typeof localId !== 'string' || !localId) return NO_FILES;
  const files = localVideoSessions.get(localId);
  if (!files) return NO_FILES;
  localVideoSessions.delete(localId);
  localVideoSessions.set(localId, files);
  return files;
}

export function releaseLocalVideos(localId: string): void {
  if (typeof localId === 'string' && localId) localVideoSessions.delete(localId);
}
