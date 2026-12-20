import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, errorMessage } from '../../lib/api';
import { normalizeDownloadDir, validateDownloadDir } from '../../lib/files';
import {
  hasStoredDownloadPrefs,
  readLegacyDownloadPrefs,
  usePreferences,
} from '../../lib/store';
import type { SystemInfo } from '../../lib/types';

/**
 * The single place that hydrates download defaults and mirrors them to
 * PATCH /api/settings. Mounted exactly once (in the app shell) so the downloads
 * popover and the settings page never race each other with duplicate patches.
 */
export function useDownloadDefaultsSync(system: SystemInfo): void {
  const queryClient = useQueryClient();
  const downloadDir = usePreferences((state) => state.downloadDir);
  const maxConcurrent = usePreferences((state) => state.maxConcurrent);
  const applyDownloadPrefs = usePreferences((state) => state.applyDownloadPrefs);
  const [ready, setReady] = useState(false);
  const applied = useRef(false);

  useEffect(() => {
    if (applied.current) return;
    applied.current = true;
    if (!hasStoredDownloadPrefs()) {
      // First run in this browser: adopt the server's persisted defaults.
      applyDownloadPrefs({
        downloadDir: system.defaultDownloadDir,
        maxConcurrent: system.maxConcurrentDownloads,
      });
    } else {
      const legacy = readLegacyDownloadPrefs();
      if (legacy) applyDownloadPrefs(legacy);
    }
    setReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const normalizedDir = normalizeDownloadDir(downloadDir);
  const dirError = validateDownloadDir(downloadDir);
  const serverDir = normalizeDownloadDir(system.defaultDownloadDir);
  const matchesServer =
    normalizedDir === serverDir && maxConcurrent === system.maxConcurrentDownloads;

  useEffect(() => {
    if (!ready || dirError || matchesServer) return;
    const timer = window.setTimeout(() => {
      api.settings
        .update({
          maxConcurrentDownloads: maxConcurrent,
          defaultDownloadDir: normalizedDir,
        })
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: ['system'] });
        })
        .catch((error) => {
          toast.error(`同步下载偏好失败：${errorMessage(error)}`, { id: 'settings-sync' });
        });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [ready, dirError, matchesServer, normalizedDir, maxConcurrent, queryClient]);
}
