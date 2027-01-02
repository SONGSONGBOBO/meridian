import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { toast } from 'sonner';
import { ChevronRight, Trash2, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { SystemInfo } from '../../lib/types';
import { useOpenLocalVideos, useOpenVideo } from './navigation.ts';
import type { VideoItem } from './model.ts';
import { useVideoShelfData } from './VideoShelfData.ts';
import { useIndexedVideoSearch } from './useIndexedVideoSearch.ts';
import {
  VideoIndexModeSwitch,
  VideoIndexSearchBody,
} from './VideoIndexSearch.tsx';
import { VideoShelfCard, VideoShelfSkeleton } from './VideoShelfCard';
import { VideoShelfHero } from './VideoShelfHero';
import {
  VideoShelfClearDialog,
  VideoShelfCollectionEmpty,
  VideoShelfEmptyLibrary,
  VideoShelfFirstScan,
  VideoShelfLoadError,
  VideoShelfNotices,
  VideoShelfPageEmpty,
  VideoShelfPagination,
  VideoShelfScanStrip,
  VideoShelfSearchEmpty,
  VideoShelfSectionHeader,
} from './VideoShelfStatus';
import { VideoShelfToolbar } from './VideoShelfToolbar';
import {
  VIDEO_SHELF_RECENT_LIMIT,
  VIDEO_SHELF_SEARCH_DELAY,
  type VideoShelfTab,
} from './VideoShelfUtils.ts';
import './VideoShelf.css';

function isFileDrag(types: DataTransfer['types'] | undefined): boolean {
  return Boolean(types && Array.from(types).includes('Files'));
}

function pageIsActive(): boolean {
  const path = window.location.pathname.replace(/\/+$/, '');
  return !document.hidden && path === '/videos';
}

export default function VideosPage() {
  const system = useOutletContext<SystemInfo>();
  const openVideo = useOpenVideo();
  const openLocalVideos = useOpenLocalVideos();

  const [tab, setTab] = useState<VideoShelfTab>('home');
  const [fileIndexMode, setFileIndexMode] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [dragging, setDragging] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const dragDepth = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const resultsTopRef = useRef<HTMLDivElement>(null);
  const localAccess = system.localAccess === true;
  const indexMode = localAccess && tab === 'home' && fileIndexMode;

  useEffect(() => {
    const next = searchInput.trim();
    if (next === debouncedQ) return;
    if (!next) {
      setDebouncedQ('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQ(next), VIDEO_SHELF_SEARCH_DELAY);
    return () => window.clearTimeout(timer);
  }, [searchInput, debouncedQ]);

  const {
    historyReady,
    profile,
    paused,
    recordByPath,
    historyCount,
    local,
    videosQuery,
    scan,
    scanning,
    truncated,
    hero,
    page,
    canNextServer,
    goNextServer,
    goPrevServer,
    goNextLocal,
    goPrevLocal,
    resetPaging,
    toggleFavorite,
    removeRecord,
    clearHistory,
  } = useVideoShelfData({
    system,
    tab,
    query: debouncedQ,
    searchActive: Boolean(searchInput.trim()),
    archiveEnabled: !indexMode,
  });
  const indexedSearch = useIndexedVideoSearch({
    workspaceId: system.workspaceId,
    query: debouncedQ,
    active: indexMode,
    localAccess,
  });

  const isLocalTab = tab === 'favorites' || tab === 'history';
  const isServerTab = !isLocalTab;
  const searchBusy = indexMode
    ? searchInput.trim() !== debouncedQ || indexedSearch.isFetching
    : searchInput.trim() !== debouncedQ ||
      (isServerTab && videosQuery.isFetching && Boolean(debouncedQ));

  const scrollToResults = () => {
    resultsTopRef.current?.scrollIntoView({ block: 'start' });
  };

  const selectTab = (next: VideoShelfTab) => {
    if (next === tab) {
      resetPaging();
      scrollToResults();
      return;
    }
    if (next !== 'home') setFileIndexMode(false);
    setTab(next);
  };

  const clearSearch = (focus = true) => {
    setSearchInput('');
    setDebouncedQ('');
    if (focus) searchInputRef.current?.focus();
  };

  const pickLocalVideos = () => {
    if (confirmClear || !pageIsActive()) return;
    fileInputRef.current?.click();
  };

  const handleLocalFiles = (files: File[]) => {
    if (files.length > 0) openLocalVideos(files);
  };

  const handlePlay = useCallback(
    (item: VideoItem) => {
      if (indexMode) openVideo(item, { queue: indexedSearch.items });
      else if (isLocalTab) openVideo(item, { queue: local.items });
      else openVideo(item);
    },
    [indexMode, indexedSearch.items, isLocalTab, local.items, openVideo],
  );

  const handlePlayFromStart = useCallback(
    (item: VideoItem) => {
      if (indexMode) openVideo(item, { queue: indexedSearch.items, fromStart: true });
      else if (isLocalTab) openVideo(item, { queue: local.items, fromStart: true });
      else openVideo(item, { fromStart: true });
    },
    [indexMode, indexedSearch.items, isLocalTab, local.items, openVideo],
  );

  const handleToggleFavorite = useCallback(
    (item: VideoItem) => {
      const changed = toggleFavorite(item);
      if (!changed) toast.warning(paused || '无法确认视频版本或个人身份，请刷新后再收藏。');
      return changed;
    },
    [toggleFavorite, paused],
  );

  const handleRemoveRecord = useCallback(
    (item: VideoItem) => {
      removeRecord(item.path);
      toast.success('已移出历史');
    },
    [removeRecord],
  );

  const handleNextServer = () => {
    if (goNextServer()) scrollToResults();
  };

  const handlePrevServer = () => {
    if (goPrevServer()) scrollToResults();
  };

  const handleNextLocal = () => {
    if (goNextLocal()) scrollToResults();
  };

  const handlePrevLocal = () => {
    if (goPrevLocal()) scrollToResults();
  };

  const confirmClearHistory = () => {
    clearHistory();
    setConfirmClear(false);
    toast.success('已清除观看历史');
  };

  useEffect(() => {
    if (confirmClear) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!pageIsActive() || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const editing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (event.key === '/' && !editing) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmClear]);

  useEffect(() => {
    if (confirmClear && dragging) {
      dragDepth.current = 0;
      setDragging(false);
    }
  }, [confirmClear, dragging]);

  useEffect(() => {
    const resetDrag = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    const onVisibility = () => {
      if (document.hidden) resetDrag();
    };
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('drop', resetDrag);
    window.addEventListener('blur', resetDrag);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('drop', resetDrag);
      window.removeEventListener('blur', resetDrag);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const canInteract = () => !confirmClear && pageIsActive();

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!canInteract() || !isFileDrag(event.dataTransfer.types)) return;
    event.preventDefault();
    dragDepth.current += 1;
    if (!dragging) setDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canInteract() || !isFileDrag(event.dataTransfer.types)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event.dataTransfer.types)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event.dataTransfer.types)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (!canInteract()) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) openLocalVideos(files);
  };

  const data = videosQuery.data;
  const cardHandlers = {
    tab,
    onPlay: handlePlay,
    onPlayFromStart: handlePlayFromStart,
    onToggleFavorite: handleToggleFavorite,
    onRemoveRecord: handleRemoveRecord,
  };

  const renderServerCards = (items: readonly VideoItem[], loading = false) => (
    <div
      className={loading ? 'video-shelf-grid is-loading' : 'video-shelf-grid'}
      aria-busy={loading}
    >
      {items.map((item) => (
        <VideoShelfCard
          {...cardHandlers}
          key={item.path}
          item={item}
          record={recordByPath.get(item.path)}
        />
      ))}
    </div>
  );

  const renderLocalGrid = () => (
    <div className="video-shelf-grid">
      {local.items.map((record) => (
        <VideoShelfCard {...cardHandlers} key={record.path} item={record} record={record} />
      ))}
    </div>
  );

  let body: ReactNode;

  if (indexMode) {
    body = (
      <VideoIndexSearchBody
        query={debouncedQ}
        response={indexedSearch.data}
        items={indexedSearch.items}
        loading={indexedSearch.isPending}
        error={indexedSearch.error}
        system={system}
        recordByPath={recordByPath}
        cardHandlers={cardHandlers}
        onRetry={() => void indexedSearch.refetch()}
        onClearSearch={() => clearSearch(true)}
        onExit={() => setFileIndexMode(false)}
      />
    );
  } else if (isLocalTab) {
    if (paused) {
      body = (
        <div role="status" className="space-y-3 py-8 text-sm">
          <p>{paused}</p>
          <Button asChild size="sm"><Link to="/groups/sync?view=personal">查看个人同步</Link></Button>
        </div>
      );
    } else if (!historyReady) {
      body = <VideoShelfSkeleton count={8} />;
    } else {
      const isFavorites = tab === 'favorites';
      body = (
        <>
          <VideoShelfSectionHeader
            title={isFavorites ? '我的收藏' : '观看历史'}
            actions={
              !isFavorites ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmClear(true)}
                  disabled={historyCount === 0}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  清除历史
                </Button>
              ) : null
            }
          />
          {local.items.length === 0 ? (
            debouncedQ ? (
              <VideoShelfSearchEmpty
                kind={isFavorites ? 'favorites' : 'history'}
                query={debouncedQ}
                onClear={() => clearSearch(true)}
              />
            ) : (
              <VideoShelfCollectionEmpty
                kind={isFavorites ? 'favorites' : 'history'}
                onBrowseAll={() => setTab('all')}
              />
            )
          ) : (
            <>
              {renderLocalGrid()}
              {local.pages > 1 ? (
                <VideoShelfPagination
                  page={local.page}
                  pages={local.pages}
                  prevDisabled={local.page <= 0}
                  nextDisabled={local.page >= local.pages - 1}
                  onPrev={handlePrevLocal}
                  onNext={handleNextLocal}
                />
              ) : null}
            </>
          )}
        </>
      );
    }
  } else if (videosQuery.isError) {
    body = (
      <VideoShelfLoadError
        error={videosQuery.error}
        onRetry={() => void videosQuery.refetch()}
      />
    );
  } else if (videosQuery.isPending || !data) {
    body = (
      <>
        {tab === 'home' && !debouncedQ && hero ? (
          <VideoShelfHero
            item={hero.item}
            record={hero.record}
            resume={hero.resume}
            onResume={() => openVideo(hero.item, { fromStart: false })}
            onRestart={() => openVideo(hero.item, { fromStart: true })}
          />
        ) : null}
        <VideoShelfSkeleton count={8} />
      </>
    );
  } else if (tab === 'home' && !debouncedQ) {
    const items = data.items;
    const recent = items.slice(0, VIDEO_SHELF_RECENT_LIMIT);
    body = (
      <>
        {hero ? (
          <VideoShelfHero
            item={hero.item}
            record={hero.record}
            resume={hero.resume}
            onResume={() => openVideo(hero.item, { fromStart: false })}
            onRestart={() => openVideo(hero.item, { fromStart: true })}
          />
        ) : null}
        {items.length === 0 ? (
          scanning ? (
            <VideoShelfFirstScan scan={scan} />
          ) : (
            <>
              <VideoShelfNotices scan={scan} truncated={truncated} />
              <VideoShelfEmptyLibrary
                onOpenLocal={pickLocalVideos}
                showSourceSettings={system.localAccess === true}
              />
            </>
          )
        ) : (
          <section className="video-shelf-section">
            <VideoShelfSectionHeader
              title="最近入库"
              actions={
                <Button variant="ghost" size="sm" onClick={() => setTab('all')}>
                  查看全部
                  <ChevronRight size={14} aria-hidden="true" />
                </Button>
              }
            />
            {scanning && scan ? <VideoShelfScanStrip scan={scan} /> : null}
            <VideoShelfNotices scan={scan} truncated={truncated} />
            {renderServerCards(recent, videosQuery.isPlaceholderData)}
          </section>
        )}
      </>
    );
  } else {
    const items = data.items;
    body = (
      <>
        {debouncedQ ? (
          <VideoShelfSectionHeader
            title="搜索结果"
            actions={
              <Button variant="ghost" size="sm" onClick={() => clearSearch(true)}>
                <X size={14} aria-hidden="true" />
                清除搜索
              </Button>
            }
          />
        ) : null}
        {scanning && scan && items.length > 0 ? <VideoShelfScanStrip scan={scan} /> : null}
        <VideoShelfNotices scan={scan} truncated={truncated} />
        {items.length === 0 ? (
          scanning ? (
            <VideoShelfFirstScan scan={scan} />
          ) : debouncedQ ? (
            <VideoShelfSearchEmpty
              kind="all"
              query={debouncedQ}
              onClear={() => clearSearch(true)}
            />
          ) : page > 0 ? (
            <VideoShelfPageEmpty onPrev={handlePrevServer} />
          ) : (
            <VideoShelfEmptyLibrary
              onOpenLocal={pickLocalVideos}
              showSourceSettings={system.localAccess === true}
            />
          )
        ) : (
          <>
            {renderServerCards(items, videosQuery.isPlaceholderData)}
            {page > 0 || canNextServer ? (
              <VideoShelfPagination
                page={page}
                prevDisabled={videosQuery.isFetching || page <= 0}
                nextDisabled={videosQuery.isFetching || !canNextServer}
                onPrev={handlePrevServer}
                onNext={handleNextServer}
              />
            ) : null}
          </>
        )}
      </>
    );
  }

  return (
    <>
      <div
        className="video-shelf mx-auto min-h-[68dvh] max-w-[1360px]"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <VideoShelfToolbar
          tab={tab}
          searchInput={searchInput}
          searchBusy={searchBusy}
          dragging={dragging}
          searchInputRef={searchInputRef}
          fileInputRef={fileInputRef}
          onSearchChange={setSearchInput}
          onClearSearch={clearSearch}
          onSelectTab={selectTab}
          onPickLocalVideos={pickLocalVideos}
          onLocalFilesSelected={handleLocalFiles}
          showSourceSettings={system.localAccess === true}
          showOnline={!system.directoryOnly}
          searchPlaceholder={indexMode ? '搜索文件索引中的视频…' : undefined}
        />
        {tab === 'home' && localAccess ? (
          <VideoIndexModeSwitch active={indexMode} onChange={setFileIndexMode} />
        ) : null}
        <div ref={resultsTopRef} className="video-shelf-content">
          {body}
        </div>
      </div>

      <VideoShelfClearDialog
        open={confirmClear}
        profile={profile}
        onOpenChange={setConfirmClear}
        onConfirm={confirmClearHistory}
      />
    </>
  );
}
