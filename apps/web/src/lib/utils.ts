import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { isDesktop } from './runtime';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const value = Math.max(0, bytes);
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(decimals)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatDuration(seconds: number | null | undefined, fallback = '—'): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return fallback;
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.floor(seconds % 60)} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

export function formatCompactNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  try {
    return new Intl.NumberFormat('zh-CN', {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(value);
  } catch {
    return String(value);
  }
}

export function formatShortDate(ms: number | null | undefined): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat('zh-CN', {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function formatClock(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function formatRelative(ms: number | null | undefined): string {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff < 0) {
    const minutes = Math.round(-diff / 60000);
    if (minutes < 60) return `${Math.max(1, minutes)} 分钟后`;
    return formatShortDate(ms);
  }
  const seconds = Math.floor(diff / 1000);
  if (seconds < 45) return '刚刚';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return formatShortDate(ms);
}

export function formatUploadDate(value: string | null | undefined): string {
  if (!value) return '—';
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match) return value;
  return `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日`;
}

export function formatLongDate(ms: number = Date.now()): string {
  const date = new Date(ms);
  const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' }).format(date);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${weekday}`;
}

export function greetingForHour(hour: number = new Date().getHours()): string {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export function splitUrlInput(text: string): string[] {
  return text
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const SHARE_URL_PATTERN = /https?:\/\/[^\s<>"'`，。；、！？）】》」』]+/gi;

/**
 * Extract http(s) links from clipboard/share text (e.g. shared app captions
 * with a title or Chinese instructions around the URL), stripping trailing
 * punctuation and de-duplicating in order.
 */
export function extractShareUrls(text: string): string[] {
  const found = text.match(SHARE_URL_PATTERN) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of found) {
    const cleaned = raw
      .trim()
      .replace(/[)\]}>.,;:!?，。；：！？）】》」』]+$/u, '');
    if (!cleaned) continue;
    try {
      const parsed = new URL(cleaned);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        !parsed.hostname
      ) {
        continue;
      }
    } catch {
      continue;
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      urls.push(cleaned);
    }
  }
  return urls;
}

/** Read text from the clipboard; desktop falls back to a native Rust command. */
export async function readClipboardText(): Promise<string> {
  const withTimeout = <T,>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('读取剪贴板超时')), timeoutMs);
      promise.then(
        (value) => {
          window.clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          window.clearTimeout(timer);
          reject(error);
        },
      );
    });
  let lastError: unknown = null;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      const text = await withTimeout(navigator.clipboard.readText(), 800);
      if (text.trim()) return text;
    }
  } catch (error) {
    lastError = error;
    // Permission can be denied in webviews; try the desktop bridge below.
  }
  if (isDesktop()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const text = await withTimeout(invoke<string>('read_clipboard_text'), 2500);
      if (text.trim()) return text;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return '';
}

export function truncate(text: string, max = 80): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
}

export function initialOf(name: string | null | undefined): string {
  const value = (name ?? '').trim();
  if (!value) return 'M';
  return Array.from(value)[0]?.toUpperCase() ?? 'M';
}

export function secondsSince(ms: number | null | undefined, now: number): number {
  if (!ms) return 0;
  return Math.max(0, Math.floor((now - ms) / 1000));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to native bridge / legacy copy.
  }
  if (isDesktop()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('write_clipboard_text', { text });
      return true;
    } catch {
      // Fall through to textarea copy.
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function copyText(text: string): Promise<boolean> {
  return writeClipboardText(text);
}
