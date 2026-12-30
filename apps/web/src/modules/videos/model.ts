import { kindFromName } from '../../lib/files.ts';
import type { LibraryItem } from '../../lib/types';

export type VideoItem = {
  path: string;
  title: string;
  size?: number;
  modifiedAt?: number;
  duration?: number;
};

export type WatchRecord = VideoItem & {
  position: number;
  duration: number;
  updatedAt: number;
  favorite: boolean;
};

export const RESUME_MIN_SECONDS = 5;
export const RESUME_COMPLETE_RATIO = 0.97;

const MAX_LOGICAL_PATH_LENGTH = 4096;
const MAX_TIMESTAMP = 8_640_000_000_000_000;

export function isTrustedSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isTrustedModifiedAt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_TIMESTAMP
  );
}

export function isSafeLogicalPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value.trim() || value.length > MAX_LOGICAL_PATH_LENGTH) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (/^(?:https?|file|blob|data):/i.test(value)) return false;
  if (/[?&](?:token|access_token|secret)=/i.test(value)) return false;
  if (value.startsWith('/api/') && value.includes('?')) return false;
  return true;
}

export function isVideoPath(path: string): boolean {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (!trimmed || /[\\/]$/.test(trimmed)) return false;
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
  return kindFromName(name) === 'video';
}

export function titleFor(path: string): string {
  if (typeof path !== 'string') return '未命名视频';
  const trimmed = path.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '未命名视频';
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
  if (!name) return '未命名视频';
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return stem.trim() || name.trim() || '未命名视频';
}

export function videosFromLibrary(items: LibraryItem[]): VideoItem[] {
  if (!Array.isArray(items)) return [];
  const result: VideoItem[] = [];
  const seen = new Set<string>();

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem;
    const category = typeof item.category === 'string' ? item.category.trim().toLowerCase() : '';
    if (category && category !== 'video') continue;

    const localFiles = Array.isArray(item.localFiles) ? item.localFiles : [];
    const validFiles: Array<{ path: string; size: number; modifiedAt?: number }> = [];

    for (const file of localFiles) {
      if (!file || typeof file !== 'object' || file.exists !== true) continue;
      const path = typeof file.fileRel === 'string' ? file.fileRel : '';
      if (
        !isSafeLogicalPath(path) ||
        !isVideoPath(path) ||
        seen.has(path) ||
        !isTrustedSize(file.size)
      ) {
        continue;
      }
      const modifiedAt = isTrustedModifiedAt(file.modifiedAt)
        ? file.modifiedAt
        : item.origin === 'file' && isTrustedModifiedAt(item.fileModifiedAt)
          ? item.fileModifiedAt
          : undefined;
      seen.add(path);
      validFiles.push({ path, size: file.size, modifiedAt });
    }

    if (validFiles.length === 0 && localFiles.length === 0 && item.origin === 'file') {
      const path = typeof item.fileRel === 'string' ? item.fileRel : '';
      if (
        isSafeLogicalPath(path) &&
        isVideoPath(path) &&
        !seen.has(path) &&
        isTrustedSize(item.fileSize)
      ) {
        const modifiedAt = isTrustedModifiedAt(item.fileModifiedAt)
          ? item.fileModifiedAt
          : undefined;
        seen.add(path);
        validFiles.push({ path, size: item.fileSize, modifiedAt });
      }
    }

    if (validFiles.length === 0) continue;
    const baseTitle = typeof item.title === 'string' ? item.title.trim() : '';
    const duration =
      typeof item.durationSecs === 'number' &&
      Number.isFinite(item.durationSecs) &&
      item.durationSecs > 0
        ? item.durationSecs
        : undefined;

    for (const file of validFiles) {
      const video: VideoItem = {
        path: file.path,
        title: validFiles.length === 1 && baseTitle ? baseTitle : titleFor(file.path),
        size: file.size,
      };
      if (file.modifiedAt !== undefined) video.modifiedAt = file.modifiedAt;
      if (duration !== undefined) video.duration = duration;
      result.push(video);
    }
  }

  return result;
}

export function savedPosition(position: number, duration: number): number {
  if (!Number.isFinite(position) || position < RESUME_MIN_SECONDS) return 0;
  if (Number.isFinite(duration) && duration > 0 && position >= duration * RESUME_COMPLETE_RATIO) {
    return 0;
  }
  return position;
}

export function resumeAt(record: WatchRecord | undefined, item: VideoItem): number {
  if (!record || !item) return 0;
  if (!isSafeLogicalPath(item.path) || record.path !== item.path) return 0;
  if (!isTrustedSize(item.size) || !isTrustedModifiedAt(item.modifiedAt)) return 0;
  if (record.size !== item.size || record.modifiedAt !== item.modifiedAt) return 0;
  if (!Number.isFinite(record.position) || record.position < RESUME_MIN_SECONDS) return 0;

  const duration =
    typeof record.duration === 'number' && Number.isFinite(record.duration) && record.duration > 0
      ? record.duration
      : typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration > 0
        ? item.duration
        : 0;
  if (duration > 0 && record.position >= duration * RESUME_COMPLETE_RATIO) return 0;
  return record.position;
}
