import { sha256 } from '@noble/hashes/sha2.js';
import {
  isSafeLogicalPath,
  isTrustedModifiedAt,
  isTrustedSize,
  isVideoPath,
  savedPosition,
  titleFor,
  type VideoItem,
  type WatchRecord,
} from './model.ts';

export const HISTORY_STORAGE_PREFIX = 'meridian.videos.history.v1';
export const HISTORY_MEMORY_PREFIX = 'meridian.videos.history.memory.v1';
export const MAX_HISTORY_RECORDS = 150;
export const MAX_FAVORITE_RECORDS = 150;
export const MAX_HISTORY_BYTES = 512 * 1024;
export const MAX_STORED_TEXT_LENGTH = MAX_HISTORY_BYTES;

const MAX_TITLE_LENGTH = 512;
const MAX_SECONDS = 1_000_000_000;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const UTF8 = new TextEncoder();
const RECORD_BYTES = new WeakMap<WatchRecord, number>();

export type RecordStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type HistoryAccess = {
  desktop: boolean;
  token: string;
  localAccess: boolean;
};

export type HistorySurface = 'desktop-local' | 'browser-local' | 'browser-remote';

export type HistoryAccessIdentity = {
  surface: HistorySurface;
  auth: string;
};

export type CapabilityIdentityInput = {
  serverId?: unknown;
  rootId?: unknown;
};

function bytesToHex(bytes: Uint8Array): string {
  let result = '';
  for (let index = 0; index < bytes.length; index++) {
    result += bytes[index].toString(16).padStart(2, '0');
  }
  return result;
}

function validNamespacePart(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export function historyAccessSurface(access: HistoryAccess): HistorySurface {
  if (access?.desktop) return 'desktop-local';
  return access?.localAccess ? 'browser-local' : 'browser-remote';
}

export function browserTokenDigest(token: string): string {
  const value = typeof token === 'string' ? token : '';
  if (!value.trim()) return 'anonymous';
  return bytesToHex(sha256(UTF8.encode(value)));
}

export function historyAccessIdentity(access: HistoryAccess): HistoryAccessIdentity {
  const surface = historyAccessSurface(access);
  return {
    surface,
    auth: surface === 'desktop-local' ? 'local' : browserTokenDigest(access?.token ?? ''),
  };
}

export function historyAuthIdentity(access: HistoryAccess): string {
  return historyAccessIdentity(access).auth;
}

export function historyStorageKey(
  capabilities: CapabilityIdentityInput | null | undefined,
  access: HistoryAccess,
  identity: HistoryAccessIdentity = historyAccessIdentity(access),
): string | null {
  const serverId = validNamespacePart(capabilities?.serverId);
  const rootId = validNamespacePart(capabilities?.rootId);
  if (!serverId || !rootId) return null;
  return [
    HISTORY_STORAGE_PREFIX,
    encodeURIComponent(serverId),
    encodeURIComponent(rootId),
    identity.surface,
    identity.auth,
  ].join(':');
}

export function historyFallbackStorageKey(
  workspaceId: unknown,
  access: HistoryAccess,
  identity: HistoryAccessIdentity = historyAccessIdentity(access),
): string | null {
  const workspace = validNamespacePart(workspaceId);
  if (!workspace) return null;
  return [
    HISTORY_MEMORY_PREFIX,
    encodeURIComponent(workspace),
    identity.surface,
    identity.auth,
  ].join(':');
}

function sanitizeTitle(rawTitle: unknown, path: string): string {
  const source = typeof rawTitle === 'string' ? rawTitle : '';
  const cleaned = source.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const title = cleaned || titleFor(path);
  return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH).trimEnd() : title;
}

function validDuration(value: unknown): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_SECONDS
    ? value
    : 0;
}

function minimalRecord(record: WatchRecord): WatchRecord {
  const copy: WatchRecord = {
    path: record.path,
    title: record.title,
    duration: record.duration,
    position: record.position,
    updatedAt: record.updatedAt,
    favorite: record.favorite,
  };
  if (isTrustedSize(record.size)) copy.size = record.size;
  if (isTrustedModifiedAt(record.modifiedAt)) copy.modifiedAt = record.modifiedAt;
  return copy;
}

function recordByteLength(record: WatchRecord): number {
  const cached = RECORD_BYTES.get(record);
  if (cached !== undefined) return cached;
  const size = UTF8.encode(JSON.stringify(record)).length;
  RECORD_BYTES.set(record, size);
  return size;
}

function arrayByteLength(records: readonly WatchRecord[]): number {
  let total = 2 + Math.max(0, records.length - 1);
  for (const record of records) total += recordByteLength(record);
  return total;
}

function enforceCanonical(
  records: WatchRecord[],
  protectedFavoritePath?: string,
): WatchRecord[] {
  const history: WatchRecord[] = [];
  let favoriteOnly: WatchRecord[] = [];
  for (const record of records) {
    if (record.updatedAt > 0) history.push(record);
    else if (record.favorite) favoriteOnly.push(record);
  }

  const keptHistory =
    history.length > MAX_HISTORY_RECORDS
      ? history.slice(0, MAX_HISTORY_RECORDS)
      : history;
  if (history.length > MAX_HISTORY_RECORDS) {
    for (let index = MAX_HISTORY_RECORDS; index < history.length; index++) {
      const record = history[index];
      if (record.favorite) {
        favoriteOnly.push(minimalRecord({ ...record, position: 0, updatedAt: 0 }));
      }
    }
  }

  let favoriteCount = favoriteOnly.length;
  for (const record of keptHistory) if (record.favorite) favoriteCount++;
  let excessFavorites = favoriteCount - MAX_FAVORITE_RECORDS;
  if (excessFavorites > 0) {
    const removed = new Uint8Array(favoriteOnly.length);
    let removedCount = 0;
    for (
      let index = favoriteOnly.length - 1;
      index >= 0 && excessFavorites > 0;
      index--
    ) {
      if (favoriteOnly[index].path === protectedFavoritePath) continue;
      removed[index] = 1;
      removedCount++;
      excessFavorites--;
    }
    if (removedCount > 0) {
      const kept: WatchRecord[] = [];
      for (let index = 0; index < favoriteOnly.length; index++) {
        if (!removed[index]) kept.push(favoriteOnly[index]);
      }
      favoriteOnly = kept;
    }
    for (
      let index = keptHistory.length - 1;
      index >= 0 && excessFavorites > 0;
      index--
    ) {
      const record = keptHistory[index];
      if (!record.favorite || record.path === protectedFavoritePath) continue;
      keptHistory[index] = minimalRecord({ ...record, favorite: false });
      excessFavorites--;
    }
  }

  const output = keptHistory.concat(favoriteOnly);
  let remainingBytes = arrayByteLength(output);
  if (remainingBytes <= MAX_HISTORY_BYTES) return output;

  const removed = new Uint8Array(output.length);
  let remainingCount = output.length;
  const removeAt = (index: number): void => {
    if (removed[index]) return;
    removed[index] = 1;
    remainingBytes -= recordByteLength(output[index]) + (remainingCount > 1 ? 1 : 0);
    remainingCount--;
  };
  const historyLength = keptHistory.length;

  for (let index = historyLength - 1; index >= 0 && remainingBytes > MAX_HISTORY_BYTES; index--) {
    if (!keptHistory[index].favorite) removeAt(index);
  }
  for (
    let index = output.length - 1;
    index >= historyLength && remainingBytes > MAX_HISTORY_BYTES;
    index--
  ) {
    if (output[index].path !== protectedFavoritePath) removeAt(index);
  }
  for (let index = historyLength - 1; index >= 0 && remainingBytes > MAX_HISTORY_BYTES; index--) {
    if (keptHistory[index].favorite && keptHistory[index].path !== protectedFavoritePath) {
      removeAt(index);
    }
  }
  for (let index = output.length - 1; index >= 0 && remainingBytes > MAX_HISTORY_BYTES; index--) {
    if (!removed[index]) removeAt(index);
  }

  const trimmed: WatchRecord[] = [];
  for (let index = 0; index < output.length; index++) {
    if (!removed[index]) trimmed.push(output[index]);
  }
  return trimmed;
}

export function normalizeWatchRecord(raw: unknown): WatchRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const path = value.path;
  if (!isSafeLogicalPath(path) || !isVideoPath(path)) return null;

  const favorite = value.favorite === true;
  let updatedAt = 0;
  if (
    typeof value.updatedAt === 'number' &&
    Number.isSafeInteger(value.updatedAt) &&
    value.updatedAt >= 0 &&
    value.updatedAt <= MAX_TIMESTAMP
  ) {
    updatedAt = value.updatedAt;
  } else if (!favorite) {
    return null;
  }
  if (!favorite && updatedAt === 0) return null;

  let position = 0;
  if (updatedAt > 0) {
    const rawPosition = value.position;
    if (
      typeof rawPosition === 'number' &&
      Number.isFinite(rawPosition) &&
      rawPosition >= 0 &&
      rawPosition <= MAX_SECONDS
    ) {
      position = rawPosition;
    } else if (favorite) {
      updatedAt = 0;
    } else {
      return null;
    }
  }

  const record: WatchRecord = {
    path,
    title: sanitizeTitle(value.title, path),
    duration: validDuration(value.duration),
    position,
    updatedAt,
    favorite,
  };
  if (isTrustedSize(value.size)) record.size = value.size;
  if (isTrustedModifiedAt(value.modifiedAt)) record.modifiedAt = value.modifiedAt;
  return record;
}

export function normalizeWatchRecords(input: unknown): WatchRecord[] {
  if (!Array.isArray(input)) return [];
  const normalized: Array<{ record: WatchRecord; order: number }> = [];
  input.forEach((raw, order) => {
    const record = normalizeWatchRecord(raw);
    if (record) normalized.push({ record, order });
  });
  normalized.sort(
    (left, right) => right.record.updatedAt - left.record.updatedAt || left.order - right.order,
  );

  const byPath = new Map<string, WatchRecord>();
  for (const { record } of normalized) {
    const existing = byPath.get(record.path);
    if (!existing) {
      byPath.set(record.path, record);
      continue;
    }
    byPath.set(
      record.path,
      minimalRecord({
        ...existing,
        favorite: existing.favorite || record.favorite,
        size: existing.size ?? record.size,
        modifiedAt: existing.modifiedAt ?? record.modifiedAt,
      }),
    );
  }
  return enforceCanonical([...byPath.values()]);
}

function nextUpdatedAt(records: readonly WatchRecord[], now: number): number {
  let latest = 0;
  for (const record of records) {
    if (record.updatedAt > latest) latest = record.updatedAt;
  }
  const base =
    typeof now === 'number' && Number.isFinite(now) && now >= 0 ? Math.trunc(now) : Date.now();
  return Math.min(MAX_TIMESTAMP, Math.max(1, base, latest + 1));
}

export function saveWatchRecord(
  records: readonly WatchRecord[],
  item: VideoItem,
  position: number,
  duration: number,
  now = Date.now(),
): WatchRecord[] {
  if (
    !item ||
    typeof item !== 'object' ||
    !isSafeLogicalPath(item.path) ||
    !isVideoPath(item.path)
  ) {
    return records as WatchRecord[];
  }
  if (
    typeof position !== 'number' ||
    !Number.isFinite(position) ||
    position < 0 ||
    position > MAX_SECONDS
  ) {
    return records as WatchRecord[];
  }

  const existingIndex = records.findIndex((record) => record.path === item.path);
  const existing = existingIndex >= 0 ? records[existingIndex] : undefined;
  const playDuration = validDuration(duration) || validDuration(item.duration);
  const record: WatchRecord = {
    path: item.path,
    title: sanitizeTitle(item.title, item.path),
    duration: playDuration,
    position: savedPosition(position, playDuration),
    updatedAt: nextUpdatedAt(records, now),
    favorite: existing?.favorite === true,
  };
  if (isTrustedSize(item.size)) record.size = item.size;
  if (isTrustedModifiedAt(item.modifiedAt)) record.modifiedAt = item.modifiedAt;

  const next = new Array<WatchRecord>(records.length + (existingIndex < 0 ? 1 : 0));
  let cursor = 0;
  next[cursor++] = record;
  for (let index = 0; index < records.length; index++) {
    if (index !== existingIndex) next[cursor++] = records[index];
  }
  return enforceCanonical(next);
}

function favoriteOnlyRecord(item: VideoItem): WatchRecord {
  const favorite: WatchRecord = {
    path: item.path,
    title: sanitizeTitle(item.title, item.path),
    duration: validDuration(item.duration),
    position: 0,
    updatedAt: 0,
    favorite: true,
  };
  if (isTrustedSize(item.size)) favorite.size = item.size;
  if (isTrustedModifiedAt(item.modifiedAt)) favorite.modifiedAt = item.modifiedAt;
  return favorite;
}

export function toggleWatchFavorite(
  records: readonly WatchRecord[],
  item: VideoItem,
): WatchRecord[] {
  if (
    !item ||
    typeof item !== 'object' ||
    !isSafeLogicalPath(item.path) ||
    !isVideoPath(item.path)
  ) {
    return records as WatchRecord[];
  }

  const index = records.findIndex((record) => record.path === item.path);
  if (index < 0) {
    return enforceCanonical(
      [favoriteOnlyRecord(item), ...records],
      item.path,
    );
  }

  const existing = records[index];
  if (existing.favorite) {
    if (existing.updatedAt === 0) {
      return records.filter((_, recordIndex) => recordIndex !== index) as WatchRecord[];
    }
    const next = records.slice();
    next[index] = minimalRecord({ ...existing, favorite: false });
    return next;
  }

  const next = records.slice();
  next[index] = minimalRecord({ ...existing, favorite: true });
  return enforceCanonical(next, item.path);
}

export function removeWatchRecord(
  records: readonly WatchRecord[],
  path: string,
): WatchRecord[] {
  if (typeof path !== 'string') return records as WatchRecord[];
  const index = records.findIndex((record) => record.path === path);
  if (index < 0 || records[index].updatedAt === 0) return records as WatchRecord[];
  if (!records[index].favorite) {
    return records.filter((_, recordIndex) => recordIndex !== index) as WatchRecord[];
  }

  const converted = minimalRecord({ ...records[index], position: 0, updatedAt: 0 });
  const next: WatchRecord[] = [];
  let inserted = false;
  for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
    if (recordIndex === index) continue;
    const record = records[recordIndex];
    if (!inserted && record.updatedAt === 0) {
      next.push(converted);
      inserted = true;
    }
    next.push(record);
  }
  if (!inserted) next.push(converted);
  return next;
}

export function clearWatchHistory(records: readonly WatchRecord[]): WatchRecord[] {
  let hasHistory = false;
  for (const record of records) {
    if (record.updatedAt > 0) {
      hasHistory = true;
      break;
    }
  }
  if (!hasHistory) return records as WatchRecord[];

  const next: WatchRecord[] = [];
  for (const record of records) {
    if (!record.favorite) continue;
    next.push(
      record.updatedAt > 0
        ? minimalRecord({ ...record, position: 0, updatedAt: 0 })
        : record,
    );
  }
  return next;
}

export function sameWatchRecords(
  left: readonly WatchRecord[],
  right: readonly WatchRecord[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (
      a.path !== b.path ||
      a.title !== b.title ||
      a.size !== b.size ||
      a.modifiedAt !== b.modifiedAt ||
      a.duration !== b.duration ||
      a.position !== b.position ||
      a.updatedAt !== b.updatedAt ||
      a.favorite !== b.favorite
    ) {
      return false;
    }
  }
  return true;
}

export function parseStoredRecords(raw: string | null | undefined): WatchRecord[] {
  if (!raw || raw.length > MAX_STORED_TEXT_LENGTH) return [];
  try {
    return normalizeWatchRecords(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function serializeWatchRecords(records: readonly WatchRecord[]): string {
  return JSON.stringify(records);
}

export class WatchHistoryStore {
  readonly key: string;
  private readonly storage: RecordStorage | null;
  private recordsValue: WatchRecord[];
  private readonly listeners = new Set<() => void>();

  constructor(key: string, storage: RecordStorage | null) {
    this.key = key;
    this.storage = storage;
    let raw: string | null = null;
    if (storage) {
      try {
        raw = storage.getItem(key);
      } catch {
        raw = null;
      }
    }
    this.recordsValue = parseStoredRecords(raw);
  }

  getSnapshot = (): WatchRecord[] => this.recordsValue;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  save = (item: VideoItem, position: number, duration: number, now = Date.now()): void => {
    this.commit(saveWatchRecord(this.recordsValue, item, position, duration, now));
  };

  toggleFavorite = (item: VideoItem): void => {
    this.commit(toggleWatchFavorite(this.recordsValue, item));
  };

  remove = (path: string): void => {
    this.commit(removeWatchRecord(this.recordsValue, path));
  };

  clearHistory = (): void => {
    this.commit(clearWatchHistory(this.recordsValue));
  };

  replaceFromStorage(raw: string | null): void {
    const next = parseStoredRecords(raw);
    if (sameWatchRecords(this.recordsValue, next)) return;
    this.recordsValue = next;
    this.emit();
  }

  private commit(next: WatchRecord[]): void {
    if (sameWatchRecords(this.recordsValue, next)) return;
    this.recordsValue = next;
    if (this.storage) {
      try {
        this.storage.setItem(this.key, serializeWatchRecords(next));
      } catch {}
    }
    this.emit();
  }

  private emit(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }
}
