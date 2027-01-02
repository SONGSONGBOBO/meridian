import './files.css';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  useNavigate,
  useOutletContext,
} from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Database,
  Plus,
  SlidersHorizontal,
  ChevronRight,
  FilePlus,
  FolderOpen,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  Tag,
  TriangleAlert,
  Upload,
  X,
} from 'lucide-react';
import { ApiError, api, errorMessage } from '../../../lib/api';
import {
  SORT_OPTIONS,
  breadcrumbsFromPath,
  isPreviewable,
  isValidSort,
  parentRel,
  previewStub,
  rememberPath,
  rememberSort,
} from '../../../lib/files';
import { usePreferences } from '../../../lib/store';
import type {
  FileEntry,
  FileSort,
  LibraryItem,
  LibraryLocalFile,
  SystemInfo,
} from '../../../lib/types';
import { cn, copyText } from '../../../lib/utils';
import { PageHeader } from '../../../components/ui/page-header';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import { Select, type SelectOption } from '../../../components/ui/select';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { FileTable, FileTableSkeleton, sortLabel, sortMeta } from './FileTable';
import { FileGrid, FileGridSkeleton } from './FileGrid';
import { PreviewDialog } from './PreviewDialog';
import { scopeUnavailable } from './fileEditPolicy';
import { FileDetailDrawer } from './FileDetailDrawer';
import { TagDialog } from './TagDialog';
import { FileTabPanel } from './FileTabBar';
import { useFileTabs, useFileTabScroll } from './useFileTabs';
import { useUploads } from './useUploads';
import { useFileShare } from './ShareFile';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../../../components/ui/dropdown-menu';
import { folderClickProps } from './FileActions';
import { FileManageDialogs, type FileManageAction } from './FileManageDialogs';
import { useOpenVideo, videoItemFromFileEntry } from '../../videos/navigation';
import { useBackgroundActive } from '../../../platform/shell/AppShell';
import { useDocumentVisible } from '../../../hooks/useDocumentVisible';
import { SearchResultSummary } from '../../file-search/SearchResultSummary';
import { useFileSearchEngine } from '../../file-search/useFileSearchEngine';
import { useEffectiveFileSearchEngine } from '../../file-search/useEffectiveFileSearchEngine';
import { fileSearchStatusText } from '../../file-search/presentation';
import {
  describeFileIndexTarget,
  fileIndexSettingsPath,
} from '../../file-index/model';

const PAGE_SIZE = 100;
const ALL = '__all__';
type SortField = 'name' | 'size' | 'mtime';

function isLocationsPath(path: string): boolean {
  return path === '@locations' || path.startsWith('@locations/');
}

export default function FilesPage() {
  const system = useOutletContext<SystemInfo>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tabs = useFileTabs(system);
  const { active, params: searchParams, setView: setViewMode, previewRel, previewFromList, commit } = tabs;
  const viewMode = active.view;
  const setSortPref = usePreferences((state) => state.setSort);
  const setStoredPath = usePreferences((state) => state.setFilesPath);
  const path = searchParams.get('path') ?? '';
  const sortParam = searchParams.get('sort');
  const sort: FileSort = isValidSort(sortParam) ? sortParam : 'name-asc';
  const tag = searchParams.get('tag') ?? '';
  const author = searchParams.get('author') ?? '';
  const search = (searchParams.get('q') ?? '').trim();
  const page = Math.max(1, Math.min(1_000_000, Number.parseInt(searchParams.get("page") ?? "1", 10) || 1));
  const [drafts, setDrafts] = useState<Record<number, { path: string; search: string; value: string }>>({});
  const draft = drafts[active.id];
  const searchInput = draft?.path === path && draft.search === search ? draft.value : search;
  const setSearchInput = (value: string) =>
    setDrafts(current => ({ ...current, [active.id]: { path, search, value } }));
  // A draft survives tab switches, but not a submitted search or a closed tab.
  useEffect(() => {
    setDrafts(current => {
      const open = new Set(tabs.items.map(item => item.id));
      const keep = Object.entries(current).filter(([key, draft]) =>
        open.has(Number(key)) && (Number(key) !== active.id || (draft.path === path && draft.search === search)),
      );
      return keep.length === Object.keys(current).length ? current : Object.fromEntries(keep);
    });
  }, [tabs.items, active.id, path, search]);

  const [tagEntry, setTagEntry] = useState<FileEntry | null>(null);
  const [detailEntry, setDetailEntry] = useState<FileEntry | null>(null);
  const [detailReparsing, setDetailReparsing] = useState<number | null>(null);
  const [manageAction, setManageAction] = useState<FileManageAction | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const openVideo = useOpenVideo();
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const pageVisible = backgroundActive && documentVisible;
  const localAccess = system.localAccess === true;
  const searchPreference = useFileSearchEngine({
    workspaceId: system.workspaceId,
    localAccess,
  });
  const effectiveSearch = useEffectiveFileSearchEngine({
    workspaceId: system.workspaceId,
    configured: searchPreference.engine,
    localAccess,
    enabled: pageVisible && searchPreference.ready,
  });
  const mayTag = system.permissions?.write !== false;
  useEffect(() => {
    if (!mayTag) { setTagEntry(null); setManageAction(null); }
    else if (system.permissions?.delete === false) setManageAction(a => a?.type === 'delete' ? null : a);
  }, [mayTag, system.permissions?.delete]);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    rememberPath(path);
    const nav = document.querySelector<HTMLElement>('.file-toolbar nav');
    if (nav) nav.scrollLeft = nav.scrollWidth;
    setStoredPath(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    rememberSort(sort);
    setSortPref(sort);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort]);

  const [dragging, setDragging] = useState(false);
  const [blockedPath, setBlockedPath] = useState<string | null>(null);
  const blocked = blockedPath === path;
  useEffect(() => setBlockedPath(null), [path]);

  const forced = useRef(false);
  const consumeRefresh = () => {
    const refresh = forced.current;
    forced.current = false;
    return refresh || undefined;
  };
  const listingQ = useQuery({
    queryKey: ['files', 'list', path, sort, tag, author, page],
    queryFn: () =>
      api.files.list({
        refresh: consumeRefresh(),
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
        path,
        sort,
        tag: tag || undefined,
        author: author || undefined,
      }),
    enabled: !search && !blocked,
  });
  const matched = listingQ.data?.matched ?? 0;
  const pages = Math.max(1, Math.ceil(matched / PAGE_SIZE));
  useEffect(() => {
    if (!search && listingQ.data && page > pages) commit({ page: String(pages) });
  }, [search, listingQ.data, page, pages]);
  // Move the anchor only near an edge. Neighbouring previews use the current
  // window while the next one loads, including at the ends of the directory.
  const [anchor, setAnchor] = useState('');
  const around = anchor || previewRel;
  const navigationQ = useQuery({
    queryKey: ['files', 'navigation', path, sort, tag, author, around],
    queryFn: () => api.files.list({ path, sort, tag, author, limit: 1, navigation: true, around }),
    enabled: !blocked && !search && !!previewRel && pages > 1,
    placeholderData: (previous, q) =>
      q?.queryKey.slice(2, 6).every((v, i) => v === [path, sort, tag, author][i]) ? previous : undefined,
    gcTime: 15_000,
  });
  const searchQueryKey = useMemo(
    () =>
      [
        'files',
        'search',
        path,
        search,
        effectiveSearch.engine ?? 'blocked',
        system.workspaceId,
      ] as const,
    [effectiveSearch.engine, path, search, system.workspaceId],
  );
  const searchActive =
    Boolean(search) &&
    pageVisible &&
    searchPreference.ready &&
    !effectiveSearch.checking &&
    effectiveSearch.engine !== null;
  const searchQ = useQuery({
    queryKey: searchQueryKey,
    queryFn: ({ signal }) =>
      api.files.search(
        {
          path,
          q: search,
          limit: 200,
          refresh: consumeRefresh(),
          engine: effectiveSearch.engine ?? undefined,
        },
        signal,
      ),
    enabled: !blocked && searchActive,
  });
  useEffect(() => {
    if (search && !searchActive) {
      void queryClient.cancelQueries({ queryKey: searchQueryKey, exact: true });
    }
    return () => {
      void queryClient.cancelQueries({ queryKey: searchQueryKey, exact: true });
    };
  }, [queryClient, search, searchActive, searchQueryKey]);
  const facetsQ = useQuery({
    queryKey: ['files', 'facets'],
    queryFn: api.files.facets,
    staleTime: 10_000,
  });

  const searchChecking =
    Boolean(search) && (!searchPreference.ready || effectiveSearch.checking);
  const searchBlocked =
    Boolean(search) &&
    searchPreference.ready &&
    !effectiveSearch.checking &&
    effectiveSearch.engine === null;
  const searchData = searchActive ? searchQ.data : undefined;
  const error = search ? (searchActive ? searchQ.error : null) : listingQ.error;
  const denied = blocked || scopeUnavailable(error instanceof ApiError ? error.status : undefined);
  useEffect(() => {
    if (!denied) return;
    setManageAction(null);
    setTagEntry(null);
    setDetailEntry(null);
    if (!blocked) setBlockedPath(path);
    queryClient.removeQueries({
      predicate: ({ queryKey }) => queryKey[0] === 'files' && queryKey[2] === path,
    });
  }, [denied, blocked, path, queryClient]);
  const entries: FileEntry[] = denied ? [] : search
    ? searchActive
      ? (searchData?.items ?? [])
      : []
    : (listingQ.data?.entries ?? []);
  const isLoading = search
    ? searchChecking || (searchActive && searchQ.isPending)
    : listingQ.isPending;
  useFileTabScroll(tabs.items, active, !isLoading || denied);
  const total = search
    ? searchActive
      ? (searchData?.total ?? 0)
      : 0
    : (listingQ.data?.total ?? 0);
  const filtered = !search && Boolean(listingQ.data?.filtered);
  const diskRootTarget = useMemo(() => {
    if (!localAccess || isLocationsPath(path)) return null;
    try {
      const target = describeFileIndexTarget(path, system);
      return target.confirmation === 'volume' ? target : null;
    } catch {
      return null;
    }
  }, [localAccess, path, system]);
  const searchStatusText = search
    ? fileSearchStatusText({
        checking: searchChecking,
        blocked: searchBlocked,
        error: Boolean(searchQ.isError),
        fetching: searchQ.isFetching,
        pageVisible,
        response: searchData,
        diskRoot: Boolean(diskRootTarget),
      })
    : '';
  const openIndexSettings = (targetPath = path) => {
    navigate(fileIndexSettingsPath(targetPath));
  };
  const rootName = listingQ.data?.rootName ?? system?.shareRootName ?? '';
  const writable = !denied && !search && Boolean(listingQ.data?.writable) && (system?.permissions?.write ?? true);
  const isLocationsView =
    !search && (path === '@locations' || listingQ.data?.path === '@locations');
  const crumbs =
    !search && listingQ.data?.breadcrumbs
      ? listingQ.data.breadcrumbs
      : breadcrumbsFromPath(path, rootName || '共享空间');
  const displayCrumbs = isLocationsView
    ? [{ name: '位置', path: '@locations' }]
    : crumbs;

  const tagOptions: SelectOption[] = useMemo(
    () => [
      { value: ALL, label: '全部标签' },
      ...(facetsQ.data?.tags ?? []).map((item) => ({
        value: item.name,
        label: item.name,
        hint: `${item.count} 个文件`,
      })),
    ],
    [facetsQ.data],
  );
  const authorOptions: SelectOption[] = useMemo(
    () => [
      { value: ALL, label: '全部作者' },
      ...(facetsQ.data?.authors ?? []).map((item) => ({
        value: item.name,
        label: item.name,
        hint: `${item.count} 条`,
      })),
    ],
    [facetsQ.data],
  );
  const sortOptions: SelectOption[] = useMemo(
    () => SORT_OPTIONS.map((item) => ({ value: item.value, label: item.label })),
    [],
  );

  const openDir = (target: string, push = true) => {
    commit(
      { path: target, tag: null, author: null, q: null, preview: null },
      { replace: !push },
    );
  };

  const closePreview = () => {
    if (previewFromList) {
      navigate(-1);
    } else {
      commit({ preview: null }, { replace: true });
    }
  };

  const openPreview = (entry: FileEntry) => {
    commit(
      { preview: entry.path },
      { replace: false, state: { previewFromList: true } },
    );
  };

  const goBack = () => {
    if (search) {
      commit({ q: null, preview: null });
      return;
    }
    const parent = listingQ.data?.parent;
    if (parent !== null && parent !== undefined) {
      openDir(parent, false);
    }
  };

  const clearFilters = () => commit({ tag: null, author: null, preview: null });
  const clearSearch = () => {
    setSearchInput('');
    commit({ q: null, preview: null });
  };
  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const value = searchInput.trim();
    if (!value) {
      if (search) commit({ q: null, preview: null });
      return;
    }
    commit({ q: value, preview: null });
  };

  const changeSort = (value: string) => {
    if (!isValidSort(value)) return;
    rememberSort(value);
    setSortPref(value);
    commit({ sort: value, preview: null });
  };

  const handleSortField = (field: SortField) => {
    if (search) return;
    const meta = sortMeta(sort);
    let next: FileSort;
    if (meta.field === field) {
      next = `${field}-${meta.dir === 'asc' ? 'desc' : 'asc'}` as FileSort;
    } else if (field === 'name') {
      next = 'name-asc';
    } else if (field === 'size') {
      next = 'size-desc';
    } else {
      next = 'mtime-desc';
    }
    changeSort(next);
  };

  const triggerDownload = (entry: FileEntry) => {
    const link = document.createElement('a');
    link.href = api.files.rawUrl(entry.path, { download: true });
    link.download = entry.name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const {share: copyLink, dialog: shareDialog} = useFileShare(system);

  const copyPath = (entry: FileEntry) => {
    void copyText(entry.path).then((ok) => {
      if (ok) toast.success('已复制路径', { description: entry.path });
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };

  const openEntry = (entry: FileEntry) => {
    if (entry.isDir) {
      openDir(entry.path);
      return;
    }
    if (__VIDEOS__ && entry.kind === 'video') {
      const item = videoItemFromFileEntry(entry);
      if (item) {
        openVideo(item);
        return;
      }
    }
    if (isPreviewable(entry.kind)) {
      openPreview(entry);
    } else {
      triggerDownload(entry);
    }
  };

  const filterTag = (entry: FileEntry, tagName: string) => {
    if (search) {
      commit({
        path: parentRel(entry.path),
        tag: tagName,
        author: null,
        q: null,
        preview: null,
      });
    } else {
      commit({ tag: tagName, preview: null });
    }
  };

  const filterAuthor = (entry: FileEntry, authorName: string) => {
    if (search) {
      commit({
        path: parentRel(entry.path),
        author: authorName,
        tag: null,
        q: null,
        preview: null,
      });
    } else {
      commit({ author: authorName, preview: null });
    }
  };

  const previewEntry: FileEntry | null = previewRel
    ? entries.find((entry) => entry.path === previewRel) ?? previewStub(previewRel)
    : null;

  const windowPaths = navigationQ.data?.previewPaths;
  const windowPosition = windowPaths?.indexOf(previewRel) ?? -1;
  const windowTotal = navigationQ.data?.previewTotal ?? windowPaths?.length ?? 0;
  useEffect(() => {
    if (!previewRel || search || pages <= 1) { setAnchor(''); return; }
    if (!anchor || (!navigationQ.isPlaceholderData && windowPaths && (windowPosition < 0 ||
      (windowTotal > windowPaths.length && (windowPosition < 4 || windowPosition >= windowPaths.length - 4))))) {
      setAnchor(previewRel);
    }
  }, [previewRel, search, pages, anchor, navigationQ.isPlaceholderData, windowPaths, windowPosition, windowTotal]);
  const inWindow = !search && pages > 1 && windowPosition >= 0 && windowTotal > 0;
  const previewPaths = useMemo(() => {
    if (!previewRel) return [];
    if (inWindow && windowPaths) return windowPaths;
    const dir = parentRel(previewRel);
    return entries.filter(
      entry => !entry.isDir && isPreviewable(entry.kind) && parentRel(entry.path) === dir,
    ).map(entry => entry.path);
  }, [entries, previewRel, inWindow, windowPaths]);
  const localIndex = previewRel ? previewPaths.indexOf(previewRel) : -1;
  const previewTotal = inWindow ? windowTotal : previewPaths.length;
  const previewIndex = inWindow && navigationQ.data?.previewIndex != null
    ? (navigationQ.data.previewIndex + localIndex - Math.floor(previewPaths.length / 2) + previewTotal) % previewTotal
    : localIndex;
  const adjacent = (step: number) => {
    if (previewIndex < 0 || previewTotal < 2) return null;
    const pos = localIndex + step;
    if (previewPaths.length < previewTotal && (pos < 0 || pos >= previewPaths.length)) return null;
    const target = previewPaths[(pos + previewPaths.length) % previewPaths.length];
    return entries.find(entry => entry.path === target) ?? previewStub(target);
  };
  const prevPreview = adjacent(-1);
  const nextPreview = adjacent(1);
  const switchPreview = (target: FileEntry | null) => {
    if (!target) return;
    commit(
      { preview: target.path },
      { replace: true, state: previewFromList ? { previewFromList: true } : undefined },
    );
  };

  const openDetailPreview = (entry: FileEntry) => {
    const target = entries.find((item) => item.path === entry.path) ?? entry;
    setDetailEntry(null);
    if (__VIDEOS__ && target.kind === 'video') {
      const item = videoItemFromFileEntry(target);
      if (item) {
        openVideo(item);
        return;
      }
    }
    if (previewRel) {
      switchPreview(target);
    } else {
      openPreview(target);
    }
  };

  const playLocalFileFromDetail = (file: LibraryLocalFile) => {
    const existing = entries.find((entry) => entry.path === file.fileRel);
    const entry: FileEntry = existing ?? {
      ...previewStub(file.fileRel),
      name: file.fileName,
      size: file.size ?? 0,
    };
    openDetailPreview(entry);
  };

  const reparseFromDetail = async (item: LibraryItem) => {
    if (detailReparsing !== null) return;
    setDetailReparsing(item.id);
    try {
      await api.parse.enqueue([item.webpageUrl]);
      toast.success('已加入解析队列', {
        description: '正在跳转到下载页，解析完成后可选择格式下载。',
      });
      void queryClient.invalidateQueries({ queryKey: ['parse'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      setDetailEntry(null);
      navigate('/downloads');
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDetailReparsing(null);
    }
  };

  const downloadLibraryItem = (item: LibraryItem) => {
    setDetailEntry(null);
    navigate(`/downloads?${new URLSearchParams({ url: item.webpageUrl }).toString()}`);
  };

  const canGoBack =
    Boolean(search) || (listingQ.data?.parent !== null && listingQ.data?.parent !== undefined);

  const invalidateFileQueries = () => {
    void queryClient.invalidateQueries({ queryKey: ['files'] });
    void queryClient.invalidateQueries({ queryKey: ['library'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const handleManageSuccess = (action: FileManageAction, resultPath: string | null) => {
    if (action.type === 'rename' && resultPath && action.entry.isDir) {
      tabs.folderChanged(action.entry.path, resultPath);
    }
    if (action.type === 'delete' && action.entry.isDir) {
      tabs.folderChanged(action.entry.path, null);
    }
    if (action.type === 'rename' && resultPath) {
      if (previewRel === action.entry.path) {
        commit({ preview: resultPath }, { replace: true });
      } else if (previewRel.startsWith(`${action.entry.path}/`)) {
        commit({ preview: null }, { replace: true });
      }
    }
    if (
      action.type === 'delete' &&
      (previewRel === action.entry.path || previewRel.startsWith(`${action.entry.path}/`))
    ) {
      commit({ preview: null }, { replace: true });
    }
    if (
      (action.type === 'delete' || action.type === 'rename') &&
      detailEntry &&
      (detailEntry.path === action.entry.path ||
        detailEntry.path.startsWith(`${action.entry.path}/`))
    ) {
      setDetailEntry(null);
    }
    invalidateFileQueries();
  };

  const { uploadFiles, uploading, uploadPanel } = useUploads(path, writable, system.maxUploadBytes, system.resumableUploadBytes);

  const refresh = () => {
    forced.current = true;
    void queryClient.invalidateQueries({ queryKey: ['files'] });
  };

  const emptyContent = () => {
    if (search) {
      if (searchBlocked || searchData?.engine === 'none') {
        const title =
          searchPreference.engine === 'everything'
            ? 'Everything 未就绪'
            : searchPreference.engine === 'index'
              ? '文件索引不可用'
              : '未执行文件搜索';
        return (
          <EmptyState
            icon={<Database size={22} aria-hidden="true" />}
            title={title}
            description={
              searchPreference.engine === 'everything'
                ? '当前未执行磁盘搜索。可检查本机 Everything 配置，或改用目录搜索。'
                : '当前来源不可用，未隐式遍历磁盘。可先建立文件索引，或改用目录搜索。'
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {localAccess && searchPreference.engine !== 'directory' ? (
                  <Button
                    variant="soft"
                    size="sm"
                    onClick={() => searchPreference.setEngine('directory')}
                  >
                    改用目录搜索
                  </Button>
                ) : null}
                {localAccess ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => openIndexSettings(path)}
                  >
                    打开搜索与索引
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" onClick={clearSearch}>
                  清除搜索
                </Button>
              </div>
            }
          />
        );
      }
      const diskRootNoIndex =
        Boolean(diskRootTarget) &&
        searchPreference.engine !== 'index' &&
        searchData?.engine !== 'index';
      return (
        <EmptyState
          icon={<Search size={22} aria-hidden="true" />}
          title={
            diskRootNoIndex
              ? `磁盘根目录没有找到「${search}」`
              : `没有找到包含「${search}」的文件`
          }
          description={
            diskRootNoIndex
              ? '磁盘根目录不会自动递归扫描。可以进入更具体的目录，或手动为该磁盘建立文件索引。'
              : '试试更短的关键词，或清除搜索后按目录浏览。'
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {diskRootNoIndex && localAccess ? (
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => openIndexSettings(path)}
                >
                  <Database size={13} aria-hidden="true" />
                  为此磁盘建立索引
                </Button>
              ) : null}
              <Button variant="secondary" size="sm" onClick={clearSearch}>
                清除搜索
              </Button>
            </div>
          }
        />
      );
    }
    if (filtered) {
      return (
        <EmptyState
          icon={<Tag size={22} aria-hidden="true" />}
          title="没有符合筛选条件的文件"
          description="标签和作者可以同时筛选，结果取交集。筛选只作用于当前目录的顶层文件，子文件夹会暂时隐藏。"
          action={
            <Button variant="secondary" size="sm" onClick={clearFilters}>
              <X size={13} aria-hidden="true" />
              清除筛选
            </Button>
          }
        />
      );
    }
    return (
      <EmptyState
        icon={<FolderOpen size={22} aria-hidden="true" />}
        title="这个文件夹是空的"
        description={
          writable
            ? '这个位置暂时没有文件；可以上传文件、新建文件夹或文本文件，也可以返回上一级浏览其他位置。'
            : '这个位置暂时没有文件；可以返回上一级，或通过「位置」切换磁盘 / 共享路径。'
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {writable ? (
              <>
                <Button
                  variant="soft"
                  size="sm"
                  loading={uploading}
                  onClick={() => uploadInputRef.current?.click()}
                >
                  {!uploading ? <Upload size={13} aria-hidden="true" /> : null}
                  上传文件
                </Button>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => setManageAction({ type: 'new-text' })}
                >
                  <FilePlus size={13} aria-hidden="true" />
                  新建文本
                </Button>
              </>
            ) : null}
            <Button variant="soft" size="sm" onClick={() => openDir('@locations')}>
              查看位置
            </Button>
            {__DOWNLOADS__ && system.permissions?.downloads !== false && (
              <Button variant="ghost" size="sm" onClick={() => navigate('/downloads')}>
                去下载
              </Button>
            )}
          </div>
        }
      />
    );
  };

  if (denied) {
    return (
      <FileTabPanel tabs={tabs} system={system}>
        <EmptyState
          icon={<TriangleAlert size={22} aria-hidden="true" />}
          title="目录不可用"
          description="目录可能已移动、被删除，或主机已撤销访问权限。"
          action={
            <div className="flex gap-2">
              <Button size="sm" onClick={() => openDir('@locations')}>查看位置</Button>
              <Button size="sm" variant="outline" onClick={() => setBlockedPath(null)}>重试</Button>
            </div>
          }
        />
      </FileTabPanel>
    );
  }

  const actionHandlers = {
    onAddBook: __BOOKS__ && !system.directoryOnly && (system.permissions?.write ?? true)
      ? (entry: FileEntry) => navigate('/books', { state: { source: { path: entry.path, name: entry.name } } })
      : undefined,
    onOpenTab: tabs.open,
    onOpen: openEntry,
    onOpenDir: (target: string) => openDir(target),
    onFilterTag: filterTag,
    onFilterAuthor: filterAuthor,
    onEditTags: mayTag ? (entry: FileEntry) => setTagEntry(entry) : undefined,
    onDownload: triggerDownload,
    onCopyLink: copyLink,
    onCopyPath: copyPath,
    onShowDetails: (entry: FileEntry) => setDetailEntry(entry),
    onRename: (entry: FileEntry) => setManageAction({ type: 'rename', entry }),
    onDelete: system?.permissions && !system.permissions.delete ? undefined : (entry: FileEntry) => setManageAction({ type: 'delete', entry }),
    onEditText: (entry: FileEntry) => setManageAction({ type: 'edit', entry }),
    canWrite: writable,
  };

  return (
    <div
      className="file-workspace relative space-y-4"
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        const allowed = writable && !uploading;
        event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
        setDragging(allowed);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDragging(false);
        }
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (!writable || uploading) return;
        if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
          toast.error('请拖入文件，暂不支持整文件夹上传');
          return;
        }
        void uploadFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {dragging && writable && (
        <div className="pointer-events-none absolute inset-0 z-30 rounded-lg border-2 border-dashed border-accent bg-background/90">
          <div className="sticky top-8 flex flex-col items-center gap-2 p-8 text-center text-sm font-medium">
            <Upload size={24} className="text-accent" aria-hidden="true" />
            <span className="break-all">松开以上传到 {path || '共享根目录'}</span>
          </div>
        </div>
      )}
      <div className="compact-only file-controls">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {isLocationsView ? '位置' : search ? '搜索结果' : rootName}
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            {system.permissions?.write === false ? '只读' : !isLoading && !search ? matched + ' 项' : ''}
          </span>
        </span>
        <IconButton label="刷新" onClick={refresh}><RefreshCw size={17} /></IconButton>
        {writable && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label="上传或新建" variant="soft"><Plus size={21} /></IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={uploading} onSelect={() => uploadInputRef.current?.click()}>
              <Upload />上传文件
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setManageAction({ type: 'mkdir' })}><FolderPlus />新建文件夹</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setManageAction({ type: 'new-text' })}><FilePlus />新建文本</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {uploadPanel}
      <PageHeader
        title="文件"
        description={
          system?.localAccess === false
            ? `共享文件 · ${rootName || '共享目录'} · ${!system.permissions || system.permissions.write
                ? system.permissions?.delete === false ? '可上传和编辑' : '可上传、编辑和删除'
                : '只读，增删文件需主机授权'}`
            : isLocationsView
              ? '本机位置 · 可访问全部磁盘、根目录、个人目录与配置的共享路径；仅共享空间与已配置共享路径内支持增删改。'
              : `文件系统 · ${rootName || '共享空间'}。可拖入文件上传，在更多操作中管理文件。共享目录之外只读。`
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {writable ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={uploading}
                  onClick={() => uploadInputRef.current?.click()}
                >
                  {!uploading ? <Upload size={14} aria-hidden="true" /> : null}
                  上传文件
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setManageAction({ type: 'mkdir' })}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                  新建文件夹
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setManageAction({ type: 'new-text' })}
                >
                  <FilePlus size={14} aria-hidden="true" />
                  新建文本
                </Button>
              </>
            ) : null}
            {localAccess && !search && !isLocationsView ? (
              <Button
                variant="soft"
                size="sm"
                onClick={() => openIndexSettings(path)}
              >
                <Database size={14} aria-hidden="true" />
                索引此目录
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" onClick={refresh}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      <input
        ref={uploadInputRef}
        type="file"
        multiple
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void uploadFiles(files);
        }}
      />

      <FileTabPanel tabs={tabs} system={system}>
        <div className="file-toolbar space-y-3 border-b border-border p-3 sm:p-4">
          <div className="flex flex-wrap items-center gap-2">
            <IconButton
              label={search ? '清除搜索' : '返回上一级'}
              variant="secondary"
              size="sm"
              onClick={goBack}
              disabled={!canGoBack}
            >
              <ArrowLeft size={15} aria-hidden="true" />
            </IconButton>
            <nav
              className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5"
              aria-label="当前路径"
            >
              {search ? (
                <>
                  <span className="rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground">
                    {rootName || '共享空间'}
                  </span>
                  <ChevronRight size={12} className="text-subtle-foreground" aria-hidden="true" />
                  <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent">
                    搜索「{search}」
                  </span>
                </>
              ) : (
                <>
                  {displayCrumbs[0]?.path !== '@locations' ? (
                    <span className="inline-flex min-w-0 items-center gap-0.5">
                      <button
                        type="button"
                        {...folderClickProps('@locations', openDir, tabs.open)}
                        className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                        title="位置：本机磁盘、个人目录与共享路径"
                      >
                        <HardDrive size={12} aria-hidden="true" />
                        位置
                      </button>
                      <ChevronRight
                        size={12}
                        className="shrink-0 text-subtle-foreground"
                        aria-hidden="true"
                      />
                    </span>
                  ) : null}
                  {displayCrumbs.map((crumb, index) => {
                    const last = index === displayCrumbs.length - 1;
                    return (
                      <span
                        key={`${crumb.path}-${index}`}
                        className="inline-flex min-w-0 items-center gap-0.5"
                      >
                        {index > 0 ? (
                          <ChevronRight
                            size={12}
                            className="shrink-0 text-subtle-foreground"
                            aria-hidden="true"
                          />
                        ) : null}
                        <button
                          type="button"
                          {...folderClickProps(crumb.path, openDir, tabs.open)}
                          aria-current={last ? 'page' : undefined}
                          className={cn(
                            'max-w-[10rem] truncate rounded-sm px-1.5 py-0.5 text-xs transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
                            last ? 'font-medium text-foreground' : 'text-muted-foreground',
                          )}
                        >
                          {crumb.name}
                        </button>
                      </span>
                    );
                  })}
                </>
              )}
            </nav>
            <div
              className="flex items-center gap-0.5 rounded-md border border-border bg-muted/50 p-0.5"
              role="group"
              aria-label="视图方式"
            >
              <IconButton
                label="列表视图"
                size="sm"
                variant={viewMode === 'list' ? 'secondary' : 'ghost'}
                aria-pressed={viewMode === 'list'}
                onClick={() => setViewMode('list')}
                className={viewMode === 'list' ? 'shadow-xs' : undefined}
              >
                <List size={15} aria-hidden="true" />
              </IconButton>
              <IconButton
                label="网格视图"
                size="sm"
                variant={viewMode === 'grid' ? 'secondary' : 'ghost'}
                aria-pressed={viewMode === 'grid'}
                onClick={() => setViewMode('grid')}
                className={viewMode === 'grid' ? 'shadow-xs' : undefined}
              >
                <LayoutGrid size={15} aria-hidden="true" />
              </IconButton>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <form
              className="relative w-full min-w-0 sm:w-auto sm:max-w-md sm:flex-1"
              onSubmit={submitSearch}
              role="search"
            >
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
                aria-hidden="true"
              />
              <Input
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder={
                  search
                    ? `搜索「${search}」`
                    : effectiveSearch.engine === 'index'
                      ? '搜索当前文件索引…'
                      : effectiveSearch.engine === 'everything'
                        ? '搜索主共享根（Everything）…'
                        : diskRootTarget && effectiveSearch.engine !== 'directory'
                          ? '搜索当前层；磁盘根不自动深扫…'
                          : '搜索当前目录及子目录…'
                }
                enterKeyHint="search"
                aria-label="按文件名搜索"
                spellCheck={false}
                className="h-8 pl-8 pr-8 text-xs"
              />
              {searchInput ? (
                <button
                  type="button"
                  className="absolute right-2 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => {
                    setSearchInput('');
                    if (search) clearSearch();
                  }}
                  aria-label="清空搜索"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}
            </form>

            {search ? (
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span>{searchStatusText}</span>
                <Button variant="ghost" size="sm" onClick={clearSearch}>
                  清除搜索
                </Button>
              </div>
            ) : (
              <>
                <IconButton label="筛选和排序" className="compact-only" variant={tag || author || showFilters ? 'soft' : 'secondary'}
                  aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
                  <SlidersHorizontal size={17} />
                </IconButton>
                <div className={cn('file-filters', showFilters && 'is-open')}>
                <Select
                  value={tag || ALL}
                  onValueChange={(value) =>
                    commit({ tag: value === ALL ? null : value, preview: null })
                  }
                  options={tagOptions}
                  ariaLabel="按标签筛选"
                  size="sm"
                  className="w-[calc(50%-0.25rem)] sm:w-auto sm:max-w-[11rem]"
                />
                <Select
                  value={author || ALL}
                  onValueChange={(value) =>
                    commit({ author: value === ALL ? null : value, preview: null })
                  }
                  options={authorOptions}
                  ariaLabel="按作者筛选"
                  size="sm"
                  className="w-[calc(50%-0.25rem)] sm:w-auto sm:max-w-[11rem]"
                />
                <Select
                  value={sort}
                  onValueChange={changeSort}
                  options={sortOptions}
                  ariaLabel="排序方式"
                  size="sm"
                  className="w-[calc(50%-0.25rem)] sm:w-auto sm:max-w-[12rem]"
                />
                {tag || author ? (
                  <Button variant="ghost" size="sm" onClick={clearFilters}>
                    <X size={13} aria-hidden="true" />
                    清除筛选
                  </Button>
                ) : null}
                </div>
              </>
            )}
          </div>
        </div>

        {search ? (
          <div className="px-3 pt-3">
            <SearchResultSummary
              response={searchData}
              requestedEngine={
                searchPreference.ready
                  ? (effectiveSearch.engine ?? effectiveSearch.configured)
                  : null
              }
              configuredEngine={searchPreference.engine}
              path={path}
              system={system}
              loading={
                searchChecking ||
                (searchActive && searchQ.isFetching && !searchData)
              }
              notice={searchBlocked ? effectiveSearch.notice : undefined}
              actions={
                localAccess &&
                diskRootTarget &&
                searchData?.engine !== 'index' &&
                entries.length > 0 ? (
                  <Button
                    variant="soft"
                    size="sm"
                    onClick={() => openIndexSettings(path)}
                  >
                    <Database size={13} aria-hidden="true" />
                    为此磁盘建立索引
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : null}

        {error ? (
          <ErrorState title="无法读取这个目录" message={errorMessage(error)} onRetry={refresh} />
        ) : isLoading ? (
          viewMode === 'list' ? (
            <FileTableSkeleton />
          ) : (
            <div className="p-3">
              <FileGridSkeleton />
            </div>
          )
        ) : entries.length === 0 ? (
          emptyContent()
        ) : viewMode === 'list' ? (
          <FileTable
            entries={entries}
            sort={sort}
            searchMode={Boolean(search)}
            onSortField={handleSortField}
            {...actionHandlers}
          />
        ) : (
          <div className="p-3">
            <FileGrid entries={entries} searchMode={Boolean(search)} {...actionHandlers} />
          </div>
        )}

        {!isLoading && !error && entries.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
            <span>
              {search
                ? `在 /${searchData?.path ?? path ?? ''} 下找到 ${total} 项`
                : filtered
                  ? `筛选后 ${matched} 项 · 原目录共 ${total} 项`
                  : `共 ${matched} 项`}
            </span>
            {!search && pages > 1 ? (
              <nav aria-label="文件分页" className="flex items-center gap-2">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => commit({ page: String(page - 1) })}>上一页</Button>
                <span>{page} / {pages}</span>
                <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => commit({ page: String(page + 1) })}>下一页</Button>
              </nav>
            ) : null}
            {!search ? <span>排序：{sortLabel(sort)}</span> : null}
          </div>
        ) : null}
      </FileTabPanel>

      <PreviewDialog
        entry={backgroundActive ? previewEntry : null}
        index={previewIndex}
        total={previewTotal}
        canPrev={Boolean(prevPreview)}
        canNext={Boolean(nextPreview)}
        onPrev={() => switchPreview(prevPreview)}
        onNext={() => switchPreview(nextPreview)}
        onClose={closePreview}
        onDownload={triggerDownload}
        onEditTags={actionHandlers.onEditTags}
        onCopyLink={copyLink}
        onOpenDetails={(entry) => setDetailEntry(entry)}
      />
      <FileDetailDrawer
        entry={backgroundActive ? detailEntry : null}
        onOpenChange={(open) => {
          if (!open) setDetailEntry(null);
        }}
        onPreview={openDetailPreview}
        onDownload={(entry) => {
          setDetailEntry(null);
          triggerDownload(entry);
        }}
        onCopyLink={copyLink}
        onCopyPath={copyPath}
        onEditTags={mayTag ? (entry) => {
          setDetailEntry(null);
          setTagEntry(entry);
        } : undefined}
        onReparse={(item) => void reparseFromDetail(item)}
        reparsing={detailReparsing !== null}
        onDownloadLibrary={downloadLibraryItem}
        onPlayLocalFile={playLocalFileFromDetail}
        onOpenLocalDir={(file) => {
          setDetailEntry(null);
          openDir(parentRel(file.fileRel));
        }}
      />
      {shareDialog}
      <TagDialog
        entry={backgroundActive ? tagEntry : null}
        open={backgroundActive && Boolean(tagEntry)}
        onOpenChange={(open) => {
          if (!open) setTagEntry(null);
        }}
      />
      <FileManageDialogs
        action={backgroundActive ? manageAction : null}
        directoryPath={path}
        onClose={() => setManageAction(null)}
        onSuccess={handleManageSuccess}
      />
    </div>
  );
}
