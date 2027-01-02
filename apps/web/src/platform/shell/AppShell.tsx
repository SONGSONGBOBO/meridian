import { createContext, lazy, Suspense, useContext, useEffect, useState } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useQuery } from '@tanstack/react-query';
import { api, request } from '../../lib/api';
import { isDesktop, rememberGroupHome } from '../../lib/runtime';
import type { SystemInfo } from '../../lib/types';
import { usePreferences } from '../../lib/store';
import { ServerEventsContext, useServerEvents } from '../../hooks/useServerEvents';
import { useDownloadDefaultsSync } from '../../modules/media-vault/hooks';
import { findNavItem, visionVisible } from '../registry';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { MobileNav } from './MobileNav';
import { MusicDock, useMusic } from '../../modules/music/MusicScope';
const CommandPalette = lazy(() => import('./CommandPalette').then(m => ({ default: m.CommandPalette })));
const QuickClipboardDialog = __CLIPBOARD__ ? lazy(() => import('../../modules/media-vault/clipboard/QuickClipboardDialog')
  .then(m => ({ default: m.QuickClipboardDialog }))) : null;

const BackgroundActiveContext = createContext(true);

export function useBackgroundActive(): boolean {
  return useContext(BackgroundActiveContext);
}

export function AppShell({
  system,
  inactive = false,
}: {
  system: SystemInfo;
  inactive?: boolean;
}) {
  useDownloadDefaultsSync(system);
  const sseStatus = useServerEvents(!inactive);
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (inactive || !isDesktop()) return;
    const id = 'pending-pair-request';
    if (location.pathname === '/groups' || (location.pathname === '/settings' && location.hash === '#devices')) {
      toast.dismiss(id);
      return;
    }
    const notify = () => {
      toast.info('有设备申请访问这台电脑', {
        id, duration: 15000,
        action: { label: '核对申请', onClick: () => navigate('/groups') },
      });
    };
    // The live event stream sleeps when the desktop is hidden. Reconcile
    // once on return without polling every page in the background.
    let stopped = false;
    const checkPending = async () => {
      if (document.hidden) return;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const requests = await invoke<unknown[]>('list_pair_requests');
        if (!stopped && requests.length) notify();
      } catch { /* Sharing can be disabled. */ }
    };
    document.addEventListener('visibilitychange', checkPending);
    window.addEventListener('meridian:pair-request', notify);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', checkPending);
      window.removeEventListener('meridian:pair-request', notify);
    };
  }, [inactive, navigate, location.pathname, location.hash]);
  const [commandOpen, setCommandOpen] = useState(false);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const collapsed = usePreferences((state) => state.sidebarCollapsed);
  const toggleSidebar = usePreferences((state) => state.toggleSidebar);
  const visionEnabled = visionVisible(system);
  const activeItem = findNavItem(location.pathname, { visionEnabled });
  const { data: membership } = useQuery({
    queryKey: ['group-shortcut'],
    enabled: !isDesktop() && !!system.permissions && !system.directoryOnly,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      const list = await request<{
        groups: {host: string; servers: {id: string; name: string}[]}[];
        active?: string;
        home?: string;
      }>('/api/share-groups');
      if (list.home) rememberGroupHome(list.home);
      const first = list.groups[0];
      return first?.servers.find(s => s.id === list.active)?.name ?? first?.host ?? null;
    },
  });

  const overviewQ = useQuery({
    queryKey: ['overview'],
    enabled: __DOWNLOADS__ && system.permissions?.downloads !== false,
    queryFn: api.overview,
    refetchInterval: sseStatus === 'online' ? 60_000 : 10_000,
    staleTime: 1500,
  });
  const counts = system.permissions?.downloads === false ? undefined : overviewQ.data?.counts;
  const { jobs: musicJobs } = useMusic();
  const pendingCount =
    musicJobs +
    (counts?.parsing ?? 0) +
    (counts?.queuedParse ?? 0) +
    (counts?.readyParse ?? 0) +
    (counts?.activeDownloads ?? 0) +
    (counts?.queuedDownloads ?? 0);
  const runningCount =
    musicJobs +
    (counts?.parsing ?? 0) +
    (counts?.queuedParse ?? 0) +
    (counts?.activeDownloads ?? 0) +
    (counts?.queuedDownloads ?? 0);
  const badge = pendingCount > 0 ? (pendingCount > 99 ? '99+' : String(pendingCount)) : null;

  useEffect(() => {
    if (inactive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inactive]);

  useEffect(() => {
    setCommandOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!inactive) return;
    setCommandOpen(false);
    setClipboardOpen(false);
  }, [inactive]);

  if (system.directoryOnly) {
    return (
      <BackgroundActiveContext.Provider value={!inactive}>
        <ServerEventsContext.Provider value={sseStatus}>
          <div className="app-shell flex h-dvh flex-col bg-background text-foreground">
            <header className="flex flex-wrap items-center gap-3 border-b bg-card px-5 py-3">
              <Link to="/?path=" className="font-semibold text-accent">全部授权目录</Link>
              <span className="text-xs text-muted-foreground">
                {system.remoteRoots.length ? `${system.remoteRoots.length} 个目录` : '暂无可访问的目录，请联系主机调整目录组'}
              </span>
            </header>
            <main className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-[1440px] p-4 pb-24 sm:p-5 lg:p-6">
                {location.pathname === '/' ? <Outlet context={system} /> : <Navigate to="/?path=" replace />}
              </div>
            </main>
          </div>
        </ServerEventsContext.Provider>
      </BackgroundActiveContext.Provider>
    );
  }

  return (
    <BackgroundActiveContext.Provider value={!inactive}>
      <ServerEventsContext.Provider value={sseStatus}>
        <div className="app-shell flex h-dvh overflow-hidden bg-background text-foreground">
        <Sidebar
          permissions={system.permissions}
          collapsed={collapsed}
          sseStatus={sseStatus}
          pendingBadge={badge}
          runningCount={runningCount}
          visionEnabled={visionEnabled}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <Topbar
            collapsed={collapsed}
            onToggleSidebar={toggleSidebar}
            onOpenCommand={() => setCommandOpen(true)}
            onOpenClipboard={system.permissions?.clipboard === false ? undefined : () => setClipboardOpen(true)}
            groupServer={membership}
            activeItem={activeItem}
            counts={counts}
            activeTaskCount={runningCount}
          />
          <main className="min-h-0 flex-1 overflow-y-auto">
            <div className={__MUSIC__ && location.pathname === '/music' ? 'music-page-slot' : 'mx-auto w-full max-w-[1440px] p-4 pb-24 sm:p-5 sm:pb-6 lg:p-6'}>
              {system.permissions && ((location.pathname === '/clipboard' && !system.permissions.clipboard) ||
                (location.pathname === '/downloads' && !system.permissions.downloads)) ? (
                <p role="status" className="py-8 text-sm text-muted-foreground">当前设备没有此项权限。请在主机的授权设备设置中开启。</p>
              ) : <Outlet context={system} />}
            </div>
          </main>
          {__MUSIC__ && !inactive && <MusicDock />}
        </div>
        <MobileNav badge={badge} permissions={system.permissions} visionEnabled={visionEnabled} />
        <Suspense fallback={null}>
          {!inactive && commandOpen && <CommandPalette open onOpenChange={setCommandOpen} system={system} />}
          {!inactive && QuickClipboardDialog && clipboardOpen && (system.permissions?.clipboard ?? true) && <QuickClipboardDialog open onOpenChange={setClipboardOpen} canParse={system.permissions?.downloads !== false} />}
        </Suspense>
        </div>
      </ServerEventsContext.Provider>
    </BackgroundActiveContext.Provider>
  );
}
