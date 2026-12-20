import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { FileSort, ThemeMode } from './types';
import { clamp } from './utils';

export interface DownloadPrefs {
  downloadDir: string;
  maxConcurrent: number;
  fragmentThreads: number;
}

export function readLegacyDownloadPrefs(): Partial<DownloadPrefs> | null {
  try {
    const raw = window.localStorage.getItem('lanf.dl.settings.v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { dir?: unknown; maxConcurrent?: unknown; fragmentThreads?: unknown };
    return {
      downloadDir: typeof parsed.dir === 'string' ? parsed.dir : undefined,
      maxConcurrent: typeof parsed.maxConcurrent === 'number' ? parsed.maxConcurrent : undefined,
      fragmentThreads: typeof parsed.fragmentThreads === 'number' ? parsed.fragmentThreads : undefined,
    };
  } catch {
    return null;
  }
}

export function writeLegacyDownloadPrefs(prefs: DownloadPrefs): void {
  try {
    window.localStorage.setItem(
      'lanf.dl.settings.v1',
      JSON.stringify({
        dir: prefs.downloadDir,
        maxConcurrent: prefs.maxConcurrent,
        fragmentThreads: prefs.fragmentThreads,
      }),
    );
  } catch {
    // Ignore storage errors.
  }
}

interface PreferencesState extends DownloadPrefs {
  theme: ThemeMode;
  filesPath: string;
  sort: FileSort;
  viewMode: 'list' | 'grid';
  sidebarCollapsed: boolean;
  setTheme: (theme: ThemeMode) => void;
  setFilesPath: (path: string) => void;
  setSort: (sort: FileSort) => void;
  setViewMode: (mode: 'list' | 'grid') => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  setDownloadDir: (value: string) => void;
  setMaxConcurrent: (value: number) => void;
  setFragmentThreads: (value: number) => void;
  applyDownloadPrefs: (prefs: Partial<DownloadPrefs>) => void;
}

const legacy = typeof window !== 'undefined' ? readLegacyDownloadPrefs() : null;

export const usePreferences = create<PreferencesState>()(
  persist(
    (set, get) => {
      const writeLegacy = () => {
        const state = get();
        writeLegacyDownloadPrefs({
          downloadDir: state.downloadDir,
          maxConcurrent: state.maxConcurrent,
          fragmentThreads: state.fragmentThreads,
        });
      };
      return {
        theme: 'system',
        filesPath: '',
        sort: 'name-asc',
        viewMode: 'list',
        sidebarCollapsed: false,
        downloadDir: legacy?.downloadDir ?? 'Downloads',
        maxConcurrent: clamp(legacy?.maxConcurrent ?? 3, 1, 8),
        fragmentThreads: clamp(legacy?.fragmentThreads ?? 4, 1, 16),
        setTheme: (theme) => set({ theme }),
        setFilesPath: (filesPath) => set({ filesPath }),
        setSort: (sort) => set({ sort }),
        setViewMode: (viewMode) => set({ viewMode }),
        setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
        toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
        setDownloadDir: (downloadDir) => {
          set({ downloadDir });
          writeLegacy();
        },
        setMaxConcurrent: (maxConcurrent) => {
          set({ maxConcurrent: clamp(Math.round(maxConcurrent), 1, 8) });
          writeLegacy();
        },
        setFragmentThreads: (fragmentThreads) => {
          set({ fragmentThreads: clamp(Math.round(fragmentThreads), 1, 16) });
          writeLegacy();
        },
        applyDownloadPrefs: (prefs) => {
          set({
            ...(prefs.downloadDir !== undefined ? { downloadDir: prefs.downloadDir } : {}),
            ...(prefs.maxConcurrent !== undefined
              ? { maxConcurrent: clamp(Math.round(prefs.maxConcurrent), 1, 8) }
              : {}),
            ...(prefs.fragmentThreads !== undefined
              ? { fragmentThreads: clamp(Math.round(prefs.fragmentThreads), 1, 16) }
              : {}),
          });
          writeLegacy();
        },
      };
    },
    {
      name: 'meridian.preferences.v1',
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state) => ({
        theme: state.theme,
        filesPath: state.filesPath,
        sort: state.sort,
        viewMode: state.viewMode,
        sidebarCollapsed: state.sidebarCollapsed,
        downloadDir: state.downloadDir,
        maxConcurrent: state.maxConcurrent,
        fragmentThreads: state.fragmentThreads,
      }),
    },
  ),
);

export function hasStoredDownloadPrefs(): boolean {
  try {
    return Boolean(
      window.localStorage.getItem('lanf.dl.settings.v1') ||
        window.localStorage.getItem('meridian.preferences.v1'),
    );
  } catch {
    return false;
  }
}
