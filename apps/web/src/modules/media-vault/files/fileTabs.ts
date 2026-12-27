export type FileView = 'list' | 'grid';

export interface FileTab {
  id: number;
  query: string;
  view: FileView;
}

export interface FileTabs {
  items: FileTab[];
  activeId: number;
  nextId: number;
}

// The URL describes only the active location. Never copy a preview, token,
// or other transient URL parameter into another tab or session storage.
export function folderQuery(params: URLSearchParams, path: string, sort: string): string {
  const next = new URLSearchParams({ path, sort });
  for (const key of ['q', 'author', 'tag', 'page']) {
    const value = params.get(key);
    if (value) next.set(key, value);
  }
  return next.toString();
}

export function tabPath(tab: FileTab) {
  return new URLSearchParams(tab.query).get('path') ?? '';
}

export function currentTab(tabs: FileTabs) {
  return tabs.items.find((tab) => tab.id === tabs.activeId) ?? tabs.items[0];
}

export function addTab(tabs: FileTabs | null, query: string, view: FileView): FileTabs {
  const id = tabs?.nextId ?? 1;
  return { items: [...(tabs?.items ?? []), { id, query, view }], activeId: id, nextId: id + 1 };
}

export function closeTab(tabs: FileTabs, id: number): FileTabs {
  const index = tabs.items.findIndex((tab) => tab.id === id);
  if (index < 0 || tabs.items.length === 1) return tabs;
  const items = tabs.items.filter((tab) => tab.id !== id);
  const activeId =
    tabs.activeId === id ? items[Math.min(index, items.length - 1)].id : tabs.activeId;
  return { ...tabs, items, activeId };
}

export function routeTabs(
  tabs: FileTabs | null,
  routeId: number | undefined,
  query: string,
  view: FileView,
  explicitLocation: boolean,
): FileTabs {
  if (!tabs) return addTab(null, query, view);
  if (!explicitLocation) return tabs;
  const bound = tabs.items.find((tab) => tab.id === routeId);
  if (bound) {
    return {
      ...tabs,
      activeId: bound.id,
      items: tabs.items.map((tab) => (tab.id === bound.id ? { ...tab, query } : tab)),
    };
  }
  // Incoming links from the library, history and command palette should not
  // overwrite a directory (or a filtered view) that is already open.
  const same = [currentTab(tabs), ...tabs.items].find((tab) => tab.query === query);
  return same ? { ...tabs, activeId: same.id } : addTab(tabs, query, view);
}

export function updateFolderTabs(
  tabs: FileTabs,
  oldPath: string,
  newPath: string | null,
): FileTabs {
  if (!oldPath) return tabs;
  const parent = oldPath.slice(0, Math.max(0, oldPath.lastIndexOf('/')));
  const items = tabs.items.map((tab) => {
    const path = tabPath(tab);
    if (path !== oldPath && !path.startsWith(oldPath + '/')) return tab;
    const params = new URLSearchParams(tab.query);
    if (newPath === null) {
      const fallback = parent.match(/^[a-z]:$/i)
        ? parent + '/'
        : parent || (oldPath.startsWith('/') ? '/' : '');
      return {
        ...tab,
        query: folderQuery(new URLSearchParams(), fallback, params.get('sort') || 'name-asc'),
      };
    }
    params.set('path', newPath + path.slice(oldPath.length));
    return { ...tab, query: params.toString() };
  });
  return { ...tabs, items };
}

export function readTabSession(raw: string | null, scope: string): FileTabs | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (data?.scope !== scope || !Array.isArray(data.items) || !data.items.length) return null;
    const ids = new Set<number>();
    const items: FileTab[] = [];
    for (const entry of data.items) {
      if (
        !Number.isSafeInteger(entry.id) ||
        entry.id < 1 ||
        ids.has(entry.id) ||
        typeof entry.query !== 'string' ||
        !['grid', 'list'].includes(entry.view)
      )
        return null;
      const params = new URLSearchParams(entry.query);
      if (!params.has('path')) return null;
      const query = folderQuery(params, params.get('path')!, params.get('sort') || 'name-asc');
      ids.add(entry.id);
      items.push({ id: entry.id, query, view: entry.view });
    }
    if (
      !ids.has(data.activeId) ||
      !Number.isSafeInteger(data.nextId) ||
      items.some((tab) => tab.id >= data.nextId)
    )
      return null;
    return { items, activeId: data.activeId, nextId: data.nextId };
  } catch {
    return null;
  }
}
