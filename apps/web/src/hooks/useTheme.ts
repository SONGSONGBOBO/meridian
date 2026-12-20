import { useEffect, useState } from 'react';
import { usePreferences } from '../lib/store';
import type { ThemeMode } from '../lib/types';

export function useResolvedTheme(mode: ThemeMode): 'light' | 'dark' {
  const [systemDark, setSystemDark] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

export function applyTheme(resolved: 'light' | 'dark'): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0b0c0f' : '#f6f7f9');
}

/** Keep `<html data-theme>` and the browser theme-color in sync with preferences. */
export function useThemeSync(): 'light' | 'dark' {
  const mode = usePreferences((state) => state.theme);
  const resolved = useResolvedTheme(mode);
  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);
  return resolved;
}

/** Apply the persisted theme before the first React paint to avoid a flash. */
export function applyInitialTheme(): void {
  if (typeof window === 'undefined') return;
  const mode = usePreferences.getState().theme;
  if (mode === 'system') {
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(dark ? 'dark' : 'light');
  } else {
    applyTheme(mode);
  }
}
