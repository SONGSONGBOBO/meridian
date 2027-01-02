import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SystemInfo } from '../../lib/types';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { useBackgroundActive } from '../../platform/shell/AppShell';
import { useMediaSourceStatus } from '../media-sources/useMediaSources';
import { listVideos, mediaInfo } from './data.ts';
import {
  RESUME_MIN_SECONDS,
  resumeAt,
  type VideoItem,
  type WatchRecord,
} from './model.ts';
import { useWatchHistory } from './useWatchHistory.ts';
import {
  advanceServerPage,
  favoriteRecords,
  filterWatchRecords,
  historyRecords,
  isUnfinishedRecord,
  localPage,
  scanListRefreshDelay,
  shouldLoadHeroInfo,
  validDuration,
  VIDEO_SHELF_PAGE_SIZE,
  type VideoShelfTab,
} from './VideoShelfUtils.ts';

export interface VideoShelfPagingState {
  key: string;
  page: number;
  offsets: number[];
}

export interface VideoShelfHeroData {
  item: VideoItem;
  record: WatchRecord;
  resume: number;
}

export function useVideoShelfData({
  system,
  tab,
  query,
  searchActive,
  archiveEnabled = true,
}: {
  system: SystemInfo;
  tab: VideoShelfTab;
  query: string;
  searchActive: boolean;
  archiveEnabled?: boolean;
}) {
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const pageVisible = backgroundActive && documentVisible;
  const {
    ready: historyReady,
    profile,
    paused,
    records,
    toggleFavorite,
    remove: removeRecord,
    clearHistory,
  } = useWatchHistory(system, undefined, pageVisible && archiveEnabled);

  const pagingKey = `${system.workspaceId}\u0000${tab}\u0000${query}`;
  const [pagingState, setPagingState] = useState<VideoShelfPagingState>({
    key: '',
    page: 0,
    offsets: [0],
  });
  const paging =
    pagingState.key === pagingKey
      ? pagingState
      : { key: pagingKey, page: 0, offsets: [0] };
  const offset = paging.offsets[paging.page] ?? 0;
  const isLocalTab = tab === 'favorites' || tab === 'history';
  const isServerTab = !isLocalTab;

  useEffect(() => {
    setPagingState((current) =>
      current.key === pagingKey
        ? current
        : { key: pagingKey, page: 0, offsets: [0] },
    );
  }, [pagingKey]);

  const videosQuery = useQuery({
    queryKey: [
      'library',
      'videos',
      system.workspaceId,
      query,
      offset,
      VIDEO_SHELF_PAGE_SIZE,
    ],
    queryFn: ({ signal }) => listVideos(query, offset, VIDEO_SHELF_PAGE_SIZE, signal),
    enabled: isServerTab && pageVisible && archiveEnabled,
    placeholderData: (previousData, previousQuery) =>
      previousData &&
      previousQuery?.queryKey[0] === 'library' &&
      previousQuery.queryKey[1] === 'videos' &&
      previousQuery.queryKey[2] === system.workspaceId &&
      previousQuery.queryKey[3] === query &&
      previousQuery.queryKey[4] !== offset
        ? previousData
        : undefined,
    refetchIntervalInBackground: false,
  });

  const scanStatusQuery = useMediaSourceStatus(system.workspaceId, {
    enabled: pageVisible && archiveEnabled,
    localAccess: system.localAccess === true,
  });

  const recordByPath = useMemo(
    () => new Map(records.map((record) => [record.path, record])),
    [records],
  );
  const favorites = useMemo(() => favoriteRecords(records), [records]);
  const history = useMemo(() => historyRecords(records), [records]);
  const localRecords = tab === 'favorites' ? favorites : tab === 'history' ? history : null;
  const filteredLocal = useMemo(
    () => (localRecords ? filterWatchRecords(localRecords, query) : []),
    [localRecords, query],
  );
  const local = useMemo(
    () => localPage(filteredLocal, paging.page, VIDEO_SHELF_PAGE_SIZE),
    [filteredLocal, paging.page],
  );

  const heroCandidate = useMemo(
    () => (historyReady ? records.find(isUnfinishedRecord) : undefined),
    [historyReady, records],
  );
  const heroInfoEnabled =
    archiveEnabled &&
    shouldLoadHeroInfo({
      tab,
      searchActive,
      query,
      backgroundActive,
      documentVisible,
      hasCandidate: Boolean(heroCandidate),
    });
  const heroInfoQuery = useQuery({
    queryKey: [
      'videos',
      'media-info',
      system.workspaceId,
      heroCandidate?.path ?? '',
      heroCandidate?.size ?? null,
      heroCandidate?.modifiedAt ?? null,
    ],
    queryFn: ({ signal }) => mediaInfo(heroCandidate?.path ?? '', signal),
    enabled: heroInfoEnabled,
    staleTime: 5_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const hero = useMemo<VideoShelfHeroData | null>(() => {
    if (!heroInfoEnabled || !heroCandidate || !heroInfoQuery.data) return null;
    const info = heroInfoQuery.data;
    if (info.path !== heroCandidate.path) return null;
    const duration = validDuration(heroCandidate.duration);
    const item: VideoItem = {
      path: info.path,
      title: heroCandidate.title,
      size: info.size,
      modifiedAt: info.modifiedAt,
      ...(duration ? { duration } : {}),
    };
    const resume = resumeAt(heroCandidate, item);
    if (!Number.isFinite(resume) || resume < RESUME_MIN_SECONDS) return null;
    return { item, record: heroCandidate, resume };
  }, [heroCandidate, heroInfoEnabled, heroInfoQuery.data]);

  const resetPaging = useCallback(() => {
    setPagingState({ key: pagingKey, page: 0, offsets: [0] });
  }, [pagingKey]);

  const goNextServer = () => {
    const nextOffset = videosQuery.data?.nextOffset ?? null;
    if (nextOffset === null || nextOffset <= offset) return false;
    const targetPage = paging.page + 1;
    const offsets = advanceServerPage(paging.offsets, targetPage, nextOffset);
    if (!offsets) return false;
    setPagingState({ key: pagingKey, page: targetPage, offsets });
    return true;
  };

  const goPrevServer = () => {
    if (paging.page <= 0) return false;
    setPagingState({ key: pagingKey, page: paging.page - 1, offsets: paging.offsets });
    return true;
  };

  const goNextLocal = () => {
    if (local.page >= local.pages - 1) return false;
    setPagingState({ key: pagingKey, page: local.page + 1, offsets: [0] });
    return true;
  };

  const goPrevLocal = () => {
    if (local.page <= 0) return false;
    setPagingState({ key: pagingKey, page: local.page - 1, offsets: [0] });
    return true;
  };

  const scan =
    (system.localAccess === true ? scanStatusQuery.data?.scan : undefined) ??
    videosQuery.data?.scan;
  const lastListRefreshRef = useRef(0);
  const scanNeedsRefresh = Boolean(
    pageVisible &&
    isServerTab &&
    videosQuery.data &&
    scan &&
    scan.revision > (videosQuery.data.scan?.revision ?? -1),
  );
  const listRefreshDelay = scanListRefreshDelay({
    active: pageVisible && isServerTab && archiveEnabled,
    running: Boolean(scan?.running),
    needsRefresh: scanNeedsRefresh,
    elapsedMs: Date.now() - lastListRefreshRef.current,
  });

  useEffect(() => {
    if (listRefreshDelay === null) return;
    const timer = window.setTimeout(() => {
      if (!pageVisible || !isServerTab || !archiveEnabled || videosQuery.isFetching) return;
      lastListRefreshRef.current = Date.now();
      void videosQuery.refetch({ cancelRefetch: false });
    }, listRefreshDelay);
    return () => window.clearTimeout(timer);
  }, [
    isServerTab,
    archiveEnabled,
    listRefreshDelay,
    pageVisible,
    videosQuery.isFetching,
    videosQuery.refetch,
  ]);
  const nextServerOffset = videosQuery.data?.nextOffset ?? null;
  const canNextServer = nextServerOffset !== null && nextServerOffset > offset;

  return {
    historyReady,
    profile,
    paused,
    recordByPath,
    historyCount: history.length,
    local,
    videosQuery,
    scan,
    scanning: Boolean(scan?.running),
    truncated: Boolean(videosQuery.data?.truncated || scan?.lastResult?.truncated),
    hero,
    page: paging.page,
    canNextServer,
    goNextServer,
    goPrevServer,
    goNextLocal,
    goPrevLocal,
    resetPaging,
    toggleFavorite,
    removeRecord,
    clearHistory,
  };
}
