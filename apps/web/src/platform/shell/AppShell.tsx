import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { SystemInfo } from '../../lib/types';
import { usePreferences } from '../../lib/store';
import { useServerEvents } from '../../hooks/useServerEvents';
import { useThemeSync } from '../../hooks/useTheme';
import { useDownloadDefaultsSync } from '../../modules/media-vault/hooks';
import { findNavItem } from '../registry';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { MobileNav } from './MobileNav';
import { CommandPalette } from './CommandPalette';

export function AppShell({ system }: { system: SystemInfo }) {
  useThemeSync();
  useDownloadDefaultsSync(system);
  const sseStatus = useServerEvents(true);
  const location = useLocation();
  const [commandOpen, setCommandOpen] = useState(false);
  const collapsed = usePreferences((state) => state.sidebarCollapsed);
  const toggleSidebar = usePreferences((state) => state.toggleSidebar);
  const activeItem = findNavItem(location.pathname);

  const overviewQ = useQuery({
    queryKey: ['overview'],
    queryFn: api.overview,
    refetchInterval: 8000,
    staleTime: 1500,
  });
  const counts = overviewQ.data?.counts;
  const pendingCount =
    (counts?.parsing ?? 0) +
    (counts?.queuedParse ?? 0) +
    (counts?.readyParse ?? 0) +
    (counts?.activeDownloads ?? 0) +
    (counts?.queuedDownloads ?? 0);
  const runningCount =
    (counts?.parsing ?? 0) +
    (counts?.queuedParse ?? 0) +
    (counts?.activeDownloads ?? 0) +
    (counts?.queuedDownloads ?? 0);
  const badge = pendingCount > 0 ? (pendingCount > 99 ? '99+' : String(pendingCount)) : null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    setCommandOpen(false);
  }, [location.pathname]);

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      <Sidebar
        collapsed={collapsed}
        sseStatus={sseStatus}
        pendingBadge={badge}
        runningCount={runningCount}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar
          collapsed={collapsed}
          onToggleSidebar={toggleSidebar}
          onOpenCommand={() => setCommandOpen(true)}
          activeItem={activeItem}
          counts={counts}
          activeTaskCount={runningCount}
        />
        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1440px] p-4 pb-24 sm:p-5 sm:pb-6 lg:p-6">
            <Outlet context={system} />
          </div>
        </main>
      </div>
      <MobileNav badge={badge} />
      <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} system={system} />
    </div>
  );
}
