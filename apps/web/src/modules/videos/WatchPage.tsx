import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Clapperboard, FileWarning, Film } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { api } from '../../lib/api';
import { baseName, parentRel } from '../../lib/files.ts';
import type { SystemInfo } from '../../lib/types';
import { mediaInfo } from './data';
import { resumeAt, titleFor, type VideoItem } from './model';
import { getLocalVideos } from './navigation';
import {
  isWatchBackgroundLocation,
  watchLocalUrl,
  watchPathUrl,
  type WatchLocationState,
} from './navigationState';
import { useWatchHistory } from './useWatchHistory';
import { usePlayerLocalUrl } from './usePlayerLocalUrl';
import { usePlayerPlayback } from './usePlayerPlayback';
import { usePlayerPreferences } from './usePlayerPreferences';
import { usePlayerProgress } from './usePlayerProgress';
import { usePlayerQueue } from './usePlayerQueue';
import { usePlayerSubtitles } from './usePlayerSubtitles';
import { usePlaybackLease } from '../media-sources/usePlaybackLease';
import { WatchPlayerLayout, type WatchPlayerView } from './WatchPlayerLayout';
import {
  isAbortError,
  localFileError,
  localFilesToVideoItems,
  parseWatchSearch,
  safeVideoItem,
  sanitizeVideoQueue,
  watchErrorMessage,
} from './WatchUtils';
import './WatchPage.css';

type Navigate = ReturnType<typeof useNavigate>;
type MediaInfoValue = Awaited<ReturnType<typeof mediaInfo>>;

interface WatchViewProps {
  locationKey: string;
  rawState: unknown;
  routeState: WatchLocationState;
  navigate: Navigate;
  goBack: () => void;
}

interface LocalWatchProps extends WatchViewProps {
  system: SystemInfo;
  localId: string;
  localIndex: number;
}

interface LocalPlayerProps extends WatchViewProps {
  system: SystemInfo;
  file: File;
  item: VideoItem;
  items: VideoItem[];
  localIndex: number;
  localId: string;
}

interface ServerWatchProps extends WatchViewProps {
  system: SystemInfo;
  serverPath: string;
}

interface InfoState {
  path: string;
  attempt: number;
  status: 'loading' | 'ready' | 'error';
  value?: MediaInfoValue;
  error?: string;
}

const EMPTY_SUBTITLES: string[] = [];

function readRouteState(raw: unknown): WatchLocationState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const state: WatchLocationState = {};
  if (isWatchBackgroundLocation(source.background)) state.background = source.background;
  if (source.item && typeof source.item === 'object') state.item = source.item as VideoItem;
  if (Array.isArray(source.queue)) state.queue = source.queue as VideoItem[];
  if (typeof source.fromStart === 'boolean') state.fromStart = source.fromStart;
  if (typeof source.localId === 'string' && source.localId) state.localId = source.localId;
  return state;
}

function objectState(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

function WatchMessage({
  title,
  message,
  icon,
  actionLabel = '返回视频库',
  onBack,
}: {
  title: string;
  message: string;
  icon: 'film' | 'clapperboard' | 'warning';
  actionLabel?: string;
  onBack: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBack]);

  return (
    <div className="watch-root" data-theme="dark">
      <header className="watch-header">
        <button
          type="button"
          className="watch-header-button watch-back"
          onClick={onBack}
          aria-label="返回"
          aria-keyshortcuts="Escape"
          title="返回（Esc）"
        >
          <ArrowLeft size={20} aria-hidden="true" />
          <span className="watch-back-text">返回</span>
        </button>
        <div className="watch-heading">
          <h1 title={title}>{title}</h1>
        </div>
      </header>
      <main className="watch-message-wrap">
        <div className="watch-message" role="alert">
          <span className="watch-message-icon" aria-hidden="true">
            {icon === 'warning' ? (
              <FileWarning size={23} />
            ) : icon === 'clapperboard' ? (
              <Clapperboard size={23} />
            ) : (
              <Film size={23} />
            )}
          </span>
          <h2>{title}</h2>
          <p>{message}</p>
          <div className="watch-message-actions">
            <Button variant="primary" onClick={onBack}>
              {actionLabel}
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}

export default function WatchPage({ system }: { system: SystemInfo }) {
  const location = useLocation();
  const navigate = useNavigate();
  const rawState = location.state;
  const routeState = useMemo(() => readRouteState(rawState), [rawState]);
  const target = useMemo(() => parseWatchSearch(location.search), [location.search]);
  const goBack = useCallback(() => {
    if (routeState.background) navigate(-1);
    else navigate('/videos', { replace: true });
  }, [navigate, routeState.background]);

  if (target.kind === 'invalid') {
    if (target.reason === 'invalid-local') {
      return (
        <WatchMessage
          title="临时视频地址无效"
          message="本机临时视频的序号无效，请重新选择视频。"
          icon="warning"
          actionLabel="重新选择视频"
          onBack={goBack}
        />
      );
    }
    return (
      <WatchMessage
        title={target.reason === 'missing' ? '未找到视频' : '无法打开此视频'}
        message={
          target.reason === 'missing'
            ? '链接中没有视频路径，请从视频库重新打开。'
            : '仅支持 Meridian 视频库或共享目录中的视频文件，外部链接不会在站内播放。'
        }
        icon="film"
        onBack={goBack}
      />
    );
  }

  if (target.kind === 'local') {
    return (
      <LocalWatch
        system={system}
        localId={routeState.localId ?? ''}
        localIndex={target.index}
        locationKey={location.key}
        rawState={rawState}
        routeState={routeState}
        navigate={navigate}
        goBack={goBack}
      />
    );
  }

  return (
    <ServerWatch
      system={system}
      serverPath={target.path}
      locationKey={location.key}
      rawState={rawState}
      routeState={routeState}
      navigate={navigate}
      goBack={goBack}
    />
  );
}

function LocalWatch({
  system,
  localId,
  localIndex,
  locationKey,
  rawState,
  routeState,
  navigate,
  goBack,
}: LocalWatchProps) {
  const files = localId ? getLocalVideos(localId) : [];
  if (!localId || files.length === 0) {
    return (
      <WatchMessage
        title="临时文件已失效"
        message="本机临时视频仅保存在当前页面内存中，刷新或关闭后不会保留，也不会被上传。请重新选择视频。"
        icon="warning"
        actionLabel="重新选择视频"
        onBack={goBack}
      />
    );
  }
  const file = files[localIndex];
  const items = localFilesToVideoItems(files);
  const item = items[localIndex];
  if (!file || !item) {
    return (
      <WatchMessage
        title="临时视频不存在"
        message="播放列表中没有这个序号，请返回重新选择视频。"
        icon="clapperboard"
        actionLabel="重新选择视频"
        onBack={goBack}
      />
    );
  }
  const fileProblem = localFileError(file);
  if (fileProblem) {
    return (
      <WatchMessage
        title="无法播放这个临时文件"
        message={fileProblem}
        icon="warning"
        actionLabel="重新选择视频"
        onBack={goBack}
      />
    );
  }
  return (
    <LocalPlayer
      system={system}
      file={file}
      item={item}
      items={items}
      localIndex={localIndex}
      localId={localId}
      locationKey={locationKey}
      rawState={rawState}
      routeState={routeState}
      navigate={navigate}
      goBack={goBack}
    />
  );
}

function LocalPlayer({
  system,
  file,
  item,
  items,
  localIndex,
  localId,
  locationKey,
  routeState,
  navigate,
  goBack,
}: LocalPlayerProps) {
  const preferences = usePlayerPreferences();
  const [retryNonce, setRetryNonce] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const mountedRef = useRef(true);
  const routeGuardRef = useRef({ key: locationKey, index: localIndex });
  routeGuardRef.current = { key: locationKey, index: localIndex };

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const localUrl = usePlayerLocalUrl(file);
  const queue = usePlayerQueue({
    mode: 'local',
    localItems: items,
    localIndex,
  });
  const subtitles = usePlayerSubtitles(EMPTY_SUBTITLES, item.path, false);

  const navigateToItem = useCallback(
    (targetItem: VideoItem) => {
      if (!mountedRef.current) return;
      const targetIndex = items.findIndex((entry) => entry.path === targetItem.path);
      if (targetIndex < 0 || targetIndex === localIndex) return;
      const nextState: WatchLocationState = {
        localId,
        item: targetItem,
        fromStart: false,
      };
      if (routeState.background) nextState.background = routeState.background;
      navigate(watchLocalUrl(targetIndex), { replace: true, state: nextState });
    },
    [items, localId, localIndex, navigate, routeState.background],
  );

  const selectQueueItem = useCallback(
    (targetItem: VideoItem) => {
      if (targetItem.path === item.path) return;
      navigateToItem(targetItem);
    },
    [item.path, navigateToItem],
  );

  const goStep = useCallback(
    async (direction: -1 | 1) => {
      if (!mountedRef.current) return;
      const guard = { ...routeGuardRef.current };
      const targetItem = await queue.goAdjacent(direction);
      if (
        !mountedRef.current ||
        routeGuardRef.current.key !== guard.key ||
        routeGuardRef.current.index !== guard.index ||
        !targetItem
      ) {
        return;
      }
      navigateToItem(targetItem);
    },
    [navigateToItem, queue.goAdjacent],
  );

  const onPrev = useCallback(() => {
    void goStep(-1);
  }, [goStep]);
  const onNext = useCallback(() => {
    void goStep(1);
  }, [goStep]);
  const handleEnded = useCallback(() => {
    if (!preferences.autoNext) return;
    return goStep(1);
  }, [goStep, preferences.autoNext]);
  const onRetry = useCallback(() => {
    if (!mountedRef.current) return;
    setRetryNonce((value) => value + 1);
  }, []);
  const onToggleFavorite = useCallback(() => undefined, []);

  const sessionKey = `local:${localId}:${localIndex}:${locationKey}:${retryNonce}`;
  const playback = usePlayerPlayback({
    videoRef,
    stageRef,
    sessionKey,
    historyReady: true,
    fromStart: routeState.fromStart === true,
    resumeSeconds: 0,
    rate: preferences.rate,
    setRate: preferences.setRate,
    onEnded: handleEnded,
    onPrev,
    onNext,
    onBack: goBack,
  });
  usePlaybackLease({
    enabled: system.localAccess === true,
    playing: playback.playing,
    localAccess: system.localAccess === true,
  });

  if (localUrl.error) {
    return (
      <WatchMessage
        title="无法读取临时视频"
        message={localUrl.error}
        icon="warning"
        actionLabel="重新选择视频"
        onBack={goBack}
      />
    );
  }

  const view: WatchPlayerView = {
    mode: 'local',
    workspaceId: system.workspaceId,
    title: item.title,
    contextLabel: '本机临时文件 · 不上传 · 刷新后失效',
    currentPath: item.path,
    stageRef,
    videoRef,
    sessionKey,
    sourceUrl: localUrl.url,
    posterUrl: null,
    loading: !localUrl.url,
    loadingLabel: '正在读取本机临时文件…',
    error: null,
    onRetry,
    onBack: goBack,
    downloadUrl: localUrl.url,
    downloadName: file.name,
    queue,
    onSelectQueue: selectQueueItem,
    onPrev,
    onNext,
    playback,
    preferences,
    subtitles,
    favorite: false,
    favoriteReady: false,
    onToggleFavorite,
  };
  return <WatchPlayerLayout {...view} />;
}

function ServerWatch({
  system,
  serverPath,
  locationKey,
  rawState,
  routeState,
  navigate,
  goBack,
}: ServerWatchProps) {
  const preferences = usePlayerPreferences();
  const [retryNonce, setRetryNonce] = useState(0);
  const [info, setInfo] = useState<InfoState>({
    path: '',
    attempt: -1,
    status: 'loading',
  });
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const mountedRef = useRef(true);
  const routeGuardRef = useRef({ key: locationKey, path: serverPath });
  routeGuardRef.current = { key: locationKey, path: serverPath };

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setInfo((previous) =>
      previous.path === serverPath &&
      previous.attempt === retryNonce &&
      previous.status === 'loading'
        ? previous
        : { path: serverPath, attempt: retryNonce, status: 'loading' },
    );
    void mediaInfo(serverPath, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setInfo({ path: serverPath, attempt: retryNonce, status: 'ready', value });
      })
      .catch((caught) => {
        if (controller.signal.aborted || isAbortError(caught)) return;
        setInfo({
          path: serverPath,
          attempt: retryNonce,
          status: 'error',
          error: watchErrorMessage(caught, '无法读取视频信息，请检查网络后重试。'),
        });
      });
    return () => controller.abort();
  }, [retryNonce, serverPath]);

  const matchingInfo =
    info.path === serverPath && info.attempt === retryNonce ? info : null;
  const activeInfo = matchingInfo?.status === 'ready' ? matchingInfo.value ?? null : null;
  const infoLoading = !matchingInfo || matchingInfo.status === 'loading';
  const infoError =
    matchingInfo?.status === 'error'
      ? matchingInfo.error ?? '无法读取视频信息，请重试。'
      : null;

  const stateItem = useMemo(
    () => (routeState.item?.path === serverPath ? safeVideoItem(routeState.item) : null),
    [routeState.item, serverPath],
  );
  const providedRaw = Array.isArray(routeState.queue) ? routeState.queue : null;
  const providedQueue = useMemo(
    () => (providedRaw ? sanitizeVideoQueue(providedRaw) : null),
    [providedRaw],
  );
  const seedItem = useMemo<VideoItem>(() => {
    const queued = providedQueue?.find((entry) => entry.path === serverPath);
    const source = stateItem ?? queued;
    return {
      ...(source ?? {}),
      path: serverPath,
      title: source?.title?.trim() || titleFor(serverPath),
    };
  }, [providedQueue, serverPath, stateItem]);

  const queue = usePlayerQueue({
    mode: providedRaw !== null ? 'provided' : 'folder',
    currentPath: serverPath,
    currentItem: seedItem,
    provided: providedQueue,
  });

  const queueItem = queue.items.find((entry) => entry.path === serverPath);
  const baseItem = useMemo<VideoItem>(() => {
    return {
      ...(queueItem ?? {}),
      ...(stateItem ?? {}),
      path: serverPath,
      title:
        stateItem?.title?.trim() ||
        queueItem?.title?.trim() ||
        titleFor(serverPath),
    };
  }, [queueItem, serverPath, stateItem]);

  const emptyFile = activeInfo?.size === 0;
  const versionItem = useMemo<VideoItem | undefined>(() => {
    if (!activeInfo) return undefined;
    return {
      ...baseItem,
      path: serverPath,
      size: activeInfo.size,
      modifiedAt: activeInfo.modifiedAt,
    };
  }, [activeInfo, baseItem, serverPath]);

  const history = useWatchHistory(system, versionItem);
  const record = useMemo(
    () => history.records.find((entry) => entry.path === serverPath),
    [history.records, serverPath],
  );
  const fromStart = routeState.fromStart === true;
  const resumeSeconds = useMemo(
    () =>
      !fromStart && history.ready && record && versionItem
        ? resumeAt(record, versionItem)
        : 0,
    [fromStart, history.ready, record, versionItem],
  );

  const subtitlePaths = activeInfo?.subtitles ?? EMPTY_SUBTITLES;
  const subtitles = usePlayerSubtitles(
    subtitlePaths,
    serverPath,
    Boolean(activeInfo) && !emptyFile,
  );
  useEffect(() => {
    if (subtitles.error) toast.error(subtitles.error);
  }, [subtitles.error]);

  const navigateToItem = useCallback(
    (targetItem: VideoItem) => {
      if (!mountedRef.current) return;
      const safe = safeVideoItem(targetItem, targetItem.title);
      if (!safe || safe.path === serverPath) return;
      navigate(watchPathUrl(safe.path), {
        replace: true,
        state: {
          ...objectState(rawState),
          item: safe,
          fromStart: false,
        },
      });
    },
    [navigate, rawState, serverPath],
  );

  const selectQueueItem = useCallback(
    (targetItem: VideoItem) => {
      if (targetItem.path === serverPath) return;
      navigateToItem(targetItem);
    },
    [navigateToItem, serverPath],
  );

  const goStep = useCallback(
    async (direction: -1 | 1) => {
      if (!mountedRef.current) return;
      const guard = { ...routeGuardRef.current };
      const targetItem = await queue.goAdjacent(direction);
      if (
        !mountedRef.current ||
        routeGuardRef.current.key !== guard.key ||
        routeGuardRef.current.path !== guard.path ||
        !targetItem
      ) {
        return;
      }
      navigateToItem(targetItem);
    },
    [navigateToItem, queue.goAdjacent],
  );

  const onPrev = useCallback(() => {
    void goStep(-1);
  }, [goStep]);
  const onNext = useCallback(() => {
    void goStep(1);
  }, [goStep]);
  const handleEnded = useCallback(() => {
    if (!mountedRef.current || !preferences.autoNext) return;
    return goStep(1);
  }, [goStep, preferences.autoNext]);

  const diagnoseError = useCallback(
    async (signal: AbortSignal) => {
      try {
        await mediaInfo(serverPath, signal);
        return null;
      } catch (caught) {
        if (signal.aborted || isAbortError(caught)) return null;
        return watchErrorMessage(
          caught,
          '视频加载失败，请重试或下载后使用本地播放器观看。',
        );
      }
    },
    [serverPath],
  );

  const sessionKey = `${serverPath}|${locationKey}|${retryNonce}`;
  const playback = usePlayerPlayback({
    videoRef,
    stageRef,
    sessionKey,
    historyReady: history.ready,
    fromStart,
    resumeSeconds,
    rate: preferences.rate,
    setRate: preferences.setRate,
    onEnded: handleEnded,
    onPrev,
    onNext,
    onBack: goBack,
    diagnoseError,
  });
  usePlaybackLease({
    enabled: system.localAccess === true,
    playing: playback.playing,
    localAccess: system.localAccess === true,
  });

  usePlayerProgress({
    enabled: !emptyFile,
    item: versionItem,
    history,
    videoRef,
    sessionKey,
  });

  const favorite = record?.favorite === true;
  const favoriteReady = history.ready && Boolean(versionItem) && !emptyFile;
  const onToggleFavorite = useCallback(() => {
    if (!mountedRef.current || !versionItem || !history.ready) return;
    if (!history.toggleFavorite(versionItem)) toast.warning('无法确认视频版本或个人身份，请刷新后再收藏。');
  }, [history.ready, history.toggleFavorite, versionItem]);
  const onRetry = useCallback(() => {
    if (!mountedRef.current) return;
    setRetryNonce((value) => value + 1);
  }, []);

  const sourceUrl =
    activeInfo && !emptyFile ? api.files.rawUrl(serverPath) : null;
  const posterUrl =
    activeInfo && !emptyFile ? api.files.thumbUrl(serverPath) : null;
  const downloadUrl = api.files.rawUrl(serverPath, { download: true });
  const emptyError = emptyFile ? '视频文件为空，无法播放。' : null;

  const view: WatchPlayerView = {
    mode: 'server',
    workspaceId: system.workspaceId,
    title: baseItem.title,
    contextLabel: parentRel(serverPath) || '共享空间',
    currentPath: serverPath,
    stageRef,
    videoRef,
    sessionKey,
    sourceUrl,
    posterUrl,
    loading: infoLoading,
    loadingLabel: '正在读取视频信息…',
    error: infoError ?? emptyError,
    errorTitle: infoError ? '无法读取视频' : emptyFile ? '无法播放空文件' : undefined,
    onRetry,
    onBack: goBack,
    downloadUrl,
    downloadName: baseName(serverPath),
    queue,
    onSelectQueue: selectQueueItem,
    onPrev,
    onNext,
    playback,
    preferences,
    subtitles,
    favorite,
    favoriteReady,
    onToggleFavorite,
  };
  return <WatchPlayerLayout {...view} />;
}
