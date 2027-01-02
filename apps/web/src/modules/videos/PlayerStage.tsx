import { useEffect, type RefObject } from 'react';
import {
  Download,
  LoaderCircle,
  Play,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { Spinner } from '../../components/ui/spinner';
import type { PlayerVideoEvents } from './usePlayerPlayback';
import type { PlayerSubtitleTrack } from './usePlayerSubtitles';

export interface PlayerStageProps {
  stageRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  sessionKey: string;
  sourceUrl: string | null;
  /** MSE controllers own the element's src and detach on source changes. */
  attachMedia?: (video: HTMLVideoElement) => () => void;
  posterUrl?: string | null;
  title: string;
  subtitleTrack: PlayerSubtitleTrack | null;
  videoEvents: PlayerVideoEvents;
  metadataReady: boolean;
  blocked: boolean;
  buffering: boolean;
  loading: boolean;
  loadingLabel?: string;
  error: string | null;
  errorTitle?: string;
  onRetry: () => void;
  onBack: () => void;
  onPlayBlocked: () => void;
  downloadUrl: string | null;
  downloadName?: string;
}

export function PlayerStage({
  stageRef,
  videoRef,
  sessionKey,
  sourceUrl,
  attachMedia,
  posterUrl,
  title,
  subtitleTrack,
  videoEvents,
  metadataReady,
  blocked,
  buffering,
  loading,
  loadingLabel,
  error,
  errorTitle,
  onRetry,
  onBack,
  onPlayBlocked,
  downloadUrl,
  downloadName,
}: PlayerStageProps) {
  useEffect(() => {
    const video = videoRef.current;
    if (video && sourceUrl && attachMedia) return attachMedia(video);
  }, [attachMedia, sessionKey, sourceUrl, videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const selectedElement = video.querySelector<HTMLTrackElement>(
      'track[data-watch-active="true"]',
    );
    const selectedTrack = selectedElement?.track ?? null;
    for (let index = 0; index < video.textTracks.length; index += 1) {
      const track = video.textTracks[index];
      track.mode = selectedTrack && track === selectedTrack ? 'showing' : 'disabled';
    }
  }, [sessionKey, sourceUrl, subtitleTrack?.url, videoRef]);

  const waitingForMetadata = Boolean(sourceUrl) && !metadataReady && !loading && !error;

  return (
    <div ref={stageRef} className={`player-stage${error ? ' is-error' : ''}`}>
      {sourceUrl ? (
        <video
          key={sessionKey}
          ref={videoRef}
          src={attachMedia ? undefined : sourceUrl}
          poster={posterUrl ?? undefined}
          controls
          playsInline
          preload="metadata"
          className="player-video"
          aria-label={`正在播放：${title}`}
          {...videoEvents}
        >
          {subtitleTrack ? (
            <track
              key={subtitleTrack.url}
              data-watch-active="true"
              kind="subtitles"
              label={subtitleTrack.label}
              srcLang={subtitleTrack.lang}
              src={subtitleTrack.url}
              default
            />
          ) : null}
        </video>
      ) : null}

      {loading && !error ? (
        <div className="player-loading" role="status" aria-live="polite">
          <Spinner size={24} className="text-white" />
          <span>{loadingLabel ?? '正在准备视频…'}</span>
        </div>
      ) : null}

      {waitingForMetadata ? (
        <div className="player-loading player-loading-passive" role="status" aria-live="polite">
          <Spinner size={22} className="text-white" />
          <span>正在加载视频…</span>
        </div>
      ) : null}

      {blocked && !error ? (
        <div className="player-blocked">
          <button
            type="button"
            className="watch-stage-button watch-stage-button-primary"
            onClick={onPlayBlocked}
          >
            <Play size={17} aria-hidden="true" />
            点击播放
          </button>
          <span>浏览器阻止了自动播放</span>
        </div>
      ) : null}

      {buffering && !error && !blocked ? (
        <div className="player-buffering" role="status">
          <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
          缓冲中
        </div>
      ) : null}

      {error ? (
        <div className="player-error" role="alert">
          <div className="player-error-body">
            <span className="player-error-icon" aria-hidden="true">
              <TriangleAlert size={22} />
            </span>
            <h2>{errorTitle ?? '无法播放此视频'}</h2>
            <p>{error}</p>
            <div className="player-error-actions">
              <button
                type="button"
                className="watch-stage-button watch-stage-button-primary"
                onClick={onRetry}
              >
                <RefreshCw size={15} aria-hidden="true" />
                重试
              </button>
              {downloadUrl ? (
                <a
                  className="watch-stage-button"
                  href={downloadUrl}
                  download={downloadName || undefined}
                >
                  <Download size={15} aria-hidden="true" />
                  下载
                </a>
              ) : null}
              <button type="button" className="watch-stage-button" onClick={onBack}>
                返回
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
