import { useEffect } from 'react';
import { hasStoredDownloadPrefs, usePreferences } from '../../lib/store';
import type { SystemInfo } from '../../lib/types';

/** Receiving settings from another client must never send a PATCH back. */
export function useDownloadDefaultsSync(system: SystemInfo): void {
  useEffect(() => {
    if (!__DOWNLOADS__) return;
    const firstRun = !hasStoredDownloadPrefs();
    usePreferences.getState().applyDownloadPrefs({
      ...(firstRun ? { downloadDir: system.defaultDownloadDir } : {}),
      maxConcurrent: system.maxConcurrentDownloads,
    });
  }, [system.defaultDownloadDir, system.maxConcurrentDownloads]);
}
