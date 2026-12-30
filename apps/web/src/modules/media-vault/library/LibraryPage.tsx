import { useEffect, useMemo, useState } from 'react';
import type { SystemInfo } from '../../../lib/types';
import { useOutletContext, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Film,
  FolderSearch,
  Image as ImageIcon,
  Layers,
  Library,
  Music2,
  RefreshCw,
  Search,
  Settings2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import {
  isPreviewable,
  kindFromName,
  parentRel,
  previewStub,
} from '../../../lib/files';
import type {
  FileEntry,
  LibraryItem,
  LibraryLocalFile,
} from '../../../lib/types';
import { useFileShare } from '../files/ShareFile';
import { cn, formatRelative } from '../../../lib/utils';
import { useDebouncedValue } from '../../../hooks/useNow';
import { PageHeader } from '../../../components/ui/page-header';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Input } from '../../../components/ui/input';
import { Select, type SelectOption } from '../../../components/ui/select';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { Skeleton } from '../../../components/ui/skeleton';
import { Progress } from '../../../components/ui/progress';
import { scanLabel, scanPercentage } from './scanPolicy';
import { useLibraryScan } from './useLibraryScan';
import { LibraryCard } from './LibraryCard';
import { LibraryDetailSheet } from './LibraryDetailSheet';
import { PreviewDialog } from '../files/PreviewDialog';
import { TagDialog } from '../files/TagDialog';
import { useOpenVideo, videoItemFromFileEntry } from '../../videos/navigation';
import { useBackgroundActive } from '../../../platform/shell/AppShell';
import { useDocumentVisible } from '../../../hooks/useDocumentVisible';

const ALL = '__all__';
const PAGE_SIZE = 24;
const ALL_CATEGORY_KEY = 'all';

interface CategoryDef {
  key: string;
  label: string;
  icon: LucideIcon;
  description: string;
  emptyDescription: string;
}

const CATEGORY_DEFS: CategoryDef[] = [
  {
    key: 'video',
    label: '视频',
    icon: Film,
    description: '解析归档的视频与共享目录中的视频文件',
    emptyDescription: '去下载页解析视频链接，或点击「扫描目录」收录共享目录中的视频文件。',
  },
  {
    key: 'image',
    label: '图片',
    icon: ImageIcon,
    description: '解析归档的图片与共享目录中的图片文件',
    emptyDescription: '当前没有图片档案；可解析图片类链接，或点击「扫描目录」收录共享目录中的图片。',
  },
  {
    key: 'audio',
    label: '音频',
    icon: Music2,
    description: '解析归档的音频与共享目录中的音频文件',
    emptyDescription: '当前没有音频档案；可解析纯音频链接，或点击「扫描目录」收录共享目录中的音频。',
  },
  {
    key: 'other',
    label: '其他',
    icon: Layers,
    description: '未归入视频、图片或音频的档案与共享目录文件',
    emptyDescription: '当前没有其他类别的档案或共享目录文件。',
  },
];

const ALL_DEF: CategoryDef = {
  key: ALL_CATEGORY_KEY,
  label: '全部档案',
  icon: Layers,
  description: '按最近解析 / 修改时间浏览全部档案与目录文件',
  emptyDescription:
    '去下载页解析链接，或点击「扫描目录」收录共享目录中的文件；解析档案与扫描文件都会显示在这里。',
};
const CATEGORY_KEYS = new Set(CATEGORY_DEFS.map((item) => item.key));

function libraryFileToEntry(file: LibraryLocalFile): FileEntry {
  const stub = previewStub(file.fileRel);
  return {
    ...stub,
    name: file.fileName,
    path: file.fileRel,
    size: file.size ?? stub.size,
    kind: kindFromName(file.fileName),
  };
}

function preferredPlayableFile(item: LibraryItem): LibraryLocalFile | null {
  const previewable = item.localFiles.filter(
    (file) => file.exists && isPreviewable(kindFromName(file.fileName)),
  );
  return (
    previewable.find((file) => kindFromName(file.fileName) === 'video') ??
    previewable[0] ??
    null
  );
}

function libraryVideoItem(
  item: LibraryItem,
  file: LibraryLocalFile,
): ReturnType<typeof videoItemFromFileEntry> {
  const base = videoItemFromFileEntry(libraryFileToEntry(file));
  if (!base) return null;
  const video = { ...base, title: item.title?.trim() || base.title };
  if (item.fileModifiedAt !== null && item.fileModifiedAt > 0) {
    video.modifiedAt = item.fileModifiedAt;
  }
  if (item.durationSecs !== null && Number.isFinite(item.durationSecs) && item.durationSecs > 0) {
    video.duration = item.durationSecs;
  }
  return video;
}

function LibrarySkeleton() {
  return (
    <div
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
      role="status"
      aria-label="正在加载资料库"
    >
      {Array.from({ length: 8 }).map((_, index) => (
        <div key={index} className="overflow-hidden rounded-lg border border-border bg-card">
          <Skeleton className="aspect-video w-full rounded-none" />
          <div className="space-y-2 p-3">
            <Skeleton className="h-3.5 w-[88%]" />
            <Skeleton className="h-2.5 w-1/2" />
            <Skeleton className="h-2.5 w-[96%]" />
            <Skeleton className="h-2.5 w-2/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

function CategorySkeleton() {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-3 w-20" />
      </div>
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, index) => (
          <Skeleton key={index} className="h-[112px] w-full rounded-lg" />
        ))}
      </div>
    </Card>
  );
}

export default function LibraryPage() {
  const navigate = useNavigate();
  const system = useOutletContext<SystemInfo>();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawCategory = searchParams.get('category');
  const activeCategory =
    rawCategory && CATEGORY_KEYS.has(rawCategory) ? rawCategory : null;
  const isAllView = rawCategory === ALL_CATEGORY_KEY;
  const isListing = Boolean(activeCategory) || isAllView;
  const activeMeta: CategoryDef | null = isAllView
    ? ALL_DEF
    : activeCategory
      ? CATEGORY_DEFS.find((item) => item.key === activeCategory) ?? null
      : null;
  const categoryFilter = activeCategory ?? undefined;

  const [searchInput, setSearchInput] = useState('');
  const [uploader, setUploader] = useState('');
  const [extractor, setExtractor] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<LibraryItem | null>(null);
  const [reparsingId, setReparsingId] = useState<number | null>(null);
  const [tagEntry, setTagEntry] = useState<FileEntry | null>(null);
  const debouncedQ = useDebouncedValue(searchInput.trim(), 320);
  const previewRel = searchParams.get('preview') ?? '';
  const openVideo = useOpenVideo();
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const pageActive = backgroundActive && documentVisible;
  const previewLibraryRaw = searchParams.get('library');
  const previewLibraryId =
    previewLibraryRaw && /^-?\d+$/.test(previewLibraryRaw) ? Number(previewLibraryRaw) : null;
  const previewFromList = Boolean(
    (location.state as { libraryPreviewFromList?: boolean } | null)?.libraryPreviewFromList,
  );

  useEffect(() => {
    setOffset(0);
  }, [activeCategory, isAllView, debouncedQ, uploader, extractor]);

  const overviewQ = useQuery({
    queryKey: ['library', 'overview'],
    queryFn: () => api.library.list({ overview: true }),
    enabled: pageActive && !isListing,
  });

  const libraryQ = useQuery({
    queryKey: [
      'library',
      'list',
      {
        category: categoryFilter ?? 'all',
        q: debouncedQ,
        uploader,
        extractor,
        offset,
        limit: PAGE_SIZE,
      },
    ],
    queryFn: () =>
      api.library.list({
        category: categoryFilter,
        q: debouncedQ || undefined,
        uploader: uploader || undefined,
        extractor: extractor || undefined,
        limit: PAGE_SIZE,
        offset,
      }),
    enabled: pageActive && isListing,
    placeholderData: keepPreviousData,
  });

  const currentQuery = isListing ? libraryQ : overviewQ;
  const { scan, scanning, start: scanDirectories, visible: showProgress } = useLibraryScan(
    system.workspaceId,
    currentQuery.data?.scan,
    currentQuery.isFetching,
    pageActive,
    system.localAccess === true,
  );
  const progress = scanPercentage(scan);
  const data = libraryQ.data;
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const hasFilters = Boolean(debouncedQ || uploader || extractor);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.min(totalPages, Math.floor(offset / PAGE_SIZE) + 1);

  useEffect(() => {
    if (data && !libraryQ.isPlaceholderData && data.items.length === 0 && offset > 0) {
      setOffset(Math.max(0, Math.floor((data.total - 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [data, offset, libraryQ.isPlaceholderData]);

  const uploaderOptions: SelectOption[] = useMemo(
    () => [
      { value: ALL, label: '全部作者' },
      ...(data?.uploaders ?? []).map((facet) => ({
        value: facet.name,
        label: facet.name,
        hint: `${facet.count} 条`,
      })),
    ],
    [data?.uploaders],
  );
  const extractorOptions: SelectOption[] = useMemo(
    () => [
      { value: ALL, label: '全部来源' },
      ...(data?.extractors ?? []).map((facet) => ({
        value: facet.name,
        label: facet.name,
        hint: `${facet.count} 条`,
      })),
    ],
    [data?.extractors],
  );

  const selectedItem = selected ? items.find((item) => item.id === selected.id) ?? selected : null;

  const previewItemFromList = previewRel
    ? previewLibraryId
      ? items.find((item) => item.id === previewLibraryId) ?? null
      : items.find((item) => item.localFiles.some((file) => file.fileRel === previewRel)) ?? null
    : null;
  const previewItemQ = useQuery({
    queryKey: ['library', 'item', previewLibraryId],
    queryFn: () => api.library.get(previewLibraryId as number),
    enabled: pageActive && Boolean(previewRel && previewLibraryId && !previewItemFromList),
    staleTime: 5_000,
  });
  const previewItem = previewItemFromList ?? previewItemQ.data ?? null;
  const playables = useMemo(() => {
    const seen = new Set<string>();
    const list: { entry: FileEntry; item: LibraryItem }[] = [];
    const addItem = (item: LibraryItem) => {
      for (const file of item.localFiles) {
        if (!file.exists || !isPreviewable(kindFromName(file.fileName))) continue;
        if (seen.has(file.fileRel)) continue;
        seen.add(file.fileRel);
        list.push({ entry: libraryFileToEntry(file), item });
      }
    };
    for (const item of items) addItem(item);
    if (previewItem) addItem(previewItem);
    return list;
  }, [items, previewItem]);
  const previewPair = previewRel
    ? playables.find((pair) => pair.entry.path === previewRel) ?? null
    : null;
  const previewFile =
    previewItem?.localFiles.find((file) => file.fileRel === previewRel) ?? null;
  const previewEntry: FileEntry | null = previewRel
    ? previewPair?.entry ?? (previewFile ? libraryFileToEntry(previewFile) : previewStub(previewRel))
    : null;
  const previewIndex = previewRel
    ? playables.findIndex((pair) => pair.entry.path === previewRel)
    : -1;
  const canSwitchPreview = previewIndex >= 0 && playables.length > 1;
  const prevPair = canSwitchPreview
    ? playables[(previewIndex - 1 + playables.length) % playables.length]
    : null;
  const nextPair = canSwitchPreview
    ? playables[(previewIndex + 1) % playables.length]
    : null;

  const clearFilters = () => {
    setSearchInput('');
    setUploader('');
    setExtractor('');
    setOffset(0);
  };

  const selectCategory = (key: string) => {
    setSearchInput('');
    setUploader('');
    setExtractor('');
    setOffset(0);
    setSelected(null);
    const next = new URLSearchParams(searchParams);
    next.set('category', key);
    next.delete('preview');
    next.delete('library');
    setSearchParams(next);
  };

  const backToCategories = () => {
    setSearchInput('');
    setUploader('');
    setExtractor('');
    setOffset(0);
    setSelected(null);
    setSearchParams(new URLSearchParams());
  };

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['library'] });
  };

  const reparse = async (item: LibraryItem) => {
    if (reparsingId !== null) return;
    setReparsingId(item.id);
    try {
      await api.parse.enqueue([item.webpageUrl]);
      toast.success('已加入解析队列', {
        description: '正在跳转到下载页，解析完成后可选择格式下载。',
      });
      void queryClient.invalidateQueries({ queryKey: ['parse'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      setSelected(null);
      navigate('/downloads');
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setReparsingId(null);
    }
  };

  const download = (item: LibraryItem) => {
    setSelected(null);
    navigate(`/downloads?${new URLSearchParams({ url: item.webpageUrl }).toString()}`);
  };

  const openPreviewFile = (
    item: LibraryItem,
    file: LibraryLocalFile,
    options: { replace?: boolean } = {},
  ) => {
    setSelected(null);
    if (__VIDEOS__ && kindFromName(file.fileName) === 'video') {
      const video = libraryVideoItem(item, file);
      if (video) {
        openVideo(video);
        return;
      }
    }
    const next = new URLSearchParams(searchParams);
    next.set('preview', file.fileRel);
    next.set('library', String(item.id));
    setSearchParams(next, {
      replace: options.replace ?? false,
      state: { libraryPreviewFromList: true },
    });
  };

  const closePreview = () => {
    if (previewFromList) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete('preview');
    next.delete('library');
    setSearchParams(next, { replace: true });
  };

  const switchPreviewPair = (pair: { entry: FileEntry; item: LibraryItem } | null) => {
    if (!pair) return;
    const next = new URLSearchParams(searchParams);
    next.set('preview', pair.entry.path);
    next.set('library', String(pair.item.id));
    setSearchParams(next, {
      replace: true,
      state: previewFromList ? { libraryPreviewFromList: true } : undefined,
    });
  };

  const playLocalFile = (file: LibraryLocalFile, item?: LibraryItem | null) => {
    const owner = item ?? selectedItem ?? previewItem;
    if (!owner) return;
    openPreviewFile(owner, file, { replace: Boolean(previewRel) });
  };

  const openDetailsFromPreview = (entry: FileEntry) => {
    const item =
      playables.find((pair) => pair.entry.path === entry.path)?.item ?? previewItem;
    if (item) setSelected(item);
  };

  const downloadPreview = (entry: FileEntry) => {
    const link = document.createElement('a');
    link.href = api.files.rawUrl(entry.path, { download: true });
    link.download = entry.name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const { share: copyPreviewLink, dialog: shareDialog } = useFileShare(system);

  const openLocalDir = (file: LibraryLocalFile) => {
    setSelected(null);
    navigate(`/?${new URLSearchParams({ path: parentRel(file.fileRel) }).toString()}`);
  };

  const overviewData = overviewQ.data;
  const overviewTotal = overviewData?.total ?? 0;
  const categoryCards: (CategoryDef & { count: number })[] = [
    { ...ALL_DEF, count: overviewTotal },
    ...CATEGORY_DEFS.map((def) => ({
      ...def,
      count: overviewData?.categories.find((item) => item.key === def.key)?.count ?? 0,
    })),
  ];
  const refreshBusy = currentQuery.isPending;

  return (
    <div className="space-y-4">
      <div className="relative">
        <PageHeader
          title={activeMeta ? `${activeMeta.label} · 资料库` : '资料库'}
          description={
            showProgress ? (
              <span role="status" className="tabular-nums text-accent">{scanLabel(scan)}</span>
            ) : activeMeta?.description ?? '按类型浏览解析档案和共享目录中的文件。'
          }
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {system.localAccess === true ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => navigate('/settings#media-sources')}
                >
                  <Settings2 size={14} aria-hidden="true" />
                  媒体来源
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                disabled={system.permissions?.write === false}
                loading={scanning}
                onClick={() => void scanDirectories()}
              >
                {!scanning ? <FolderSearch size={14} aria-hidden="true" /> : null}
                {scanning ? '扫描中' : '扫描目录'}
              </Button>
              <Button variant="secondary" size="sm" onClick={refresh} loading={refreshBusy}>
                {!refreshBusy ? <RefreshCw size={14} aria-hidden="true" /> : null}
                刷新
              </Button>
            </div>
          }
        />
        {showProgress && (
          <Progress
            className="absolute inset-x-0 -bottom-2.5 h-[3px] bg-accent/10"
            indicatorClassName={progress === null ? 'animate-library-scan motion-reduce:animate-none' : undefined}
            value={progress}
            indeterminate={progress === null}
            aria-label="资料库扫描进度"
            aria-valuetext={scanLabel(scan)}
          />
        )}
      </div>

      {scan?.error && <p role="alert" className="text-xs text-danger">{scan.error}</p>}
      {!scanning && !scan?.error && currentQuery.data?.truncated && (
        <p role="status" className="text-sm text-muted-foreground">
          目录扫描未完成，部分文件可能缺失或仍显示上次记录。请检查目录访问权限及扫描上限。
        </p>
      )}
      {!isListing ? (
        overviewQ.isPending ? (
          <CategorySkeleton />
        ) : overviewQ.isError ? (
          <Card>
            <ErrorState
              message={errorMessage(overviewQ.error)}
              onRetry={() => void overviewQ.refetch()}
            />
          </Card>
        ) : (
          <>
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                <div className="flex items-center gap-2">
                  <span className="flex size-7 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                    <Layers size={14} aria-hidden="true" />
                  </span>
                  <h2 className="text-sm font-semibold text-foreground">媒体分类</h2>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
                  <span>共 {overviewTotal} 条档案</span>
                  {scanning ? <span>已收录 {overviewData?.scannedFiles ?? 0} 个目录文件</span> : overviewData?.lastScannedAt ? (
                    <span title="共享目录扫描索引">
                      目录文件 {overviewData.scannedFiles} 个 · {formatRelative(overviewData.lastScannedAt)}
                    </span>
                  ) : (
                    <span>尚未扫描目录</span>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 xl:grid-cols-5">
                {categoryCards.map((card) => {
                  const Icon = card.icon;
                  const isAllCard = card.key === ALL_CATEGORY_KEY;
                  return (
                    <button
                      key={card.key}
                      type="button"
                      onClick={() => selectCategory(card.key)}
                      aria-label={`查看${card.label}，共 ${card.count} 条档案`}
                      className={cn(
                        'group flex min-h-[116px] flex-col justify-between gap-3 rounded-lg border p-3.5 text-left shadow-xs transition-colors outline-none hover:border-border-strong hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50',
                        isAllCard
                          ? 'border-accent/25 bg-accent-soft/40'
                          : 'border-border bg-card',
                      )}
                    >
                      <div className="flex w-full items-start justify-between gap-2">
                        <span
                          className={cn(
                            'flex size-9 items-center justify-center rounded-md border',
                            isAllCard
                              ? 'border-accent/20 bg-card text-accent'
                              : 'border-border bg-muted text-muted-foreground',
                          )}
                        >
                          <Icon size={17} aria-hidden="true" />
                        </span>
                        <span className="text-2xl font-semibold leading-none tracking-tight tabular-nums text-foreground">
                          {card.count}
                        </span>
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-foreground">
                          {card.label}
                        </div>
                        <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                          {card.description}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </Card>

            {overviewTotal === 0 && !scanning && !scan?.error ? (
              <Card>
                <EmptyState
                  icon={<Library size={24} aria-hidden="true" />}
                  title="资料库还是空的"
                  description="点击「扫描目录」收录共享目录中的文件。"
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={system.permissions?.write === false}
                        loading={scanning}
                        onClick={() => void scanDirectories()}
                      >
                        {!scanning ? <FolderSearch size={14} aria-hidden="true" /> : null}
                        扫描目录
                      </Button>
                      {system.localAccess === true ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => navigate('/settings#media-sources')}
                        >
                          <Settings2 size={14} aria-hidden="true" />
                          配置媒体来源
                        </Button>
                      ) : null}
                      {__DOWNLOADS__ && system.permissions?.downloads !== false && (
                        <Button variant="secondary" size="sm" onClick={() => navigate('/downloads')}>
                          去解析链接
                        </Button>
                      )}
                    </div>
                  }
                />
              </Card>
            ) : (
              <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
                选择分类查看文件。扫描期间可以继续浏览，新收录的文件会自动显示。
              </p>
            )}
          </>
        )
      ) : (
        <>
          <Card>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
              <Button variant="ghost" size="sm" onClick={backToCategories}>
                <ArrowLeft size={14} aria-hidden="true" />
                分类首页
              </Button>
              <span className="h-4 w-px bg-border" aria-hidden="true" />
              <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="切换资料库分类">
                {[{ ...ALL_DEF, count: undefined }, ...CATEGORY_DEFS].map((card) => {
                  const key = card.key;
                  const isActive = isAllView ? key === ALL_CATEGORY_KEY : key === activeCategory;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => selectCategory(key)}
                      className={cn(
                        'rounded-sm px-2 py-1 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                        isActive
                          ? 'bg-accent-soft font-medium text-accent'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      {card.label}
                    </button>
                  );
                })}
              </div>
              {!libraryQ.isPending && !libraryQ.isError ? (
                <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                  共 {total} 条
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2 p-3">
              <div className="relative w-full min-w-0 sm:w-auto sm:max-w-sm sm:flex-1">
                <Search
                  size={14}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="搜索标题、作者或简介…"
                  aria-label="搜索资料库"
                  spellCheck={false}
                  className="h-8 pl-8 pr-8 text-xs"
                />
                {searchInput ? (
                  <button
                    type="button"
                    className="absolute right-2 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => setSearchInput('')}
                    aria-label="清空搜索"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <Select
                value={uploader || ALL}
                onValueChange={(value) => {
                  setUploader(value === ALL ? '' : value);
                  setOffset(0);
                }}
                options={uploaderOptions}
                ariaLabel="按作者筛选资料库"
                size="sm"
                className="w-[calc(50%-0.25rem)] sm:w-auto sm:max-w-[12rem]"
              />
              <Select
                value={extractor || ALL}
                onValueChange={(value) => {
                  setExtractor(value === ALL ? '' : value);
                  setOffset(0);
                }}
                options={extractorOptions}
                ariaLabel="按来源筛选资料库"
                size="sm"
                className="w-[calc(50%-0.25rem)] sm:w-auto sm:max-w-[10rem]"
              />
              {hasFilters ? (
                <Button variant="ghost" size="sm" onClick={clearFilters}>
                  <X size={13} aria-hidden="true" />
                  清除筛选
                </Button>
              ) : null}
            </div>
          </Card>

          {libraryQ.isPending ? (
            <LibrarySkeleton />
          ) : libraryQ.isError ? (
            <Card>
              <ErrorState
                message={errorMessage(libraryQ.error)}
                onRetry={() => void libraryQ.refetch()}
              />
            </Card>
          ) : items.length === 0 && scanning ? (
            <p className="py-8 text-center text-sm text-muted-foreground">正在扫描，新找到的文件会自动显示在这里。</p>
          ) : items.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Library size={24} aria-hidden="true" />}
                title={
                  hasFilters
                    ? '没有找到符合条件的媒体档案'
                    : `暂无${activeMeta?.label ?? '媒体'}档案`
                }
                description={
                  hasFilters
                    ? '换一个关键词，或清除作者、来源筛选后再试。'
                    : !__DOWNLOADS__ ? '点击「扫描目录」更新共享目录中的文件。' : activeMeta?.emptyDescription ?? '当前分类没有档案。'
                }
                action={
                  hasFilters ? (
                    <Button variant="secondary" size="sm" onClick={clearFilters}>
                      清除筛选
                    </Button>
                  ) : (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button variant="secondary" size="sm" onClick={backToCategories}>
                        返回分类
                      </Button>
                      {system.localAccess === true ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => navigate('/settings#media-sources')}
                        >
                          <Settings2 size={14} aria-hidden="true" />
                          配置媒体来源
                        </Button>
                      ) : null}
                      {__DOWNLOADS__ && system.permissions?.downloads !== false && (activeCategory === 'video' || isAllView) && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => navigate('/downloads')}
                        >
                          去解析视频链接
                        </Button>
                      )}
                    </div>
                  )
                }
              />
            </Card>
          ) : (
            <>
              <div
                className={`grid grid-cols-1 gap-4 transition-opacity sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 ${
                  libraryQ.isPlaceholderData ? 'opacity-70' : ''
                }`}
              >
                {items.map((item) => (
                  <LibraryCard
                    item={item}
                    key={item.id}
                    onOpen={setSelected}
                    onPlay={(playItem, file) => openPreviewFile(playItem, file)}
                  />
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  第 {offset + 1}–{Math.min(offset + items.length, total)} 条，共 {total} 条档案
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                    disabled={offset === 0}
                    aria-label="上一页"
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                    上一页
                  </Button>
                  <span className="px-1 tabular-nums">
                    {currentPage} / {totalPages}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                    disabled={offset + PAGE_SIZE >= total}
                    aria-label="下一页"
                  >
                    下一页
                    <ChevronRight size={14} aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      <LibraryDetailSheet
        item={backgroundActive ? selectedItem : null}
        open={backgroundActive && Boolean(selectedItem)}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
        onReparse={reparse}
        reparsing={reparsingId !== null && reparsingId === selectedItem?.id}
        onDownload={download}
        onPlayLocalFile={(file) => playLocalFile(file, selectedItem ?? previewItem)}
        onOpenLocalDir={openLocalDir}
      />
      <PreviewDialog
        entry={backgroundActive ? previewEntry : null}
        index={previewIndex}
        total={playables.length}
        canPrev={Boolean(prevPair)}
        canNext={Boolean(nextPair)}
        onPrev={() => switchPreviewPair(prevPair)}
        onNext={() => switchPreviewPair(nextPair)}
        onClose={closePreview}
        onDownload={downloadPreview}
        onEditTags={system.permissions?.write === false ? undefined : setTagEntry}
        onCopyLink={copyPreviewLink}
        onOpenDetails={openDetailsFromPreview}
      />
      {shareDialog}
      <TagDialog
        entry={backgroundActive ? tagEntry : null}
        open={backgroundActive && Boolean(tagEntry) && system.permissions?.write !== false}
        onOpenChange={(open) => {
          if (!open) setTagEntry(null);
        }}
      />
    </div>
  );
}
