import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { isValidSort, parentRel, readRememberedPath, readSortCookie } from '../../../lib/files';
import { usePreferences } from '../../../lib/store';
import type { SystemInfo } from '../../../lib/types';
import {
  addTab,
  closeTab,
  currentTab,
  folderQuery,
  readTabSession,
  routeTabs,
  updateFolderTabs,
  type FileTab,
  type FileTabs,
  type FileView,
} from './fileTabs';

const SESSION_KEY = 'meridian.file-tabs.v1';

function readSession(scope: string) {
  try {
    return readTabSession(sessionStorage.getItem(SESSION_KEY), scope);
  } catch {
    return null;
  }
}

function fromRoute(tabs: FileTabs | null, input: URLSearchParams, id?: number) {
  const prefs = usePreferences.getState();
  const preview = input.get('preview');
  const path =
    input.get('path') ?? (preview ? parentRel(preview) : readRememberedPath() || prefs.filesPath);
  const sort = input.get('sort');
  const query = folderQuery(input, path, isValidSort(sort) ? sort : readSortCookie() || prefs.sort);
  const explicit = ['path', 'preview', 'sort', 'q', 'page', 'tag', 'author'].some((key) =>
    input.has(key),
  );
  return routeTabs(tabs, id, query, prefs.viewMode, explicit);
}

export function useFileTabs(system: SystemInfo) {
  const scope = system.workspaceId + (system.directoryOnly
    ? ':directories:' + system.remoteRoots.map(root => root.id).join(',')
    : system.localAccess ? ':local' : ':remote');
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const routeId = location.state?.fileTabId as number | undefined;
  const [frame, setFrame] = useState(() => {
    const initial = new URLSearchParams(params);
    if (system.directoryOnly && !initial.has('path') && !initial.has('preview')) initial.set('path', '');
    return { key: location.key, tabs: fromRoute(readSession(scope), initial, routeId) };
  });
  // Apply browser navigation before deriving the active query, so no request
  // runs against the previous tab's path with the new tab's filters.
  const tabs = frame.key === location.key ? frame.tabs : fromRoute(frame.tabs, params, routeId);
  const active = currentTab(tabs);
  const activeParams = new URLSearchParams(active.query);
  const path = activeParams.get('path') ?? '';
  const previewRel = params.get('preview') ?? '';

  useLayoutEffect(() => {
    if (frame.tabs !== tabs) setFrame({ key: location.key, tabs });
    if (routeId !== active.id || params.get('path') !== path) {
      const next = new URLSearchParams(active.query);
      const preview = params.get('preview');
      if (preview) next.set('preview', preview);
      setParams(next, { replace: true, state: { ...location.state, fileTabId: active.id } });
    }
  }, [active, frame, location, params, path, routeId, setParams, tabs]);

  useLayoutEffect(() => {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ scope, ...tabs }));
    } catch {
      // Storage is optional in private browsing and embedded WebViews.
    }
  }, [scope, tabs]);

  const apply = (next: FileTabs) => {
    if (next === tabs) return;
    setFrame({ key: location.key, tabs: next });
  };

  const commit = (
    changes: Record<string, string | null>,
    options: { replace?: boolean; state?: { previewFromList: boolean } } = {},
  ) => {
    const next = new URLSearchParams(active.query);
    if (previewRel) next.set('preview', previewRel);
    if (['sort', 'tag', 'author', 'q', 'path'].some((key) => key in changes)) next.delete('page');
    let resolvedPath = path;
    for (const [key, value] of Object.entries(changes)) {
      if (key === 'path') {
        if (value !== null) resolvedPath = value;
        continue;
      }
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    next.set('path', resolvedPath);
    setParams(next, {
      replace: options.replace ?? true,
      state: { ...options.state, fileTabId: active.id },
    });
  };

  const setView = (view: FileView) => {
    usePreferences.getState().setViewMode(view);
    apply({
      ...tabs,
      items: tabs.items.map((tab) => (tab.id === active.id ? { ...tab, view } : tab)),
    });
  };

  const open = (path: string) => {
    const query = folderQuery(new URLSearchParams(), path, activeParams.get('sort') || 'name-asc');
    apply(addTab(tabs, query, active.view));
  };

  return {
    active,
    items: tabs.items,
    params: activeParams,
    previewFromList: Boolean(location.state?.previewFromList),
    previewRel,
    commit,
    setView,
    open,
    select: (id: number) => apply({ ...tabs, activeId: id }),
    close: (id: number) => apply(closeTab(tabs, id)),
    duplicate: () => apply(addTab(tabs, active.query, active.view)),
    closeOthers: () => apply({ ...tabs, items: [active] }),
    folderChanged: (path: string, destination: string | null) =>
      apply(updateFolderTabs(tabs, path, destination)),
  };
}

// Only the active tab renders a list. Main is the shell's scrolling element,
// and may be shorter than the saved offset while an uncached page loads.
export function useFileTabScroll(items: FileTab[], active: FileTab, ready: boolean) {
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const open = new Set(items.map((tab) => tab.id));
    for (const key of positions.current.keys()) if (!open.has(Number(key.split(':', 1)[0]))) positions.current.delete(key);
  }, [items]);
  useLayoutEffect(() => {
    const key = active.id + ':' + active.view + ':' + active.query;
    const main = document.querySelector('main');
    if (!main) return;
    main.scrollTop = ready ? positions.current.get(key) ?? 0 : 0;
    if (!ready) return;
    const record = () => {
      const saved = positions.current;
      saved.delete(key);
      saved.set(key, main.scrollTop);
      if (saved.size > 100) saved.delete(saved.keys().next().value!);
    };
    main.addEventListener('scroll', record, { passive: true });
    return () => main.removeEventListener('scroll', record);
  }, [active.id, active.view, active.query, ready]);
}
