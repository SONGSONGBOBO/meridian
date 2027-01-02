import { useEffect, useRef, useState } from 'react';
import {
  Info, Maximize, Minimize, Pause, Play, RefreshCw, SkipBack, SkipForward, Square, Volume2, VolumeX,
} from 'lucide-react';
import { toast } from 'sonner';
import { Spinner } from '../../components/ui/spinner';
import { useLive } from './context';
import { diagnostics } from './health';
import { ChannelOptions, Diagnostics, usePlayerKeys } from './PlayerActions';
import { channelNumber, duration, modeName, tune, watchable, type Selection } from './policy';
import { usePlayback, useFullscreen } from './usePlayback';
import type { Channel, Recording } from './types';

interface PlayerProps {
  choice: Selection | null;
  channel?: Channel;
  recording?: Recording;
  favorite: boolean;
  canStep: boolean;
  select: (choice: Selection | null) => void;
  step: (delta: -1 | 1) => void;
  toggleFavorite: (id: string) => void;
  watched: (id: string) => void;
}

export function Player({ choice, channel, recording, select, step, canStep, watched, ...favorite }: PlayerProps) {
  const { catalog } = useLive();
  const { video, info, toggle, retry, seek } = usePlayback(choice, channel, watched);
  const stage = useRef<HTMLDivElement>(null);
  const { full, expanded, fullscreen } = useFullscreen(stage, video);
  const [details, setDetails] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hover, setHover] = useState(true);
  const timeout = useRef<number | undefined>(undefined);
  const status = info?.state;
  const active = status === 'playing' || status === 'buffering';
  const failed = status === 'failed';
  const loading = choice && (!status || status === 'loading');
  const replay = !!(recording || choice?.program);
  const timeshift = choice?.mode === 'timeshift';
  const request = info?.request;
  const mode = request && 'mode' in request ? request.mode : choice?.mode;
  const lineId = request && 'lineId' in request ? request.lineId : choice?.lineId;
  const line = channel?.lines.find(l => l.id === lineId) ?? channel?.lines[0];
  const position = info?.position ?? 0;
  const end = info?.end ?? 0;
  const start = info?.start ?? 0;
  const title = recording?.title ?? choice?.program?.title ?? channel?.name;
  const visible = !active || hover || details;

  function reveal() {
    window.clearTimeout(timeout.current);
    setHover(true);
    timeout.current = window.setTimeout(() => setHover(false), 2800);
  }
  useEffect(() => {
    reveal();
    return () => window.clearTimeout(timeout.current);
  }, [choice]);

  function changeVolume(value: number) {
    if (!video.current) return;
    video.current.volume = value;
    video.current.muted = value === 0;
  }
  function mute() {
    const node = video.current;
    if (!node) return;
    if (node.volume === 0) changeVolume(0.7);
    else node.muted = !node.muted;
    reveal();
  }
  function play() {
    reveal();
    if (!choice && channel) select(tune(channel));
    else if (failed || status === 'ended') retry();
    else toggle();
  }
  function showInfo() { setDetails(v => !v); reveal(); }
  const digits = usePlayerKeys({
    play, mute, full: fullscreen, info: showInfo, step,
    dial: number => {
      const station = watchable(catalog.channels).find(c => c.number === number);
      if (station) select(tune(station));
      else toast.info('没有找到这个台号');
    },
    seek: delta => { if (replay || timeshift) { seek(position + delta); reveal(); } },
  });

  return (
    <>
      <div className="live-screen" data-theme="dark" ref={stage} data-expanded={expanded}
        data-visible={visible} onPointerMove={reveal} onFocusCapture={reveal}>
        <video ref={video} playsInline preload="auto" aria-label={title}
          onVolumeChange={e => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted); }}
          onClick={reveal} onDoubleClick={() => void fullscreen()} />
        {!choice && (
          <div className="live-slate">
            <div className="live-standby" aria-hidden />
            <button onClick={play} aria-label={'播放' + title}><Play size={25} fill="currentColor" /></button>
            <strong>{title}</strong>
            <span>点击收看</span>
          </div>
        )}
        {!choice && full && <button className="live-exit-full" aria-label="退出全屏"
          onClick={() => void fullscreen()}><Minimize size={18} /></button>}
        {choice && (
          <>
            <div className="live-osd">
              <span className="live-indicator" data-on={active}>
                {recording ? '录像' : replay ? '回看' : timeshift ? '时移' : active ? '直播' : status === 'paused' ? '暂停' : '频道'}
              </span>
              <span>{channel && channelNumber(channel) + '　'}{title}</span>
              <button title="播放信息与快捷键 (I)" aria-label="播放信息与快捷键" aria-expanded={details} onClick={showInfo}>
                <Info size={18} />
              </button>
            </div>
            {loading && <div className="live-message" role="status">
              <Spinner className="text-white" size={23} />
              <span>{info?.issue ? (info.issue === 'decode' ? '无法解码' : info.issue === 'stall' ? '画面停滞'
                : info.issue === 'processor' ? '主机处理失败' : '信号中断') + '，正在重试'
                : info?.engine ? '正在等待首帧' : '正在连接主机'}</span>
              {line && !recording && <small>{line.name}　{modeName(mode)}{info && info.attempt > 1 ? '　尝试 ' + info.attempt : ''}</small>}
            </div>}
            {status === 'buffering' && <div className="live-message live-buffer" role="status"><Spinner className="text-white" />正在缓冲</div>}
            {(status === 'blocked' || status === 'ended') && <div className="live-message">
              <button className="live-overlay-action" onClick={play}>
                <Play size={18} fill="currentColor" />{status === 'blocked' ? '点击播放' : '重新播放'}
              </button>
              {status === 'blocked' && <small>浏览器需要你确认播放</small>}
            </div>}
            {failed && <div className="live-message" role="alert">
              <span>{info?.issue ? diagnostics[info.issue] : '暂时无法播放'}</span>
              <button className="live-overlay-action" onClick={retry}><RefreshCw size={15} />重新尝试</button>
            </div>}
            <div className="live-transport">
              {(timeshift || replay) && !failed && <div className="live-scrub">
                <span>{timeshift ? '−' + duration(end - position) : duration(position - start)}</span>
                <input type="range" aria-label={timeshift ? '时移进度' : '播放进度'} min={start} max={end}
                  disabled={end <= start} step="0.1" value={Math.max(start, Math.min(end, position))}
                  onChange={e => seek(Number(e.target.value))} />
                {timeshift ? <button onClick={() => seek(end - 0.5)}>直播点</button> : <span>{duration(end - start)}</span>}
              </div>}
              <div className="live-controls">
                <button title="上一频道 (↑)" aria-label="上一频道" disabled={!canStep} onClick={() => step(-1)}><SkipBack size={17} /></button>
                <button title="播放或暂停 (K)" aria-label={active ? '暂停' : '播放'} disabled={!!loading} onClick={play}>
                  {active ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" />}
                </button>
                <button title="下一频道 (↓)" aria-label="下一频道" disabled={!canStep} onClick={() => step(1)}><SkipForward size={17} /></button>
                <button title="停止并释放播放连接" aria-label="停止" onClick={() => {
                  if (full) void fullscreen();
                  setDetails(false);
                  select(null);
                }}><Square size={15} /></button>
                <button title="静音 (M)" aria-label={muted ? '取消静音' : '静音'} onClick={mute}>
                  {muted || !volume ? <VolumeX size={18} /> : <Volume2 size={18} />}
                </button>
                <input className="live-volume" aria-label="音量" type="range" min="0" max="1" step="0.01"
                  value={muted ? 0 : volume} onChange={e => changeVolume(Number(e.target.value))} />
                <span className="live-quality">{info?.firstFrameMs !== undefined && !!info.quality?.height &&
                  info.quality.height + 'p'}</span>
                <button title="全屏 (F)" aria-label={full ? '退出全屏' : '全屏'} onClick={() => void fullscreen()}>
                  {full ? <Minimize size={18} /> : <Maximize size={18} />}
                </button>
              </div>
            </div>
            {details && <Diagnostics video={video} info={info} line={recording ? undefined : line} close={showInfo} />}
          </>
        )}
        {!!digits && <output className="live-digits">{digits}</output>}
      </div>
      {channel && !recording && <ChannelOptions channel={channel} line={line} choice={choice} select={select} {...favorite} />}
    </>
  );
}
