import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { ArrowLeft, ListVideo } from 'lucide-react';
import type { VideoItem } from './model';
import { watchStageAspect } from './WatchUtils';
import { PlayerControls } from './PlayerControls';
import { FilmInfo } from './FrameDetails';
import { PlayerStage, type PlayerStageProps } from './PlayerStage';
import { WatchQueue } from './WatchQueue';
import type { PlayerPlaybackController } from './usePlayerPlayback';
import type { PlayerPreferences } from './usePlayerPreferences';
import type { PlayerQueueController } from './usePlayerQueue';
import type { PlayerSubtitlesController } from './usePlayerSubtitles';

export interface WatchPlayerView {
  mode: 'server' | 'local';
  workspaceId?: string;
  title: string;
  contextLabel: string;
  currentPath?: string;
  stageRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  sessionKey: string;
  sourceUrl: string | null;
  attachMedia?: PlayerStageProps['attachMedia'];
  headerTools?: ReactNode;
  posterUrl?: string | null;
  loading: boolean;
  loadingLabel?: string;
  error: string | null;
  errorTitle?: string;
  onRetry: () => void;
  onBack: () => void;
  downloadUrl: string | null;
  downloadName?: string;
  queue: PlayerQueueController;
  onSelectQueue: (item: VideoItem, index: number) => void;
  onPrev: () => void;
  onNext: () => void;
  playback: PlayerPlaybackController;
  preferences: PlayerPreferences;
  subtitles: PlayerSubtitlesController;
  favorite: boolean;
  favoriteReady: boolean;
  onToggleFavorite: () => void;
}

function shouldCloseQueueAfterSelect(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(orientation: landscape)').matches &&
    (window.innerWidth < 960 || window.innerHeight <= 560)
  );
}

export function WatchPlayerLayout(view: WatchPlayerView) {
  const [queueOpen, setQueueOpen] = useState(() => {
    if (typeof window === 'undefined') return true;
    return (
      window.matchMedia('(orientation: portrait)').matches ||
      window.matchMedia('(min-width: 960px) and (min-height: 561px)').matches
    );
  });
  const autoClosedRef = useRef(false);
  const smallLandscapeRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const portraitQuery = window.matchMedia('(orientation: portrait)');
    const apply = () => {
      const smallLandscape =
        !portraitQuery.matches &&
        (window.innerWidth < 960 || window.innerHeight <= 560);
      if (portraitQuery.matches) {
        if (autoClosedRef.current) {
          autoClosedRef.current = false;
          setQueueOpen(true);
        }
      } else if (smallLandscape && !smallLandscapeRef.current) {
        autoClosedRef.current = true;
        setQueueOpen(false);
      }
      smallLandscapeRef.current = smallLandscape;
    };
    apply();
    portraitQuery.addEventListener('change', apply);
    window.addEventListener('resize', apply);
    return () => {
      portraitQuery.removeEventListener('change', apply);
      window.removeEventListener('resize', apply);
    };
  }, []);

  const handleQueueSelect = useCallback(
    (item: VideoItem, index: number) => {
      if (shouldCloseQueueAfterSelect()) setQueueOpen(false);
      view.onSelectQueue(item, index);
    },
    [view.onSelectQueue],
  );
  const closeQueue = useCallback(() => setQueueOpen(false), []);

  const currentOrdinal =
    view.queue.index >= 0 && view.queue.total > 0
      ? view.queue.mode === 'folder'
        ? view.queue.offset + view.queue.index + 1
        : view.queue.index + 1
      : undefined;
  const stageError = view.error ?? view.playback.error;
  const controlsReady =
    Boolean(view.sourceUrl) && view.playback.metadataReady && !stageError;
  const rootStyle = {
    '--watch-stage-ratio': `${watchStageAspect(view.playback.aspectRatio).toFixed(4)} / 1`,
  } as CSSProperties;

  return (
    <div
      className={`watch-root${queueOpen ? ' has-queue' : ''}`}
      data-theme="dark"
      style={rootStyle}
    >
      <header className="watch-header">
        <button
          type="button"
          className="watch-header-button watch-back"
          onClick={view.onBack}
          aria-label="返回"
          aria-keyshortcuts="Escape"
          title="返回（Esc）"
        >
          <ArrowLeft size={20} aria-hidden="true" />
          <span className="watch-back-text">返回</span>
        </button>
        <div className="watch-heading">
          <h1 title={view.title}>{view.title}</h1>
          {view.contextLabel ? <p title={view.contextLabel}>{view.contextLabel}</p> : null}
        </div>
        {view.headerTools}
        {view.sourceUrl && <FilmInfo key={view.sessionKey} video={view.videoRef} />}
        <button
          type="button"
          className="watch-header-button watch-queue-toggle"
          onClick={() => setQueueOpen((open) => !open)}
          aria-expanded={queueOpen}
          aria-controls="watch-queue-panel"
          aria-label={queueOpen ? '收起播放队列' : '展开播放队列'}
          title={queueOpen ? '收起播放队列' : '展开播放队列'}
        >
          <ListVideo size={19} aria-hidden="true" />
          <span>队列</span>
        </button>
      </header>

      <main className="watch-body">
        <section className="watch-main" aria-label="视频播放器">
          <PlayerStage
            stageRef={view.stageRef}
            videoRef={view.videoRef}
            sessionKey={view.sessionKey}
            sourceUrl={view.sourceUrl}
            attachMedia={view.attachMedia}
            posterUrl={view.posterUrl}
            title={view.title}
            subtitleTrack={view.subtitles.track}
            videoEvents={view.playback.videoEvents}
            metadataReady={view.playback.metadataReady}
            blocked={view.playback.blocked}
            buffering={view.playback.buffering}
            loading={view.loading}
            loadingLabel={view.loadingLabel}
            error={stageError}
            errorTitle={view.errorTitle}
            onRetry={view.onRetry}
            onBack={view.onBack}
            onPlayBlocked={view.playback.play}
            downloadUrl={view.downloadUrl}
            downloadName={view.downloadName}
          />
          <PlayerControls
            ready={controlsReady}
            playing={view.playback.playing}
            canPrev={view.queue.hasPrev}
            canNext={view.queue.hasNext}
            queueLoading={view.queue.loading}
            favorite={view.favorite}
            favoriteReady={view.favoriteReady}
            local={view.mode === 'local'}
            rate={view.preferences.rate}
            autoNext={view.preferences.autoNext}
            subtitles={view.subtitles}
            fullscreen={view.playback.fullscreen}
            onTogglePlay={view.playback.togglePlay}
            onSeekBy={view.playback.seekBy}
            onRestart={view.playback.restart}
            onPrev={view.onPrev}
            onNext={view.onNext}
            onToggleFavorite={view.onToggleFavorite}
            onRateChange={view.playback.setRate}
            onAutoNextChange={view.preferences.setAutoNext}
            onToggleFullscreen={view.playback.toggleFullscreen}
          />
        </section>

        <WatchQueue
          open={queueOpen}
          mode={view.queue.mode}
          workspaceId={view.workspaceId}
          items={view.queue.items}
          currentPath={view.currentPath}
          currentOrdinal={currentOrdinal}
          offset={view.queue.offset}
          total={view.queue.total}
          loading={view.queue.loading}
          error={view.queue.error}
          windowed={view.queue.windowed}
          onSelect={handleQueueSelect}
          onClose={closeQueue}
          onRetry={view.queue.retry}
        />
      </main>
    </div>
  );
}
