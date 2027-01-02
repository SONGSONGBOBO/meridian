import {
  Captions,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  FastForward,
  ListVideo,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Rewind,
  RotateCcw,
  Star,
} from 'lucide-react';
import { PLAYBACK_RATES, watchSubtitleLabel } from './WatchUtils';
import type { PlayerSubtitlesController } from './usePlayerSubtitles';

export interface PlayerControlsProps {
  ready: boolean;
  playing: boolean;
  canPrev: boolean;
  canNext: boolean;
  queueLoading: boolean;
  favorite: boolean;
  favoriteReady: boolean;
  local: boolean;
  rate: number;
  autoNext: boolean;
  subtitles: PlayerSubtitlesController;
  fullscreen: boolean;
  onTogglePlay: () => void;
  onSeekBy: (delta: number) => void;
  onRestart: () => void;
  onPrev: () => void;
  onNext: () => void;
  onToggleFavorite: () => void;
  onRateChange: (rate: number) => void;
  onAutoNextChange: (value: boolean) => void;
  onToggleFullscreen: () => void;
}

export function PlayerControls({
  ready,
  playing,
  canPrev,
  canNext,
  queueLoading,
  favorite,
  favoriteReady,
  local,
  rate,
  autoNext,
  subtitles,
  fullscreen,
  onTogglePlay,
  onSeekBy,
  onRestart,
  onPrev,
  onNext,
  onToggleFavorite,
  onRateChange,
  onAutoNextChange,
  onToggleFullscreen,
}: PlayerControlsProps) {
  const singleSubtitle =
    subtitles.paths.length === 1 ? subtitles.paths[0] : undefined;
  const singleSubtitleOn = singleSubtitle !== undefined && subtitles.selectedIndex === 0;

  return (
    <div className="watch-controls" role="group" aria-label="播放控制">
      <div className="watch-control-group watch-transport">
        <button
          type="button"
          className="watch-control-button"
          onClick={onPrev}
          disabled={!canPrev || queueLoading}
          aria-label="上一个"
          aria-keyshortcuts="P"
          title={queueLoading ? '正在加载队列' : '上一个（P）'}
        >
          <ChevronLeft size={19} aria-hidden="true" />
          <span className="watch-control-label watch-hide-sm">上一个</span>
        </button>
        <button
          type="button"
          className="watch-control-button watch-jump-button"
          onClick={() => onSeekBy(-60)}
          disabled={!ready}
          aria-label="后退 60 秒"
          aria-keyshortcuts="Shift+ArrowLeft"
          title="后退 60 秒（Shift+←）"
        >
          <ChevronsLeft size={16} aria-hidden="true" />
          <span className="watch-control-label">-60秒</span>
        </button>
        <button
          type="button"
          className="watch-control-button"
          onClick={() => onSeekBy(-10)}
          disabled={!ready}
          aria-label="后退 10 秒"
          aria-keyshortcuts="J ArrowLeft"
          title="后退 10 秒（J 或左方向键）"
        >
          <Rewind size={16} aria-hidden="true" />
          <span className="watch-control-label">-10秒</span>
        </button>
        <button
          type="button"
          className="watch-control-button watch-control-button-primary"
          onClick={onTogglePlay}
          disabled={!ready}
          aria-label={playing ? '暂停' : '播放'}
          aria-keyshortcuts="Space K"
          title={playing ? '暂停（空格 / K）' : '播放（空格 / K）'}
        >
          {playing ? (
            <Pause size={18} fill="currentColor" aria-hidden="true" />
          ) : (
            <Play size={18} fill="currentColor" aria-hidden="true" />
          )}
          <span className="watch-control-label">{playing ? '暂停' : '播放'}</span>
        </button>
        <button
          type="button"
          className="watch-control-button"
          onClick={() => onSeekBy(10)}
          disabled={!ready}
          aria-label="前进 10 秒"
          aria-keyshortcuts="L ArrowRight"
          title="前进 10 秒（L 或右方向键）"
        >
          <FastForward size={16} aria-hidden="true" />
          <span className="watch-control-label">+10秒</span>
        </button>
        <button
          type="button"
          className="watch-control-button watch-jump-button"
          onClick={() => onSeekBy(60)}
          disabled={!ready}
          aria-label="前进 60 秒"
          aria-keyshortcuts="Shift+ArrowRight"
          title="前进 60 秒（Shift+→）"
        >
          <ChevronsRight size={16} aria-hidden="true" />
          <span className="watch-control-label">+60秒</span>
        </button>
        <button
          type="button"
          className="watch-control-button"
          onClick={onNext}
          disabled={!canNext || queueLoading}
          aria-label="下一个"
          aria-keyshortcuts="N"
          title={queueLoading ? '正在加载队列' : '下一个（N）'}
        >
          <ChevronRight size={19} aria-hidden="true" />
          <span className="watch-control-label watch-hide-sm">下一个</span>
        </button>
      </div>

      <div className="watch-control-group watch-extras">
        <button
          type="button"
          className="watch-control-button"
          onClick={onRestart}
          disabled={!ready}
          aria-label="从头播放"
          title="从头播放"
        >
          <RotateCcw size={16} aria-hidden="true" />
          <span className="watch-control-label">从头</span>
        </button>

        {!local ? (
          <button
            type="button"
            className="watch-control-button"
            onClick={onToggleFavorite}
            disabled={!favoriteReady}
            aria-label={favorite ? '取消收藏' : '收藏'}
            aria-pressed={favorite}
            title={favorite ? '取消收藏' : '收藏'}
          >
            <Star
              size={16}
              fill={favorite ? 'currentColor' : 'none'}
              aria-hidden="true"
            />
            <span className="watch-control-label">{favorite ? '已收藏' : '收藏'}</span>
          </button>
        ) : null}

        <select
          className="watch-select"
          value={String(rate)}
          disabled={!ready}
          onChange={(event) => onRateChange(Number(event.target.value))}
          aria-label="播放速度"
          title="播放速度"
        >
          {PLAYBACK_RATES.map((option) => (
            <option key={option} value={String(option)}>
              {option}×
            </option>
          ))}
        </select>

        {singleSubtitle ? (
          <button
            type="button"
            className="watch-control-button"
            onClick={() => subtitles.setSelectedIndex(singleSubtitleOn ? null : 0)}
            disabled={!ready || subtitles.loading}
            aria-label={singleSubtitleOn ? '关闭字幕' : '开启字幕'}
            aria-pressed={singleSubtitleOn}
            title={
              subtitles.error ??
              `${singleSubtitleOn ? '关闭字幕' : '开启字幕'}（${watchSubtitleLabel(singleSubtitle)}）`
            }
          >
            {subtitles.loading ? (
              <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
            ) : (
              <Captions size={17} aria-hidden="true" />
            )}
            <span className="watch-control-label">字幕</span>
          </button>
        ) : subtitles.paths.length > 1 ? (
          <label className="watch-subtitle-select">
            <Captions size={17} aria-hidden="true" />
            <select
              className="watch-select"
              value={
                subtitles.selectedIndex === null ? '' : String(subtitles.selectedIndex)
              }
              disabled={!ready}
              onChange={(event) =>
                subtitles.setSelectedIndex(
                  event.target.value === '' ? null : Number(event.target.value),
                )
              }
              aria-label="字幕"
              title={subtitles.error ?? '字幕'}
            >
              <option value="">字幕：关</option>
              {subtitles.paths.map((path, index) => (
                <option key={path} value={String(index)}>
                  {watchSubtitleLabel(path)}
                </option>
              ))}
            </select>
            {subtitles.loading ? (
              <LoaderCircle
                size={15}
                className="animate-spin watch-select-spinner"
                aria-label="正在加载字幕"
              />
            ) : null}
          </label>
        ) : null}

        <button
          type="button"
          className="watch-control-button"
          onClick={() => onAutoNextChange(!autoNext)}
          aria-label="自动连播"
          aria-pressed={autoNext}
          title="自动连播：播完当前视频后播放队列下一项，末尾不循环"
        >
          <ListVideo size={17} aria-hidden="true" />
          <span className="watch-control-label watch-auto-full">自动连播</span>
          <span className="watch-control-label watch-auto-short">连播</span>
        </button>

        <button
          type="button"
          className="watch-control-button"
          onClick={onToggleFullscreen}
          disabled={!ready}
          aria-label={fullscreen ? '退出全屏' : '全屏'}
          aria-pressed={fullscreen}
          aria-keyshortcuts="F"
          title={fullscreen ? '退出全屏（F）' : '全屏（F）'}
        >
          {fullscreen ? (
            <Minimize2 size={17} aria-hidden="true" />
          ) : (
            <Maximize2 size={17} aria-hidden="true" />
          )}
          <span className="watch-control-label">全屏</span>
        </button>
      </div>
    </div>
  );
}
