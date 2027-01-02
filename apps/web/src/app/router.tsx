import { lazy, Suspense, useEffect, useRef, type ReactNode } from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  type Location,
} from 'react-router-dom';
import { Skeleton } from '../components/ui/skeleton';
import type { SystemInfo } from '../lib/types';
import { hasMail, hasTaskManager } from '../lib/runtime';
import { visionVisible } from '../platform/registry';
import { AppShell } from '../platform/shell/AppShell';
import { MusicScope, type OfflineFallback } from '../modules/music/MusicScope';
import {
  isWatchBackgroundLocation,
  releaseLocalVideos,
} from '../modules/videos/navigationState';

const FilesPage = lazy(() => import('../modules/media-vault/files/FilesPage'));
const DownloadsPage = __DOWNLOADS__ ? lazy(() => import('../modules/media-vault/downloads/DownloadsPage')) : null;
const LibraryPage = __LIBRARY__ ? lazy(() => import('../modules/media-vault/library/LibraryPage')) : null;
const BooksPage = __BOOKS__ ? lazy(() => import('../modules/books/BooksPage')) : null;
const ReaderPage = __BOOKS__ ? lazy(() => import('../modules/books/ReaderPage')) : null;
const ClipboardPage = __CLIPBOARD__ ? lazy(() => import('../modules/media-vault/clipboard/ClipboardPage')) : null;
const VideosPage = __VIDEOS__ ? lazy(() => import('../modules/videos/VideosPage')) : null;
const OnlineVideos = __VIDEOS__ ? lazy(() => import('../modules/vod/OnlineVideos')) : null;
const LivePage = __VIDEOS__ ? lazy(() => import('../modules/live/LivePage')) : null;
const MusicPage = __MUSIC__ ? lazy(() => import('../modules/music/MusicPage')) : null;
const WatchPage = __VIDEOS__ ? lazy(() => import('../modules/videos/WatchPage')) : null;
const VisionPage = __VISION__ ? lazy(() => import('../modules/vision/VisionPage')) : null;
const MailPage = __MAIL__ ? lazy(() => import('../modules/mail/MailPage')) : null;
const GroupsPage = lazy(() => import('../modules/groups/GroupsPage'));
const SyncPage = lazy(() => import('../modules/groups/SyncPage'));
const TaskManagerPage = lazy(() => import('../modules/tasks/TaskManagerPage'));
const SettingsPage = lazy(() => import('../pages/settings/SettingsPage'));

function PageFallback() {
  return (
    <div className="space-y-4" role="status" aria-label="正在加载页面">
      <div className="space-y-2">
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-3 w-72 max-w-full" />
      </div>
      <Skeleton className="h-16 w-full" />
      <div className="space-y-2">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    </div>
  );
}

function Suspended({ children }: { children: ReactNode }) {
  return <Suspense fallback={<PageFallback />}>{children}</Suspense>;
}

/** Legacy `/files?...` links keep working and map onto the default files route. */
function LegacyFilesRedirect() {
  const location = useLocation();
  return <Navigate to={{ pathname: '/', search: location.search, hash: location.hash }} replace />;
}

function MainRoutes({
  system,
  inactive = false,
  location,
}: {
  system: SystemInfo;
  inactive?: boolean;
  location?: Location;
}) {
  const visionEnabled = visionVisible(system);
  return (
    <Routes location={location}>
      {ReaderPage && !system.directoryOnly && <Route path="books/:id" element={<Suspended><ReaderPage system={system} /></Suspended>} />}
      <Route element={<AppShell system={system} inactive={inactive} />}>
        <Route path="groups" element={<Suspended><GroupsPage /></Suspended>} />
        {!system.directoryOnly && <Route path="groups/sync" element={<Suspended><SyncPage /></Suspended>} />}
        {MailPage && hasMail() && (
          <Route path="mail" element={<Suspended><MailPage /></Suspended>} />
        )}
        {hasTaskManager() && (
          <Route path="tasks" element={<Suspended><TaskManagerPage /></Suspended>} />
        )}
        {BooksPage && <Route path="books" element={<Suspended><BooksPage /></Suspended>} />}
        {MusicPage && !system.directoryOnly && <Route path="music" element={<Suspended><MusicPage /></Suspended>} />}
        <Route
          index
          element={
            <Suspended>
              <FilesPage />
            </Suspended>
          }
        />
        {VideosPage && (
          <Route path="videos" element={<Suspended><VideosPage /></Suspended>} />
        )}
        {OnlineVideos && !system.directoryOnly && (
          <Route path="videos/online" element={<Suspended><OnlineVideos system={system} /></Suspended>} />
        )}
        {LivePage && !system.directoryOnly && (
          <Route path="live" element={<Suspended><LivePage system={system} /></Suspended>} />
        )}
        {DownloadsPage && (
          <Route path="downloads" element={<Suspended><DownloadsPage /></Suspended>} />
        )}
        {LibraryPage && (
          <Route path="library" element={<Suspended><LibraryPage /></Suspended>} />
        )}
        {ClipboardPage && (
          <Route path="clipboard" element={<Suspended><ClipboardPage /></Suspended>} />
        )}
        {VisionPage && visionEnabled && (
          <Route path="vision" element={<Suspended><VisionPage /></Suspended>} />
        )}
        <Route
          path="settings"
          element={
            <Suspended>
              <SettingsPage />
            </Suspended>
          }
        />
        <Route path="files" element={<LegacyFilesRedirect />} />
        {__DOWNLOADS__ && <Route path="tools" element={<Navigate to="/settings#tools" replace />} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

function VideoRoutes({ system }: { system: SystemInfo }) {
  const location = useLocation();
  const ignoreBackground = useRef(location.pathname === '/watch');
  if (location.pathname !== '/watch') ignoreBackground.current = false;

  const isWatch = location.pathname === '/watch';
  const state = location.state as { background?: unknown; localId?: unknown } | null;
  const background =
    isWatch && !ignoreBackground.current && isWatchBackgroundLocation(state?.background)
      ? state.background
      : undefined;
  const overlay = Boolean(background);
  const lastFocusRef = useRef<HTMLElement | null>(null);
  const wasOverlayRef = useRef(overlay);
  const localId =
    isWatch && typeof state?.localId === 'string' && state.localId ? state.localId : null;
  const previousLocalIdRef = useRef(localId);

  const rememberFocus = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return;
    const focusable = target.closest<HTMLElement>(
      'button, a[href], input, select, textarea, [tabindex], [role="button"]',
    );
    if (
      !focusable ||
      focusable.closest('[data-watch-foreground]') ||
      focusable.closest('[role="dialog"], [role="alertdialog"]')
    ) {
      return;
    }
    lastFocusRef.current = focusable;
  };

  useEffect(() => {
    const previousLocalId = previousLocalIdRef.current;
    if (previousLocalId && previousLocalId !== localId) {
      releaseLocalVideos(previousLocalId);
    }
    previousLocalIdRef.current = localId;
  }, [localId]);

  useEffect(() => {
    let frame = 0;
    const wasOverlay = wasOverlayRef.current;
    if (overlay && !wasOverlay) {
      const active = document.activeElement;
      if (
        !lastFocusRef.current &&
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        active.closest('[data-watch-background]') &&
        !active.closest('[data-watch-foreground]') &&
        !active.closest('[role="dialog"], [role="alertdialog"]')
      ) {
        lastFocusRef.current = active;
      }
    } else if (!overlay && wasOverlay) {
      const target = lastFocusRef.current;
      if (target?.isConnected && !target.closest('[inert]')) {
        frame = requestAnimationFrame(() => {
          if (target.isConnected && !target.closest('[inert]')) {
            target.focus({ preventScroll: true });
          }
        });
      }
    }
    wasOverlayRef.current = overlay;
    return () => {
      if (frame) cancelAnimationFrame(frame);
    };
  }, [overlay]);

  return (
    <>
      {!isWatch || overlay ? (
        <div
          data-watch-background=""
          className={overlay ? 'invisible pointer-events-none select-none' : undefined}
          aria-hidden={overlay ? true : undefined}
          inert={overlay ? true : undefined}
          onPointerDownCapture={overlay ? undefined : (event) => rememberFocus(event.target)}
          onFocusCapture={overlay ? undefined : (event) => rememberFocus(event.target)}
        >
          <MainRoutes
            system={system}
            inactive={overlay}
            location={background ?? location}
          />
        </div>
      ) : null}
      {isWatch && WatchPage ? (
        <div
          data-watch-foreground=""
          className={overlay ? 'fixed inset-0 z-50 overflow-hidden bg-background' : undefined}
        >
          <Routes location={location}>
            <Route
              path="watch"
              element={
                <Suspended>
                  <WatchPage system={system} />
                </Suspended>
              }
            />
          </Routes>
        </div>
      ) : null}
    </>
  );
}

function RouterContent({ system }: { system: SystemInfo }) {
  if (!__VIDEOS__) return <MainRoutes system={system} />;
  return <VideoRoutes system={system} />;
}

export function AppRouter({ system, offline }: { system: SystemInfo; offline?: OfflineFallback }) {
  return (
    <BrowserRouter>
      {__MUSIC__ && !system.directoryOnly
        ? <MusicScope key={system.workspaceId} system={system} offline={offline}><RouterContent system={system} /></MusicScope>
        : <RouterContent system={system} />}
    </BrowserRouter>
  );
}
