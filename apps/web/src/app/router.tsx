import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Skeleton } from '../components/ui/skeleton';
import type { SystemInfo } from '../lib/types';
import { hasTaskManager } from '../lib/runtime';
import { AppShell } from '../platform/shell/AppShell';

const FilesPage = lazy(() => import('../modules/media-vault/files/FilesPage'));
const DownloadsPage = __DOWNLOADS__ ? lazy(() => import('../modules/media-vault/downloads/DownloadsPage')) : null;
const LibraryPage = __LIBRARY__ ? lazy(() => import('../modules/media-vault/library/LibraryPage')) : null;
const BooksPage = __BOOKS__ ? lazy(() => import('../modules/books/BooksPage')) : null;
const ReaderPage = __BOOKS__ ? lazy(() => import('../modules/books/ReaderPage')) : null;
const ClipboardPage = __CLIPBOARD__ ? lazy(() => import('../modules/media-vault/clipboard/ClipboardPage')) : null;
const GroupsPage = lazy(() => import('../modules/groups/GroupsPage'));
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

export function AppRouter({ system }: { system: SystemInfo }) {
  return (
    <BrowserRouter>
      <Routes>
        {ReaderPage && <Route path="books/:id" element={<Suspended><ReaderPage system={system} /></Suspended>} />}
        <Route element={<AppShell system={system} />}>
          <Route path="groups" element={<Suspended><GroupsPage /></Suspended>} />
          {hasTaskManager() && (
            <Route path="tasks" element={<Suspended><TaskManagerPage /></Suspended>} />
          )}
          {BooksPage && <Route path="books" element={<Suspended><BooksPage /></Suspended>} />}
          <Route
            index
            element={
              <Suspended>
                <FilesPage />
              </Suspended>
            }
          />
          {DownloadsPage && (
            <Route path="downloads" element={<Suspended><DownloadsPage /></Suspended>} />
          )}
          {LibraryPage && (
            <Route path="library" element={<Suspended><LibraryPage /></Suspended>} />
          )}
          {ClipboardPage && (
            <Route path="clipboard" element={<Suspended><ClipboardPage /></Suspended>} />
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
    </BrowserRouter>
  );
}
