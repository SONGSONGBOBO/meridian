import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Hls from 'hls.js';
import { WatchPlayerLayout } from '../videos/WatchPlayerLayout';
import { usePlayerPlayback } from '../videos/usePlayerPlayback';
import { usePlayerPreferences } from '../videos/usePlayerPreferences';
import { usePlayerQueue } from '../videos/usePlayerQueue';
import { usePlayerSubtitles } from '../videos/usePlayerSubtitles';
import { observeFrames } from '../videos/frameQuality';
import '../videos/WatchPage.css';
import {
  adjacentRange,
  describeTime,
  type Catalog,
  type Observation,
  type Result,
  type Ticket,
} from './playerModel';

const noPaths: string[] = [];

interface Props {
  transport: PlayerTransport;
  resume?: number;
  onPosition?: (index: number, seconds: number, duration: number, finished: boolean) => void;
  book: Catalog;
  at: number;
  line: number;
  change: (index: number) => void;
  exit: () => void;
  update: (index: number, value: Result) => void;
}

export interface PlayerTransport {
  play: (id: string, index: number, line: number, height: number) => Promise<Ticket>;
  release: (ticket: string) => void;
  message: (error: unknown) => string;
  feedback?: (
    ticket: string,
    firstFrameMs: number,
    width: number,
    height: number,
    success: boolean,
  ) => void;
}

export function Player(props: Props) {
  const { book, at, line, change, exit, update, transport, onPosition } = props;
  const { play, release, message, feedback } = transport;
  const row = book.episodes[at];
  const { lo, hi } = adjacentRange(book.episodes, at);
  const localItems = useMemo(
    () =>
      book.episodes.slice(lo, hi + 1).map((e) => ({
        path: 'item-' + e.number + '.mp4',
        title: e.title,
      })),
    [book, lo, hi],
  );
  const queue = usePlayerQueue({ mode: 'local', localItems, localIndex: at - lo });
  const entry = localItems[at - lo];
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const preferences = usePlayerPreferences();
  const subtitles = usePlayerSubtitles(noPaths, entry.path, false);
  const [wanted, setWanted] = useState({ line, height: 0, resume: props.resume ?? 0, attempt: 0 });
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState('');
  const started = useRef(performance.now());
  const retries = useRef(0);
  const lastPosition = useRef(0);
  const seen = useRef<Observation | null>(null);
  const live = useRef(true);
  const sessionKey = ticket?.ticket ?? 'pending-' + wanted.attempt;
  const reopen = useCallback((height?: number, selected?: number) => {
    const position = videoRef.current?.currentTime || lastPosition.current;
    setTicket(null);
    setError('');
    setWanted((old) => ({
      height: height ?? old.height,
      line: selected ?? old.line,
      resume: Number.isFinite(position) ? position : 0,
      attempt: old.attempt + 1,
    }));
  }, []);

  useEffect(() => {
    let stale = false;
    let current: Ticket | null = null;
    live.current = true;
    started.current = performance.now();
    seen.current = null;
    const retire = () => {
      if (current) release(current.ticket);
      current = null;
    };
    window.addEventListener('pagehide', retire);
    // A synchronously unmounted effect (including StrictMode's preflight)
    // must not create a second host session.
    void Promise.resolve()
      .then(() => (stale ? null : play(book.id, at, wanted.line, wanted.height)))
      .then((data) => {
        if (!data) return;
        if (stale) {
          release(data.ticket);
          return;
        }
        current = data;
        const { ticket: _id, url: _url, ...media } = data;
        update(at, { media, observation: undefined, error: undefined });
        setTicket(data);
      })
      .catch((e) => {
        if (stale) return;
        setError(message(e));
        update(at, { error: message(e) });
      });
    return () => {
      stale = true;
      live.current = false;
      window.removeEventListener('pagehide', retire);
      retire();
    };
  }, [book.id, at, wanted, update, play, release, message]);

  const prev = () => {
    if (at > lo) change(at - 1);
  };
  const next = () => {
    if (at < hi) change(at + 1);
  };
  const playback = usePlayerPlayback({
    videoRef,
    stageRef,
    sessionKey,
    historyReady: true,
    fromStart: !wanted.resume,
    resumeSeconds: wanted.resume,
    rate: preferences.rate,
    setRate: preferences.setRate,
    onEnded: () => {
      if (live.current && preferences.autoNext && !ticket?.preview) next();
    },
    onPrev: prev,
    onNext: next,
    onBack: exit,
  });

  const attachMedia = useMemo(() => {
    if (!ticket || ticket.format !== 'hls') return undefined;
    return (video: HTMLVideoElement) => {
      if (
        video.canPlayType('application/vnd.apple.mpegurl') ||
        video.canPlayType('application/x-mpegURL')
      ) {
        video.src = ticket.url;
        return () => {
          video.pause();
          video.removeAttribute('src');
          video.load();
        };
      }
      const root = new URL('.', new URL(ticket.url, location.href)).href;
      let closed = false;
      let hls: Hls | undefined;
      void import('hls.js')
        .then(({ default: Hls }) => {
          if (closed) return;
          if (!Hls.isSupported()) {
            setError('当前浏览器不能播放 HLS，请使用支持 MSE 的浏览器。');
            return;
          }
          hls = new Hls({
            enableWorker: false,
            backBufferLength: 30,
            maxBufferLength: 16,
            maxMaxBufferLength: 45,
            xhrSetup(req, resource) {
              const url = new URL(resource, location.href);
              if (!url.href.startsWith(root) || url.search || url.hash)
                throw new Error('媒体地址超出会话。');
              req.withCredentials = false;
            },
          });
          hls.on(Hls.Events.ERROR, (_, data) => {
            if (!closed && data.fatal)
              setError(
                data.type === Hls.ErrorTypes.MEDIA_ERROR
                  ? '解码失败，请尝试其他清晰度或线路。'
                  : '无法继续读取媒体分段，请重新检测。',
              );
          });
          hls.attachMedia(video);
          hls.loadSource(ticket.url);
        })
        .catch(() => {
          if (!closed) setError('无法加载本机 HLS 播放模块。');
        });
      return () => {
        closed = true;
        hls?.destroy();
      };
    };
  }, [ticket]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !ticket) return;
    const state: Observation = {
      width: 0,
      height: 0,
      duration: 0,
      firstFrameMs: 0,
      decodedAudio: false,
      seeked: false,
      finished: false,
    };
    let afterSeek = false;
    let seeking = false;
    let lastSent = '';
    let lastStored = -10;
    const save = (force = false) => {
      if (
        !onPosition ||
        !seen.current ||
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        video.seeking ||
        ticket.preview
      )
        return;
      if (force || Math.abs(video.currentTime - lastStored) > 5) {
        lastStored = video.currentTime;
        onPosition(at, video.currentTime, video.duration, video.ended);
      }
    };
    const first = observeFrames(video, () => collect());
    const collect = () => {
      const frame = first.sample();
      if (video.currentTime > 0 && !video.ended && !video.seeking)
        lastPosition.current = video.currentTime;
      if (!frame.width || !frame.height || !frame.presented) return;
      save();
      if (!state.firstFrameMs) {
        state.firstFrameMs = Math.max(1, Math.round(performance.now() - started.current));
        feedback?.(ticket.ticket, state.firstFrameMs, frame.width, frame.height, true);
      }
      state.width = frame.width;
      state.height = frame.height;
      if (Number.isFinite(video.duration)) state.duration = video.duration;
      const audioBytes = (video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number })
        .webkitAudioDecodedByteCount;
      if (audioBytes && audioBytes > 0) state.decodedAudio = true;
      if (afterSeek && !video.seeking && (frame.presented ?? 0) > framesBeforeSeek) state.seeked = true;
      state.finished ||= video.ended;
      const fingerprint = JSON.stringify(state);
      if (lastSent === fingerprint) return;
      lastSent = fingerprint;
      seen.current = { ...state };
      save(state.finished);
      update(at, { observation: seen.current });
    };
    let framesBeforeSeek = 0;
    const startSeek = () => {
      seeking = true;
      framesBeforeSeek = first.sample().presented ?? 0;
    };
    const seek = () => {
      if (seeking) afterSeek = true;
      seeking = false;
      save(true);
    };
    let lastTime = video.currentTime;
    let changed = performance.now();
    const tick = window.setInterval(() => {
      collect();
      if (video.paused || video.ended || video.currentTime !== lastTime || !seen.current) {
        changed = performance.now();
        lastTime = video.currentTime;
      } else if (performance.now() - changed > 18000 && (video.seeking || video.readyState < 3)) {
        setError('线路长时间没有返回新的画面，请尝试其他线路。');
      }
    }, 160);
    const off = new AbortController();
    video.addEventListener('seeking', startSeek, { signal: off.signal });
    video.addEventListener('seeked', seek, { signal: off.signal });
    video.addEventListener('ended', collect, { signal: off.signal });
    video.addEventListener('pause', () => save(true), { signal: off.signal });
    window.addEventListener('pagehide', () => save(true), { signal: off.signal });
    const timeout = window.setTimeout(() => {
      if (!seen.current && (!video.paused || !video.readyState))
        setError('连接超时或仍未显示画面，请重试或切换线路。');
    }, 20000);
    return () => {
      if (!video.ended && video.currentTime > 0) save(true);
      window.clearInterval(tick);
      window.clearTimeout(timeout);
      off.abort();
      first.stop();
    };
  }, [ticket, at, update, onPosition, feedback]);

  const failure = error || playback.error;
  useEffect(() => {
    if (!ticket || !failure) return;
    if (!seen.current) feedback?.(ticket.ticket, 0, 0, 0, false);
    const lower =
      ticket.format === 'hls' && ticket.height
        ? ticket.heights?.find((n) => n < ticket.height!)
        : undefined;
    if (lower && retries.current === 0) {
      retries.current++;
      reopen(lower, ticket.line);
    } else if (retries.current === 0 || (retries.current === 1 && wanted.height > 0 && row.lines > 1)) {
      retries.current++;
      // Retry once with a fresh capability. Use the next line, if present,
      // and restore the last observed position for this episode only.
      reopen(0, (ticket.line + 1) % row.lines);
    } else update(at, { error: failure });
  }, [failure, ticket, row.lines, reopen, at, update, wanted.height, feedback]);

  const label = ticket?.title || row.title;
  const meta = ticket
    ? [
        ticket.engine,
        ticket.preview ? '仅可读 ' + describeTime(ticket.duration) : '',
        ticket.attempts > 1 ? '已换到线路 ' + (ticket.line + 1) : '',
        at === hi && hi < book.episodes.length - 1 ? '下一集暂无来源' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '验证播放地址与时间索引';
  const switchSource = (height: number, line: number) => {
    retries.current = 0;
    reopen(height, line);
  };
  const tools = (
    <>
      {!!ticket?.heights && ticket.heights.length > 1 && (
        <select
          aria-label="清晰度"
          className="vod-watch-select"
          value={ticket.height}
          onChange={(e) => switchSource(Number(e.target.value), ticket.line)}
        >
          {ticket.heights.map((h) => (
            <option key={h} value={h}>
              {h}p
            </option>
          ))}
        </select>
      )}
      {ticket && row.lines > 1 && (
        <select
          aria-label="播放线路"
          className="vod-watch-select"
          value={ticket.line}
          onChange={(e) => switchSource(0, Number(e.target.value))}
        >
          {Array.from({ length: row.lines }, (_, i) => (
            <option key={i} value={i}>
              {row.labels[i] || '线路 ' + (i + 1)}
            </option>
          ))}
        </select>
      )}
    </>
  );
  return (
    <WatchPlayerLayout
      mode="local"
      title={book.title + ' · ' + label}
      contextLabel={meta}
      currentPath={entry.path}
      sourceUrl={ticket?.url ?? null}
      stageRef={stageRef}
      videoRef={videoRef}
      sessionKey={sessionKey}
      attachMedia={attachMedia}
      headerTools={tools}
      loading={!ticket && !failure}
      error={failure || null}
      loadingLabel={wanted.attempt ? '正在重新连接…' : '正在检查播放线路…'}
      downloadUrl={null}
      onRetry={() => switchSource(0, wanted.line)}
      onBack={exit}
      queue={queue}
      onSelectQueue={(_, i) => change(lo + i)}
      onPrev={prev}
      onNext={next}
      playback={playback}
      preferences={preferences}
      subtitles={subtitles}
      favorite={false}
      favoriteReady={false}
      onToggleFavorite={() => {}}
    />
  );
}
