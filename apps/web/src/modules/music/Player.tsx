import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useStore } from 'zustand';
import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Heart,
  Headphones,
  ListMusic,
  LoaderCircle,
  MessageSquareQuote,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
  X,
  GripVertical,
  Trash2,
  Check,
} from 'lucide-react';
import { toast } from 'sonner';
import { Artwork, tint } from './Artwork';
import { Lyrics, AddLyrics } from './Lyrics';
import { formatTime, sourceName, trackKey, type Track } from './model';
import type { MusicSession } from './session';
import { useView, detail } from './ui';

type SessionProps = { session: MusicSession };
function Slider({
  value,
  limit = 1,
  onChange,
  label,
  step = 0.01,
  extra = 0,
  disabled = false,
  description,
}: {
  value: number;
  limit?: number;
  onChange: (v: number) => void;
  label: string;
  step?: number;
  extra?: number;
  disabled?: boolean;
  description?: string;
}) {
  const pos = limit ? Math.min(100, Math.max(0, (value / limit) * 100)) : 0;
  return (
    <input
      type="range"
      min="0"
      max={limit || 1}
      step={step}
      value={Math.min(value, limit || 1)}
      disabled={disabled}
      aria-label={label}
      aria-valuetext={description}
      onChange={(e) => onChange(Number(e.target.value))}
      style={{ '--mu-pos': pos + '%', '--mu-cache': (limit ? (extra / limit) * 100 : 0) + '%' } as CSSProperties}
    />
  );
}
const Timeline = memo(function Timeline({ session: s }: SessionProps) {
  const { time, duration, buffered } = useStore(s.clock);
  return (
    <div className="mu-timeline">
      <Slider
        label="播放进度"
        value={time}
        extra={buffered}
        limit={duration}
        step={0.1}
        disabled={!duration}
        onChange={(v) => s.seek(v)}
        description={formatTime(time) + ' / ' + formatTime(duration)}
      />
      <div>
        <span>{formatTime(time)}</span>
        <span>{duration ? '−' + formatTime(duration - time) : '--:--'}</span>
      </div>
    </div>
  );
});
function EmptyFace() {
  const { files, open } = useView();
  return (
    <div className="mu-idle">
      <b>从一首歌开始</b>
      <span>本机文件直接播放，主机曲库多端共享</span>
      <button className="mu-white-button" onClick={() => files()}>
        <Play size={16} fill="currentColor" />
        打开本机音频
      </button>
      <button className="mu-subtle-on-dark" onClick={() => open({ kind: 'sources' })}>
        浏览音乐源 <ChevronRight size={15} />
      </button>
    </div>
  );
}
function Transport({ session: s }: SessionProps) {
  const playing = useStore(s.state, (v) => v.playing);
  const pending = useStore(s.state, (v) => v.pending);
  const waiting = useStore(s.state, (v) => v.waiting);
  const repeat = useStore(s.state, (v) => v.repeat);
  const shuffle = useStore(s.state, (v) => v.shuffle);
  return (
    <div className="mu-transport">
      <button
        title="随机播放"
        aria-label="随机播放"
        aria-pressed={shuffle}
        onClick={() => {
          s.settings({ shuffle: !shuffle });
          toast(shuffle ? '按队列顺序播放' : '随机播放已开启');
        }}
      >
        <Shuffle size={20} />
      </button>
      <button title="上一首" aria-label="上一首" onClick={() => void s.advance(-1)}>
        <SkipBack size={26} fill="currentColor" />
      </button>
      <button className="mu-play" aria-label={pending ? '取消切换' : playing ? '暂停' : '播放'} onClick={s.toggle}>
        {pending || waiting ? (
          <LoaderCircle size={25} className="animate-spin" />
        ) : playing ? (
          <Pause size={28} fill="currentColor" />
        ) : (
          <Play size={27} fill="currentColor" className="mu-nudge" />
        )}
      </button>
      <button title="下一首" aria-label="下一首" onClick={() => void s.advance(1)}>
        <SkipForward size={26} fill="currentColor" />
      </button>
      <button
        title={repeat === 'off' ? '顺序播放' : repeat === 'all' ? '列表循环' : '单曲循环'}
        aria-label="切换循环模式"
        aria-pressed={repeat !== 'off'}
        onClick={() => {
          const next = repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off';
          s.settings({ repeat: next });
          toast(next === 'one' ? '单曲循环' : next === 'all' ? '列表循环' : '顺序播放');
        }}
      >
        {repeat === 'one' ? <Repeat1 size={21} /> : <Repeat size={21} />}
      </button>
    </div>
  );
}
function Volume({ session: s }: SessionProps) {
  const level = useStore(s.state, (v) => v.volume),
    muted = useStore(s.state, (v) => v.muted);
  return (
    <div className="mu-volume">
      <button
        aria-label={muted || !level ? '取消静音' : '静音'}
        title="静音"
        onClick={() => s.settings({ volume: level || 0.6, muted: level ? !muted : false })}
      >
        {muted || !level ? <VolumeX size={19} /> : level < 0.5 ? <Volume1 size={19} /> : <Volume2 size={19} />}
      </button>
      {s.softwareVolume ? (
        <Slider
          label="音量"
          value={muted ? 0 : level}
          onChange={(volume) => s.settings({ volume, muted: false })}
          description={Math.round(level * 100) + '%'}
        />
      ) : (
        <small>系统音量</small>
      )}
    </div>
  );
}
function Queue({ session: s }: SessionProps) {
  const items = useStore(s.state, (v) => v.queue),
    index = useStore(s.state, (v) => v.index);
  const { open, closePlayer } = useView();
  const drag = useRef<number>(-1);
  const [page, setPage] = useState(Math.floor(Math.max(0, index) / 60));
  const start = Math.min(page * 60, Math.floor(Math.max(0, items.length - 1) / 60) * 60);
  const current = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const row = current.current?.parentElement,
      container = row?.parentElement;
    if (row && container) container.scrollTop = Math.max(0, row.offsetTop - container.offsetTop - 24);
  }, [index]);
  return (
    <>
      <div className="mu-side-head">
        <b>播放队列 · {items.length}</b>
        <button
          className="mu-small-text"
          onClick={() => {
            closePlayer();
            open({ kind: 'list', items });
          }}
        >
          存为歌单
        </button>
        <button
          onClick={() => s.editQueue('clear')}
          disabled={items.length < 2}
          title="保留当前歌曲"
          aria-label="清空其他歌曲"
        >
          <Trash2 size={16} />
        </button>
      </div>
      <div className="mu-side-scroll">
        {start > 0 && (
          <button className="mu-small-text" onClick={() => setPage(page - 1)}>
            上一页
          </button>
        )}
        {items.slice(start, start + 60).map((t, k) => {
          const i = start + k,
            active = i === index;
          return (
            <div
              className="mu-queued"
              key={trackKey(t) + '-' + i}
              draggable
              onDragStart={(e) => {
                drag.current = i;
                e.dataTransfer.setData('text/plain', String(i));
              }}
              onDragEnd={() => {
                drag.current = -1;
              }}
              onDragOver={(e) => {
                if (drag.current >= 0) e.preventDefault();
              }}
              onDrop={(e) => {
                if (drag.current < 0) return;
                e.preventDefault();
                e.stopPropagation();
                s.editQueue('move', drag.current, i);
                drag.current = -1;
              }}
            >
              <button
                aria-current={active ? 'true' : undefined}
                ref={active ? current : undefined}
                onClick={() => void s.go(i)}
                className="mu-queue-song"
              >
                {active ? <AudioLines size={16} /> : <GripVertical size={15} />}
                <span>
                  <b>{t.title}</b>
                  <small>{t.artist || t.quality}</small>
                </span>
              </button>
              <button
                aria-label={'上移 ' + t.title}
                disabled={i === 0}
                onClick={() => s.editQueue('move', i, i - 1)}
              >
                <ChevronUp size={16} />
              </button>
              <button
                aria-label={'下移 ' + t.title}
                disabled={i === items.length - 1}
                onClick={() => s.editQueue('move', i, i + 1)}
              >
                <ChevronDown size={16} />
              </button>
              {!active ? (
                <button aria-label={'移除 ' + t.title} onClick={() => s.editQueue('remove', i)}>
                  <X size={16} />
                </button>
              ) : (
                <span />
              )}
            </div>
          );
        })}
        {start + 60 < items.length && (
          <button className="mu-small-text" onClick={() => setPage(page + 1)}>
            下一页
          </button>
        )}
      </div>
    </>
  );
}

function Tone({ session: s }: { session: MusicSession }) {
  const tone = useStore(s.state, (v) => v.tone);
  const [show, setShow] = useState(false);
  const presets: Record<string, number[]> = {
    平直: [0, 0, 0, 0, 0],
    丰富低音: [5, 2, 0, -1, 1],
    人声: [0, -2, 3, 3, -1],
    明亮: [-2, -1, 0, 2, 4],
  };
  if (!('AudioContext' in window)) return null;
  return (
    <div className="mu-tone">
      <button aria-expanded={show} onClick={() => setShow(!show)}>
        均衡器
        <span>
          {tone ? '已开启' : '关闭'} {show ? '⌃' : '⌄'}
        </span>
      </button>
      {show && (
        <>
          <div className="mu-preset">
            {Object.entries(presets).map(([name, bands]) => (
              <button
                key={name}
                aria-pressed={!!tone && bands.every((g, i) => tone.bands[i] === g)}
                onClick={() => void s.setTone({ bands, night: tone?.night || false })}
              >
                {name}
              </button>
            ))}
          </div>
          {tone && (
            <>
              {tone.bands.map((g, i) => (
                <label key={i}>
                  <span>{['60 Hz', '250 Hz', '1 kHz', '4 kHz', '12 kHz'][i]}</span>
                  <Slider
                    label={['60 Hz', '250 Hz', '1 kHz', '4 kHz', '12 kHz'][i]}
                    value={g + 9}
                    limit={18}
                    step={1}
                    description={g + ' dB'}
                    onChange={(v) => {
                      const bands = tone.bands.slice();
                      bands[i] = v - 9;
                      void s.setTone({ ...tone, bands });
                    }}
                  />
                  <small>
                    {g > 0 ? '+' : ''}
                    {g}
                  </small>
                </label>
              ))}
              <button aria-pressed={tone.night} onClick={() => void s.setTone({ ...tone, night: !tone.night })}>
                夜间动态压缩{tone.night && <Check size={15} />}
              </button>
              <button onClick={() => void s.setTone(null)}>关闭音效</button>
            </>
          )}
        </>
      )}
    </div>
  );
}
function Options({ session: s }: SessionProps) {
  const { rate, loopStart, loopEnd, stopAt, fade, current } = useStore(s.state);
  const { open, library, closePlayer } = useView();
  return (
    <>
      <div className="mu-side-head">
        <b>播放设置</b>
        <SlidersHorizontal size={17} />
      </div>
      <div className="mu-side-scroll mu-settings">
        <label>
          播放速度
          <select value={rate} onChange={(e) => s.settings({ rate: Number(e.target.value) })}>
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
        </label>
        {s.softwareVolume && (
          <label>
            交叉淡化
            <select value={fade} onChange={(e) => s.settings({ fade: Number(e.target.value) })}>
              {[0, 2, 4, 6].map((r) => (
                <option key={r} value={r}>
                  {r ? r + ' 秒' : '关闭'}
                </option>
              ))}
            </select>
          </label>
        )}
        {current &&
          (current.source === 'host' ||
            library.sources.some((src) => src.id === current.source && src.shared && src.enabled)) && (
            <button
              onClick={() => {
                closePlayer();
                open({ kind: 'handoff', track: current });
              }}
            >
              在其他设备继续
              <ChevronRight size={16} />
            </button>
          )}
        <Tone session={s} />
        <button onClick={() => s.setLoop()}>
          {loopStart == null
            ? '设置 A 点'
            : loopEnd == null
              ? '设置 B 点 · A ' + formatTime(loopStart)
              : '取消循环 ' + formatTime(loopStart) + '–' + formatTime(loopEnd)}
        </button>
        <label>
          定时停止
          <select value={stopAt ? 'on' : '0'} onChange={(e) => s.setTimer(Number(e.target.value))}>
            {stopAt > 0 && (
              <option disabled value="on">
                {new Date(stopAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 停止
              </option>
            )}
            <option value="0">关闭</option>
            {[10, 20, 30, 45, 60, 90].map((r) => (
              <option key={r} value={r}>
                {r} 分钟
              </option>
            ))}
          </select>
        </label>
        <AddLyrics session={s} />
        <AddLyrics session={s} translation />
        {'selectAudioOutput' in (navigator.mediaDevices || {}) && 'setSinkId' in HTMLMediaElement.prototype && (
          <button onClick={() => void s.chooseSink()}>
            <Headphones size={16} />
            音频输出
          </button>
        )}
        <button onClick={() => s.close()}>
          <X size={16} />
          停止并关闭播放器
        </button>
      </div>
    </>
  );
}

export function Player({ compact = false }: { compact?: boolean }) {
  const { session: s, library, open, closePlayer } = useView();
  const track = useStore(s.state, (v) => v.current);
  const panel = useStore(s.state, (v) => v.panel);
  const pending = useStore(s.state, (v) => v.pending);
  const error = useStore(s.state, (v) => v.error);
  const liked = useStore(s.personal.store, (v) => !!track && v.liked.some((t) => trackKey(t) === trackKey(track)));
  const [color, setColor] = useState<{ id: string; value: string }>();
  const key = track ? trackKey(track) : 'empty';
  const hue = color?.id === key ? color.value : tint(track);
  const choose = (p: typeof panel) => s.state.setState({ panel: panel === p ? 'art' : p });
  const info = () => {
    if (track) {
      closePlayer();
      open(detail(track));
    }
  };
  const display = track ? sourceName(track, library.sources) : '';
  const cover = (
    <Artwork track={track} workspace={s.workspace} large palette={(value) => setColor({ id: key, value })} />
  );
  return (
    <section
      className={'mu-player' + (compact ? ' is-full' : '') + (!track ? ' is-empty' : '')}
      style={{ '--mu-hue': hue } as CSSProperties}
      aria-label="正在播放"
    >
      <div className="mu-player-inner">
        <div className="mu-player-top">
          {compact && (
            <button className="mu-contract" aria-label="收起播放器" onClick={closePlayer}>
              <ChevronDown size={26} />
            </button>
          )}
          <span>
            <AudioLines size={18} />
            {pending ? '正在准备' : track ? '正在播放' : '音乐播放器'}
          </span>
          {track ? (
            <button
              className="mu-quality"
              onClick={info}
              title={display + ' · ' + track.quality}
              aria-label="查看播放来源与音质"
            >
              <span>{track.quality || display}</span>
              <ChevronDown size={14} />
            </button>
          ) : (
            <Headphones size={18} />
          )}
        </div>
        <div className="mu-face">
          {!track ? (
            cover
          ) : panel === 'art' ? (
            <button className="mu-cover" onClick={() => choose('lyrics')} title="显示歌词" aria-label="切换至歌词">
              {cover}
            </button>
          ) : (
            <div className="mu-side" key={panel}>
              {panel === 'queue' ? (
                <Queue session={s} />
              ) : panel === 'lyrics' ? (
                <Lyrics session={s} track={track} key={key} />
              ) : (
                <Options session={s} />
              )}
            </div>
          )}
        </div>
        {!track ? (
          <EmptyFace />
        ) : (
          <>
            <div className="mu-title-group">
              <div className="mu-now">
                <button className="mu-title" onClick={info} title={track.title + ' · ' + track.artist}>
                  <b>{track.title}</b>
                  <small>{[track.artist, track.album].filter(Boolean).join(' · ') || display}</small>
                </button>
                <button
                  className="mu-heart"
                  aria-pressed={liked}
                  aria-label={liked ? '取消收藏' : '收藏当前歌曲'}
                  onClick={() => {
                    s.personal.remember(track, 'liked', true);
                    toast(liked ? '已取消收藏' : track.file ? '本次打开期间已收藏' : '已加入收藏');
                  }}
                >
                  <Heart size={20} fill={liked ? 'currentColor' : 'none'} />
                </button>
              </div>
              <Timeline session={s} />
            </div>
            <Transport session={s} />
            <div className="mu-tools">
              <button
                aria-pressed={panel === 'lyrics'}
                aria-label="歌词"
                title="歌词"
                onClick={() => choose('lyrics')}
              >
                <MessageSquareQuote size={21} />
              </button>
              <Volume session={s} />
              <button
                aria-pressed={panel === 'options'}
                aria-label="播放设置"
                title="播放设置"
                onClick={() => choose('options')}
              >
                <SlidersHorizontal size={19} />
              </button>
              <button
                aria-pressed={panel === 'queue'}
                aria-label="播放队列"
                title="播放队列"
                onClick={() => choose('queue')}
              >
                <ListMusic size={23} />
              </button>
            </div>
          </>
        )}
        {(pending || error) && (
          <div className="mu-player-status" role="status">
            <span>{pending ? '准备播放 ' + pending.title : error}</span>
            <button onClick={() => (pending ? s.cancelSwitch() : s.state.setState({ error: '' }))}>
              {pending ? '取消' : '关闭'}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
