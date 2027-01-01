export const MAX_PROJECT_IMAGES = 2000;
export const MAX_IMAGE_BATCH = 200;
export const MAX_VIDEO_BATCH = 20;
export const MAX_IMAGE_INPUT_BYTES = 128 * 1024 * 1024;

export type ImageStatus = 'queued' | 'normalizing' | 'uploading' | 'done' | 'duplicate' | 'error';
export type VideoStatus = 'queued' | 'running' | 'done' | 'error';

export interface ImageItem {
  id: string;
  file: File | null;
  name: string;
  size: number;
  previewUrl: string;
  status: ImageStatus;
  error?: string;
}

export interface VideoItem {
  id: string;
  file: File | null;
  name: string;
  size: number;
  duration: number | null;
  previewUrl: string;
  status: VideoStatus;
  error?: string;
}

export interface ImageProgress {
  completed: number;
  total: number;
  uploaded: number;
  duplicates: number;
  failed: number;
  message: string;
}

export interface VideoProgress {
  fileIndex: number;
  fileCount: number;
  name: string;
  time: number;
  duration: number;
  accepted: number;
  skipped: number;
  uploaded: number;
  percent: number;
  message: string;
}

export function isImageFile(file: File): boolean {
  return (
    file.type.startsWith('image/') ||
    /\.(jpe?g|png|webp|gif|bmp|avif|tiff?)$/i.test(file.name)
  );
}

export function isVideoFile(file: File): boolean {
  return (
    file.type.startsWith('video/') ||
    /\.(mp4|webm|mov|m4v|mkv|avi)$/i.test(file.name)
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function makeId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${random}`;
}

export function makeGroup(): string {
  return makeId('video');
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
