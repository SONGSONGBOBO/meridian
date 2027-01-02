import { baseName, extensionOf, kindFromName } from '../../lib/files.ts';
import type { VideoItem } from './model';

export const WATCH_QUEUE_PAGE_SIZE = 60;
export const DEFAULT_ARROW_SEEK_SECONDS = 10;
export const SHIFT_ARROW_SEEK_SECONDS = 60;
export const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
export const MAX_SUBTITLE_CUES = 20_000;
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const DEFAULT_WATCH_ASPECT = 16 / 9;

export type WatchRouteTarget =
  | { kind: 'local'; index: number }
  | { kind: 'server'; path: string }
  | { kind: 'invalid'; reason: 'missing' | 'invalid-path' | 'invalid-local' };

export interface WatchErrorLike {
  status?: unknown;
  code?: unknown;
  message?: unknown;
  name?: unknown;
}

export type AdjacentQueueMove =
  | { kind: 'in-window'; index: number }
  | { kind: 'load-page'; direction: -1 | 1; offset: number; limit: number }
  | { kind: 'none' };

export type QueuePageMove =
  | { kind: 'page'; offset: number; limit: number }
  | { kind: 'none' };

export interface QueuePageRange {
  offset: number;
  start: number;
  end: number;
  total: number;
  page: number;
  pages: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
}

export interface QueuePageRequest {
  parent: string;
  offset: number;
  limit: number;
}

function hasUnsafeProtocol(value: string): boolean {
  if (value.startsWith('//') || value.startsWith('\\\\')) return true;
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  if (!match) return false;
  return !(match[1].length === 1 && /^[a-z]:[\\/]/i.test(value));
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function watchStageAspect(aspect: number | null | undefined): number {
  if (typeof aspect !== 'number' || !Number.isFinite(aspect) || aspect <= 0) {
    return DEFAULT_WATCH_ASPECT;
  }
  return Math.min(2.2, Math.max(0.8, aspect));
}

export function logicalVideoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  if (raw.includes('\0') || raw.includes('\\') || raw.trim() === '') return null;
  if (hasUnsafeProtocol(raw) || raw.endsWith('/')) return null;
  const parts = raw.split('/');
  if (parts.some((part) => part === '..')) return null;
  if (kindFromName(baseName(raw)) !== 'video') return null;
  return raw;
}

export function safeVideoItem(raw: unknown, fallbackTitle?: string): VideoItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const path = logicalVideoPath(record.path);
  if (!path) return null;
  const rawTitle = typeof record.title === 'string' ? record.title.trim() : '';
  const item: VideoItem = {
    path,
    title: rawTitle || fallbackTitle?.trim() || baseName(path),
  };
  const size = finiteNonNegative(record.size);
  const modifiedAt = finiteNonNegative(record.modifiedAt);
  const duration = finiteNonNegative(record.duration);
  if (size !== undefined) item.size = size;
  if (modifiedAt !== undefined) item.modifiedAt = modifiedAt;
  if (duration !== undefined) item.duration = duration;
  return item;
}

export function sanitizeVideoQueue(raw: unknown, current?: VideoItem | null): VideoItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const items: VideoItem[] = [];
  for (const entry of raw) {
    const rawPath =
      entry && typeof entry === 'object' ? (entry as { path?: unknown }).path : undefined;
    const item = safeVideoItem(entry, rawPath === current?.path ? current?.title : undefined);
    if (!item || seen.has(item.path)) continue;
    seen.add(item.path);
    items.push(item);
  }
  return items;
}

export function localFilesToVideoItems(
  files: readonly Pick<File, 'name' | 'size' | 'lastModified'>[],
): VideoItem[] {
  return files.map((file, index) => ({
    path: `local:${index}`,
    title: file.name || `本机视频 ${index + 1}`,
    size: file.size,
    modifiedAt: file.lastModified,
  }));
}

export function localFileError(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (file.size <= 0) return '这个临时文件为空，无法播放。';
  if (file.type.startsWith('video/') || kindFromName(baseName(file.name)) === 'video') return null;
  return '仅支持浏览器可识别的视频文件。';
}

export function parseLocalVideoIndex(raw: string | null | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function parseWatchSearch(search: string): WatchRouteTarget {
  const params = new URLSearchParams(search);
  if (params.has('local')) {
    const index = parseLocalVideoIndex(params.get('local'));
    return index === null
      ? { kind: 'invalid', reason: 'invalid-local' }
      : { kind: 'local', index };
  }
  const rawPath = params.get('path');
  const path = logicalVideoPath(rawPath);
  if (!path) {
    return { kind: 'invalid', reason: rawPath === null ? 'missing' : 'invalid-path' };
  }
  return { kind: 'server', path };
}

export function logicalSubtitlePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  if (raw.includes('\0') || raw.includes('\\') || raw.trim() === '') return null;
  if (hasUnsafeProtocol(raw)) return null;
  const parts = raw.split('/');
  if (parts.some((part) => part === '..')) return null;
  const extension = extensionOf(baseName(raw));
  if (extension !== 'srt' && extension !== 'vtt') return null;
  return raw;
}

export function sanitizeSubtitlePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of raw) {
    const path = logicalSubtitlePath(entry);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
    if (paths.length >= 32) break;
  }
  return paths;
}

export function watchSubtitleLabel(path: string): string {
  const lower = baseName(path).toLowerCase();
  if (/\.zh-tw\.(?:srt|vtt)$/.test(lower)) return '繁體中文';
  if (/\.(?:zh|zh-cn)\.(?:srt|vtt)$/.test(lower)) return '中文';
  if (/\.en\.(?:srt|vtt)$/.test(lower)) return 'English';
  return baseName(path);
}

export function watchSubtitleLanguage(path: string): string {
  const lower = baseName(path).toLowerCase();
  if (/\.zh-tw\.(?:srt|vtt)$/.test(lower)) return 'zh-TW';
  if (/\.(?:zh|zh-cn)\.(?:srt|vtt)$/.test(lower)) return 'zh-CN';
  if (/\.en\.(?:srt|vtt)$/.test(lower)) return 'en';
  return 'und';
}

export function adjacentQueueMove(
  index: number,
  count: number,
  offset: number,
  total: number,
  direction: -1 | 1,
  pageSize: number = WATCH_QUEUE_PAGE_SIZE,
): AdjacentQueueMove {
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(count) ||
    count <= 0 ||
    index < 0 ||
    index >= count
  ) {
    return { kind: 'none' };
  }
  const target = index + direction;
  if (target >= 0 && target < count) {
    return { kind: 'in-window', index: target };
  }
  const size = Math.max(1, Math.trunc(pageSize));
  if (direction < 0 && offset > 0) {
    const start = Math.max(0, offset - size);
    return { kind: 'load-page', direction: -1, offset: start, limit: offset - start };
  }
  if (direction > 0 && offset + count < total) {
    return { kind: 'load-page', direction: 1, offset: offset + count, limit: size };
  }
  return { kind: 'none' };
}

export function resolveAdjacentPage(
  direction: -1 | 1,
  boundaryOffset: number,
  response: { offset: number; items: readonly VideoItem[] },
): { index: number; offset: number } | null {
  if (!Number.isInteger(response.offset) || response.offset < 0 || response.items.length === 0) {
    return null;
  }
  if (direction < 0) {
    if (
      response.offset < boundaryOffset &&
      response.offset + response.items.length === boundaryOffset
    ) {
      return { index: response.items.length - 1, offset: response.offset };
    }
    return null;
  }
  if (response.offset !== boundaryOffset) return null;
  return { index: 0, offset: response.offset };
}

function alignedPageOffset(offset: number, pageSize: number): number {
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  return Math.floor(offset / pageSize) * pageSize;
}

export function queuePageMove(
  offset: number,
  total: number,
  direction: -1 | 1,
  pageSize: number = WATCH_QUEUE_PAGE_SIZE,
): QueuePageMove {
  const size = Math.max(1, Math.trunc(pageSize));
  const count =
    typeof total === 'number' && Number.isFinite(total) && total > 0
      ? Math.floor(total)
      : 0;
  if (count <= 0) return { kind: 'none' };
  const current = alignedPageOffset(offset, size);
  if (direction < 0) {
    if (current <= 0) return { kind: 'none' };
    return { kind: 'page', offset: Math.max(0, current - size), limit: size };
  }
  const next = current + size;
  if (next >= count) return { kind: 'none' };
  return { kind: 'page', offset: next, limit: size };
}

export function queuePageRequest(
  parent: string,
  offset: number,
  total: number,
  direction: -1 | 1,
  pageSize: number = WATCH_QUEUE_PAGE_SIZE,
): QueuePageRequest | null {
  const move = queuePageMove(offset, total, direction, pageSize);
  if (move.kind !== 'page') return null;
  return { parent, offset: move.offset, limit: move.limit };
}

export function queuePageRange(
  offset: number,
  count: number,
  total: number,
  pageSize: number = WATCH_QUEUE_PAGE_SIZE,
): QueuePageRange | null {
  const size = Math.max(1, Math.trunc(pageSize));
  const safeTotal =
    typeof total === 'number' && Number.isFinite(total) && total > 0
      ? Math.floor(total)
      : 0;
  const safeCount =
    typeof count === 'number' && Number.isFinite(count) && count > 0
      ? Math.floor(count)
      : 0;
  if (safeTotal <= 0 || safeCount <= 0) return null;
  const rawOffset = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const safeOffset = Math.min(rawOffset, Math.max(0, safeTotal - 1));
  const start = safeOffset + 1;
  const end = Math.min(safeTotal, safeOffset + safeCount);
  const page = Math.floor(safeOffset / size) + 1;
  const pages = Math.max(1, Math.ceil(safeTotal / size));
  return {
    offset: safeOffset,
    start,
    end,
    total: safeTotal,
    page,
    pages,
    hasPrevPage: page > 1,
    hasNextPage: end < safeTotal,
  };
}

export function arrowSeekDelta(key: string, shiftKey: boolean): number | null {
  if (key === 'ArrowLeft') {
    return shiftKey ? -SHIFT_ARROW_SEEK_SECONDS : -DEFAULT_ARROW_SEEK_SECONDS;
  }
  if (key === 'ArrowRight') {
    return shiftKey ? SHIFT_ARROW_SEEK_SECONDS : DEFAULT_ARROW_SEEK_SECONDS;
  }
  return null;
}

export function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as WatchErrorLike).name === 'AbortError';
}

export function watchErrorMessage(
  error: unknown,
  fallback = '加载失败，请稍后重试。',
): string {
  const info =
    error && typeof error === 'object' ? (error as WatchErrorLike) : ({} as WatchErrorLike);
  const status = typeof info.status === 'number' ? info.status : undefined;
  const code = typeof info.code === 'string' ? info.code : undefined;
  if (status === 401 || status === 403) {
    return '当前设备没有读取此视频的权限，授权可能已被撤销。';
  }
  if (status === 404) return '视频不存在，可能已被移动或删除。';
  if (code === 'workspace_changed') return '共享目录已变更，请返回并重新打开视频。';
  if (status === 413) return '字幕文件过大，无法在播放器中加载。';
  if (status === 0 || code === 'network_error') {
    return '无法连接 Meridian Core，请检查网络后重试。';
  }
  if (status !== undefined && status >= 500) {
    return 'Meridian 服务暂时不可用，请稍后重试。';
  }
  const message = typeof info.message === 'string' ? info.message.trim() : '';
  if (message && message.length <= 180) return message;
  return fallback;
}

export function mediaErrorMessage(code: number | undefined): string {
  if (code === 2) return '网络中断，视频无法继续加载。请检查连接后重试。';
  if (code === 3) return '视频解码失败，当前浏览器可能不支持此视频的编码。';
  if (code === 4) return '当前浏览器无法播放此视频格式，或文件已不可用。';
  return '视频加载失败，请重试或下载后使用本地播放器观看。';
}

function vttTimestamp(milliseconds: number): string {
  const safe = Math.max(0, Math.round(milliseconds));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(
    seconds,
  ).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function timingMilliseconds(
  hoursRaw: string | undefined,
  minutesRaw: string,
  secondsRaw: string,
  millisRaw: string,
): number | null {
  const hours = hoursRaw === undefined ? 0 : Number(hoursRaw);
  const minutes = Number(minutesRaw);
  const seconds = Number(secondsRaw);
  const millis = Number(millisRaw);
  if (minutes >= 60 || seconds >= 60 || millis >= 1000) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

const TIMING_LINE =
  /^\s*(?:(\d{1,4}):)?(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(?:(\d{1,4}):)?(\d{2}):(\d{2})[,.](\d{3})(?:\s+.*)?$/;
const TIMING_LIKE_LINE = /^\s*(?:\d{1,4}:)?\d{2}:\d{2}[,.]\d{3}\s*-->/;

function parseTimingLine(line: string): { start: number; end: number } | null {
  const match = TIMING_LINE.exec(line);
  if (!match) return null;
  const start = timingMilliseconds(match[1], match[2], match[3], match[4]);
  const end = timingMilliseconds(match[5], match[6], match[7], match[8]);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

function escapeVttText(line: string): string {
  return line
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function subtitleToWebVtt(
  input: string,
  options: { maxCues?: number; maxBytes?: number } = {},
): string {
  const encoder = new TextEncoder();
  const maxBytes = options.maxBytes ?? MAX_SUBTITLE_BYTES;
  if (encoder.encode(input).byteLength > maxBytes) {
    throw new Error('字幕文件超过大小限制，无法在播放器中加载。');
  }
  const maxCues = options.maxCues ?? MAX_SUBTITLE_CUES;
  const lines = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const cues: { start: number; end: number; text: string[] }[] = [];
  let current: { start: number; end: number; text: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    if (current.end > current.start && current.text.some((line) => line.trim() !== '')) {
      if (cues.length >= maxCues) {
        throw new Error('字幕条目过多，无法在播放器中加载。');
      }
      cues.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    const timing = parseTimingLine(line);
    if (timing) {
      flush();
      current = { ...timing, text: [] };
      continue;
    }
    if (TIMING_LIKE_LINE.test(line)) {
      flush();
      continue;
    }
    if (!current) continue;
    if (line.trim() === '') {
      flush();
      continue;
    }
    current.text.push(escapeVttText(line.replace(/\s+$/, '')));
  }
  flush();

  if (cues.length === 0) {
    throw new Error('字幕中没有可显示的时间轴内容。');
  }
  const blocks = cues.map(
    (cue) =>
      `${vttTimestamp(cue.start)} --> ${vttTimestamp(cue.end)}\n${cue.text.join('\n')}`,
  );
  const output = `WEBVTT\n\n${blocks.join('\n\n')}\n`;
  if (encoder.encode(output).byteLength > Math.max(MAX_SUBTITLE_BYTES * 2, maxBytes * 2)) {
    throw new Error('字幕转换后过大，无法在播放器中加载。');
  }
  return output;
}
