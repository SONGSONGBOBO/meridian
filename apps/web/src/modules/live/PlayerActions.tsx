import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, CircleDot, History, X } from 'lucide-react';
import { FrameDetails } from '../videos/FrameDetails';
import { useLive } from './context';
import { diagnostics } from './health';
import { channelNumber, modeName, modes, tune, type Selection } from './policy';
import type { PlaybackInfo } from './session';
import { Favorite } from './Stations';
import type { Channel, Line, Mode } from './types';

interface ChannelOptions {
  channel: Channel;
  line?: Line;
  choice: Selection | null;
  favorite: boolean;
  toggleFavorite: (id: string) => void;
  select: (choice: Selection | null) => void;
}

export function ChannelOptions({ channel, line, choice, favorite, toggleFavorite, select }: ChannelOptions) {
  const { catalog, schedule } = useLive();
  const selected = choice?.mode ?? 'auto';
  const allowed = (Object.keys(modes) as Mode[]).filter(value =>
    value === 'auto' || value === 'proxy' && line?.protocol === 'hls' ||
    catalog.ffmpeg && value !== 'proxy' && (value !== 'software' || catalog.settings.software));
  return (
    <div className="live-channel-options">
      <div className="live-station-title">
        <span className="live-number">{channelNumber(channel)}</span>
        <strong title={channel.name}>{channel.name}</strong>
        <Favorite channel={channel} active={favorite} toggle={toggleFavorite} />
      </div>
      <div className="live-options">
        <label className="live-picker">
          <span>{line?.name || '线路'}</span><ChevronDown size={14} />
          <select aria-label="播放线路" value={line?.id ?? ''}
            onChange={e => select(tune(channel, e.target.value, selected === 'proxy' ? 'auto' : selected, choice?.program))}>
            {channel.lines.map((l, index) => (
              <option key={l.id} value={l.id}>{l.name || '线路 ' + (index + 1)}　{l.protocol.toUpperCase()}</option>
            ))}
          </select>
        </label>
        <label className="live-picker" title="播放方式">
          <span>{modeName(selected)}</span><ChevronDown size={14} />
          <select aria-label="播放方式" value={selected}
            onChange={e => select(tune(channel, line?.id, e.target.value as Mode, choice?.program))}>
            {allowed.filter(m => m !== 'timeshift' || !choice?.program).map(value =>
              <option key={value} value={value}>{modes[value]}</option>)}
          </select>
        </label>
        {catalog.ffmpeg && !choice?.program && <button className="live-quick"
          onClick={() => select(tune(channel, line?.id, selected === 'timeshift' ? 'auto' : 'timeshift'))}
          title={selected === 'timeshift' ? '回到直播' : '开启时移，最多保留 ' + catalog.settings.timeshiftMinutes + ' 分钟'}>
          <History size={15} />{selected === 'timeshift' ? '回直播' : '时移'}
        </button>}
        {catalog.admin && catalog.ffmpeg && <button className="live-quick"
          onClick={() => schedule({ channel, lineId: line?.id })}><CircleDot size={14} />录制</button>}
      </div>
    </div>
  );
}

export function Diagnostics({ info, line, close, video }: {
  info: PlaybackInfo | null; line?: Line; close: () => void; video: RefObject<HTMLVideoElement | null>;
}) {
  const encoder = info?.encoder && /^[a-zA-Z0-9_.-]{1,32}$/.test(info.encoder) ? info.encoder : '';
  return (
    <div className="live-diagnostics" aria-label="播放信息">
      <header><strong>播放信息</strong><button aria-label="关闭播放信息" onClick={close}><X size={16} /></button></header>
      <dl>
        {line && <><dt>线路</dt><dd>{line.name}　{line.protocol.toUpperCase()}</dd></>}
        <dt>播放引擎</dt><dd>{info?.engine ?? '等待媒体'}</dd>
        <dt>主机处理</dt><dd>{info?.mode ? modeName(info.mode) : '等待主机'}{encoder && '　' + encoder}</dd>
        <FrameDetails quality={info?.quality} video={video} />
        <dt>首帧</dt><dd>{info?.firstFrameMs === undefined ? '尚未确认' : info.firstFrameMs + ' ms'}</dd>
      </dl>
      {info?.issue && <p>{info.attempt > 1 && info.state !== 'failed' ? '上次尝试　' : ''}{diagnostics[info.issue]}</p>}
      <p>↑ ↓ 换台　数字选台　K 暂停　M 静音　F 全屏</p>
    </div>
  );
}

export function usePlayerKeys(actions: {
  play: () => void;
  mute: () => void;
  full: () => void;
  info: () => void;
  step: (step: -1 | 1) => void;
  dial: (channel: number) => void;
  seek: (delta: number) => void;
}) {
  const ref = useRef(actions);
  ref.current = actions;
  const [digits, setDigits] = useState('');
  useEffect(() => {
    let pending = '';
    let timer: number | undefined;
    const tune = () => {
      window.clearTimeout(timer);
      if (pending) ref.current.dial(Number(pending));
      pending = '';
      setDigits('');
    };
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (document.querySelector('[role="dialog"], [role="menu"]') ||
        target?.closest('input,textarea,select,[contenteditable="true"],[role="slider"]')) return;
      const key = e.key.toLowerCase();
      if (/^\d$/.test(key)) {
        e.preventDefault();
        pending = (pending + key).slice(-6);
        setDigits(pending);
        window.clearTimeout(timer);
        timer = window.setTimeout(tune, 1200);
        return;
      }
      if (pending && key === 'enter') {
        e.preventDefault();
        return tune();
      }
      if (e.repeat && key !== 'arrowleft' && key !== 'arrowright') return;
      switch (key) {
        case ' ': if (target?.closest('button,a,summary')) return;
          ref.current.play(); break;
        case 'k': ref.current.play(); break;
        case 'm': ref.current.mute(); break;
        case 'f': ref.current.full(); break;
        case 'i': ref.current.info(); break;
        case 'arrowup': ref.current.step(-1); break;
        case 'arrowdown': ref.current.step(1); break;
        case 'arrowleft': ref.current.seek(-10); break;
        case 'arrowright': ref.current.seek(10); break;
        default: return;
      }
      e.preventDefault();
    }
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      window.clearTimeout(timer);
    };
  }, []);
  return digits;
}
