export type VisionThemeMode = 'system' | 'light' | 'dark';
export type ResolvedVisionTheme = 'light' | 'dark';

export const VISION_THEME_STORAGE_KEY = 'meridian.vision.theme';

export interface VisionThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function parseVisionTheme(value: unknown): VisionThemeMode {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function readVisionTheme(storage?: VisionThemeStorage | null): VisionThemeMode {
  try {
    return parseVisionTheme(storage?.getItem(VISION_THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function writeVisionTheme(
  mode: VisionThemeMode,
  storage?: VisionThemeStorage | null,
): void {
  try {
    storage?.setItem(VISION_THEME_STORAGE_KEY, parseVisionTheme(mode));
  } catch {
    // Theme remains active for this page even when storage is unavailable.
  }
}

export function resolveVisionTheme(
  mode: VisionThemeMode,
  systemDark: boolean,
): ResolvedVisionTheme {
  if (mode === 'system') return systemDark ? 'dark' : 'light';
  return mode;
}

export function applyVisionTheme(resolved: ResolvedVisionTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0b0c0f' : '#f6f7f9');
}

export function applyInitialStandaloneTheme(): void {
  if (typeof window === 'undefined') return;
  let storage: VisionThemeStorage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  const mode = readVisionTheme(storage);
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyVisionTheme(resolveVisionTheme(mode, systemDark));
}
