import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  useLocation,
  useNavigate,
  useOutletContext,
  useSearchParams,
} from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronRight,
  FolderOpen,
  HardDrive,
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  Tag,
  TriangleAlert,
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
  readRememberedPath,
  readSortCookie,
  rememberPath,
  rememberSort,
} from '../../../lib/files';
import { usePreferences } from '../../../lib/store';
import type { FileEntry, FileSort, SystemInfo } from '../../../lib/types';
import { cn, copyText } from '../../../lib/utils';
import { PageHeader } from '../../../components/ui/page-header';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import { Select, type SelectOption } from '../../../components/ui/select';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { FileTable, FileTableSkeleton, sortLabel, sortMeta } from './FileTable';
import { FileGrid, FileGridSkeleton } from './FileGrid';
import { PreviewDialog } from './PreviewDialog';
import { TagDialog } from './TagDialog';

const ALL = '__all__';
type SortField = 'name' | 'size' | 'mtime';

function initialPathFor(params: URLSearchParams): string {
  if (params.has('path')) return params.get('path') ?? '';
  const preview = params.get('preview');
  if (preview) return parentRel(preview);
  return readRememberedPath() || usePreferences.getState().filesPath || '';
}

export default function FilesPage() {
  const system = useOutletContext<SystemInfo | undefined>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const prefsSort = usePreferences((state) => state.sort);
  const viewMode = usePreferences((state) => state.viewMode);
  const setViewMode = usePreferences((state) => state.setViewMode);
  const setSortPref = usePreferences((state) => state.setSort);
  const storedPath = usePreferences((state) => state.filesPath);
  const setStoredPath = usePreferences((state) => state.setFilesPath);
  const [initialRemembered] = useState(
    () => initialPathFor(searchParams) || readRememberedPath() || storedPath || '',
  );
  const rememberedRef = useRef(initialRemembered);

  const hasPathParam = searchParams.has('path');
  const path = hasPathParam ? (searchParams.get('path') ?? '') : rememberedRef.current;
  const sortParam = searchParams.get('sort');
  const cookieSort = readSortCookie();
  const sort: FileSort = isValidSort(sortParam)
    ? sortParam
    : isValidSort(cookieSort)
      ? cookieSort
      : isValidSort(prefsSort)
        ? prefsSort
        : 'name-asc';
  const tag = searchParams.get('tag') ?? '';
  const author = searchParams.get('author') ?? '';
  const search = (searchParams.get('q') ?? '').trim();
  const previewRel = searchParams.get('preview') ?? '';
  const [searchInput, setSearchInput] = useState(search);
  const [tagEntry, setTagEntry] = useState<FileEntry | null>(null);

  useEffect(() => {
    setSearchInput(search);
  }, [search]);

  // Ensure the URL always names a directory once the files page is opened.
  useEffect(() => {
    if (!searchParams.has('path')) {
      const next = new URLSearchParams(searchParams);
      next.set('path', rememberedRef.current);
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    rememberPath(path);
    setStoredPath(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    rememberSort(sort);
    setSortPref(sort);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort]);

  const commit = (
    changes: Record<string, string | null>,
    options: { replace?: boolean; state?: unknown; pathValue?: string } = {},
  ) => {
    const next = new URLSearchParams(searchParams);
    let resolvedPath = options.pathValue ?? path;
    for (const [key, value] of Object.entries(changes)) {
      if (key === 'path') {
        if (value !== null) resolvedPath = value;
        continue;
      }
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    next.set('path', resolvedPath);
    setSearchParams(next, { replace: options.replace ?? true, state: options.state });
  };

  const listingQ = useQuery({
    queryKey: ['files', 'list', path, sort, tag, author],
    queryFn: () =>
      api.files.list({
        path,
        sort,
        tag: tag || undefined,
        author: author || undefined,
      }),
    enabled: !search,
  });
  const searchQ = useQuery({
    queryKey: ['files', 'search', path, search],
    queryFn: () => api.files.search({ path, q: search, limit: 200 }),
    enabled: Boolean(search),
  });
  const facetsQ = useQuery({
    queryKey: ['files', 'facets'],
    queryFn: api.files.facets,
    staleTime: 10_000,
  });

  const entries: FileEntry[] = search
    ? (searchQ.data?.items ?? [])
    : (listingQ.data?.entries ?? []);
  const activeQuery = search ? searchQ : listingQ;
  const isLoading = activeQuery.isPending;
  const error = activeQuery.error;
  const total = search ? (searchQ.data?.total ?? 0) : (listingQ.data?.total ?? 0);
  const filtered = !search && Boolean(listingQ.data?.filtered);
  const truncated = search ? Boolean(searchQ.data?.truncated) : false;
  const rootName = listingQ.data?.rootName ?? system?.shareRootName ?? '';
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

  const openDir = (target: string, push = false) => {
    commit(
      { path: target, tag: null, author: null, q: null, preview: null },
      { replace: !push },
    );
  };

  const previewFromList = Boolean(
    (location.state as { previewFromList?: boolean } | null)?.previewFromList,
  );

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

  const copyLink = (entry: FileEntry) => {
    const url = api.files.absoluteRawUrl(entry.path);
    void copyText(url).then((ok) => {
      if (ok) toast.success('已复制文件链接', { description: url });
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };

  const copyPath = (entry: FileEntry) => {
    void copyText(entry.path).then((ok) => {
      if (ok) toast.success('已复制路径', { description: entry.path });
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };

  const openEntry = (entry: FileEntry) => {
    if (entry.isDir) {
      openDir(entry.path);
    } else if (isPreviewable(entry.kind)) {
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

  const previewables = useMemo(() => {
    if (!previewRel) return [];
    const dir = parentRel(previewRel);
    return entries.filter(
      (entry) => !entry.isDir && isPreviewable(entry.kind) && parentRel(entry.path) === dir,
    );
  }, [entries, previewRel]);
  const previewIndex = previewables.findIndex((entry) => entry.path === previewRel);
  const previewTotal = previewables.length;
  const canSwitchPreview = previewIndex >= 0 && previewTotal > 1;
  const prevPreview = canSwitchPreview
    ? previewables[(previewIndex - 1 + previewTotal) % previewTotal]
    : null;
  const nextPreview = canSwitchPreview ? previewables[(previewIndex + 1) % previewTotal] : null;
  const switchPreview = (target: FileEntry | null) => {
    if (!target) return;
    commit(
      { preview: target.path },
      { replace: true, state: previewFromList ? { previewFromList: true } : undefined },
    );
  };

  const canGoBack =
    Boolean(search) || (listingQ.data?.parent !== null && listingQ.data?.parent !== undefined);
  const invalidDirectory =
    !search && error instanceof ApiError && error.status === 404 && Boolean(path);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['files'] });
  };

  const emptyContent = () => {
    if (invalidDirectory) {
      return (
        <EmptyState
          icon={<TriangleAlert size={22} aria-hidden="true" />}
          title="找不到这个目录"
          description="它可能已被移动或重命名；你记住的旧路径也需要更新。"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" size="sm" onClick={() => openDir('')}>
                回到共享根目录
              </Button>
              <Button variant="secondary" size="sm" onClick={() => openDir('@locations')}>
                浏览位置
              </Button>
            </div>
          }
        />
      );
    }
    if (search) {
      return (
        <EmptyState
          icon={<Search size={22} aria-hidden="true" />}
          title={`没有找到包含「${search}」的文件`}
          description="试试更短的关键词，或清除搜索后按目录浏览。"
          action={
            <Button variant="secondary" size="sm" onClick={clearSearch}>
              清除搜索
            </Button>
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
        description="这个位置暂时没有文件；可以返回上一级，或通过「位置」切换磁盘 / 共享路径。"
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="soft" size="sm" onClick={() => openDir('@locations')}>
              查看位置
            </Button>
            <Button variant="ghost" size="sm" onClick={() => navigate('/downloads')}>
              去下载
            </Button>
          </div>
        }
      />
    );
  };

  const actionHandlers = {
    onOpen: openEntry,
    onOpenDir: (target: string) => openDir(target),
    onFilterTag: filterTag,
    onFilterAuthor: filterAuthor,
    onEditTags: (entry: FileEntry) => setTagEntry(entry),
    onDownload: triggerDownload,
    onCopyLink: copyLink,
    onCopyPath: copyPath,
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="文件"
        description={
          system?.localAccess === false
            ? `共享文件 · ${rootName || '共享目录'}。仅可访问管理员配置的共享路径；文件保持只读，标签与排序只记录在本地。`
            : isLocationsView
              ? '本机位置 · 可访问全部磁盘、根目录、个人目录与配置的共享路径；选择位置后浏览文件（只读）。'
              : `文件系统 · ${rootName || '共享空间'}。本机可访问全部路径（点击「位置」浏览磁盘与个人目录）；文件保持只读，标签与排序只记录在本地。`
        }
        actions={
          <Button variant="secondary" size="sm" onClick={refresh}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </Button>
        }
      />

      <Card className="overflow-hidden">
        <div className="space-y-3 border-b border-border p-3 sm:p-4">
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
                        onClick={() => openDir('@locations')}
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
                          onClick={() => openDir(crumb.path)}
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
                placeholder={search ? `正在搜索「${search}」` : '搜索当前目录及子目录…'}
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
                <span>递归搜索 · 当前目录</span>
                <Button variant="ghost" size="sm" onClick={clearSearch}>
                  清除搜索
                </Button>
              </div>
            ) : (
              <>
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
              </>
            )}
          </div>
        </div>

        {error && !invalidDirectory ? (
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
                ? `在 /${path || ''} 下找到 ${total} 项`
                : filtered
                  ? `筛选后 ${entries.length} 项 · 原目录共 ${total} 项`
                  : `共 ${entries.length} 项`}
              {truncated ? ' · 结果较多，最多显示 200 项，可缩小搜索范围' : ''}
            </span>
            {!search ? <span>排序：{sortLabel(sort)}</span> : null}
          </div>
        ) : null}
      </Card>

      <PreviewDialog
        entry={previewEntry}
        index={previewIndex}
        total={previewTotal}
        canPrev={Boolean(prevPreview)}
        canNext={Boolean(nextPreview)}
        onPrev={() => switchPreview(prevPreview)}
        onNext={() => switchPreview(nextPreview)}
        onClose={closePreview}
        onDownload={triggerDownload}
        onEditTags={(entry) => setTagEntry(entry)}
        onCopyLink={copyLink}
      />
      <TagDialog
        entry={tagEntry}
        open={Boolean(tagEntry)}
        onOpenChange={(open) => {
          if (!open) setTagEntry(null);
        }}
      />
    </div>
  );
}
