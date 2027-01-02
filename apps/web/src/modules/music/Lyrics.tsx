import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useQuery } from '@tanstack/react-query';
import { LoaderCircle, MessageSquareQuote, Upload } from 'lucide-react';
import { errorMessage } from '../../lib/http';
import { musicApi } from './api';
import { alignLyrics, lyricIndex, parseLyrics, trackKey, type Track, type Line } from './model';
import type { MusicSession } from './session';

const PAGE = 140;
const empty: Line[] = [];

function useSidecar(file?: File) {
  const [ready, setReady] = useState<{ file: File; lines: Line[]; error?: string }>();
  useEffect(() => {
    if (!file) return;
    let live = true;
    void file
      .text()
      .then((text) => {
        if (live) setReady({ file, lines: parseLyrics(text) });
      })
      .catch(() => {
        if (live) setReady({ file, lines: [], error: '无法读取本机歌词文件，请重新选择' });
      });
    return () => {
      live = false;
    };
  }, [file]);
  return ready?.file === file ? ready : undefined;
}

const Cue = memo(function Cue({
  line,
  selected,
  seek,
  n,
  show,
}: {
  line: Line;
  selected: boolean;
  seek: (time: number) => void;
  n: number;
  show: boolean;
}) {
  const body = (
    <>
      {line.text}
      {show && line.translation && <small>{line.translation}</small>}
    </>
  );
  if (line.time == null) return <p>{body}</p>;
  return (
    <button
      data-cue={n}
      className={selected ? 'is-current' : ''}
      aria-current={selected || undefined}
      onClick={() => seek(line.time!)}
    >
      {body}
    </button>
  );
});

function Karaoke({
  session: s,
  track,
  original,
  translated,
}: {
  session: MusicSession;
  track: Track;
  original: Line[];
  translated: Line[];
}) {
  const key = JSON.stringify([trackKey(track), track.version]);
  const [delta, adjust] = useState(() => s.lyricOffsets.get(key) || 0);
  const [show, setShow] = useState(true);
  const [manual, setManual] = useState<number | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const aligned = useMemo(() => alignLyrics(original, translated), [original, translated]);
  const dual = useMemo(() => aligned.some((line) => !!line.translation), [aligned]);
  const lines = !original.length
    ? translated
    : dual
      ? aligned
      : !translated.length || show
        ? original
        : translated;
  const index = useStore(s.clock, (c) => lyricIndex(lines, c.time - delta));
  const page = Math.min(
    Math.max(0, Math.floor((lines.length - 1) / PAGE)),
    manual ?? Math.max(0, Math.floor(index / PAGE)),
  );
  const start = page * PAGE;
  const seek = useCallback(
    (time: number) => {
      s.seek(Math.max(0, time + delta));
      setManual(null);
    },
    [s, delta],
  );
  function sync(v: number) {
    const bounded = Math.min(30, Math.max(-30, v));
    if (bounded) s.lyricOffsets.set(key, bounded);
    else s.lyricOffsets.delete(key);
    adjust(bounded);
  }
  function browse(next: number) {
    setManual(next);
    if (area.current) area.current.scrollTop = 0;
  }
  useEffect(() => {
    if (manual !== null || index < 0) return;
    const node = area.current?.querySelector<HTMLElement>('[data-cue="' + index + '"]');
    if (!node || !area.current) return;
    area.current.scrollTo({
      top: node.offsetTop - area.current.clientHeight * 0.36,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches || index === start ? 'instant' : 'smooth',
    });
  }, [manual, index, lines, start, show]);
  return (
    <>
      <div className="mu-side-head">
        <b>歌词</b>
        {!!original.length && !!translated.length && (
          <button
            className="mu-language"
            aria-label={dual ? '显示译文' : '切换原文与译文'}
            aria-pressed={dual ? show : !show}
            onClick={() => {
              setShow(!show);
              setManual(null);
            }}
          >
            {dual ? '译' : show ? '译文' : '原文'}
          </button>
        )}
        {lines[0]?.time != null && (
          <span className="mu-lyric-adjust">
            <button aria-label="歌词提前 0.5 秒" onClick={() => sync(delta - 0.5)}>
              −
            </button>
            <button onClick={() => sync(0)} title="重置同步">
              {delta > 0 ? '+' : ''}
              {delta.toFixed(1)} s
            </button>
            <button aria-label="歌词延后 0.5 秒" onClick={() => sync(delta + 0.5)}>
              +
            </button>
          </span>
        )}
      </div>
      <div
        ref={area}
        className="mu-side-scroll mu-lyrics"
        onWheel={() => setManual(page)}
        onTouchMove={() => setManual(page)}
        onKeyDown={(e) => {
          if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown'].includes(e.key)) setManual(page);
        }}
      >
        {start > 0 && (
          <button className="mu-cue-page" onClick={() => browse(page - 1)}>
            上一段
          </button>
        )}
        {lines.slice(start, start + PAGE).map((line, k) => (
          <Cue key={start + k} line={line} n={start + k} selected={start + k === index} seek={seek} show={show} />
        ))}
        {start + PAGE < lines.length && (
          <button className="mu-cue-page" onClick={() => browse(page + 1)}>
            下一段
          </button>
        )}
      </div>
      {manual !== null && index >= 0 && (
        <button className="mu-lyric-follow" onClick={() => setManual(null)}>
          跟随播放
        </button>
      )}
    </>
  );
}

export function Lyrics({ session: s, track }: { session: MusicSession; track: Track }) {
  const original = useSidecar(track.lyricFile);
  const translated = useSidecar(track.translationFile);
  const embedded = useMemo(() => (track.lyric ? parseLyrics(track.lyric) : empty), [track.lyric]);
  const needsServer = !track.lyricFile && !embedded.length && track.source !== 'device' && track.source !== 'file';
  const { data, error, isPending } = useQuery({
    queryKey: ['music-lyrics', s.scope, track.source, track.id, track.version],
    queryFn: async ({ signal }) => parseLyrics((await musicApi.lyrics(track, s.workspace, signal)) || ''),
    enabled: needsServer,
    staleTime: 120000,
    gcTime: 180000,
    retry: false,
  });
  const lines = original?.lines ?? (embedded.length ? embedded : data || empty);
  if ((needsServer && isPending) || (track.lyricFile && !original) || (track.translationFile && !translated)) {
    return (
      <div role="status" className="mu-on-dark">
        <LoaderCircle size={22} className="animate-spin" />
        正在读取歌词…
      </div>
    );
  }
  return lines.length || translated?.lines.length ? (
    <Karaoke session={s} track={track} original={lines} translated={translated?.lines || empty} />
  ) : (
    <div className="mu-on-dark">
      <MessageSquareQuote size={28} />
      <span>{original?.error || translated?.error || (error ? errorMessage(error) : '这首歌还没有歌词')}</span>
      <AddLyrics session={s} />
    </div>
  );
}
export function AddLyrics({ session: s, translation = false }: { session: MusicSession; translation?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const label = translation ? '载入本机译文' : '载入本机歌词';
  return (
    <>
      <button className="mu-small-text" onClick={() => input.current?.click()}>
        <Upload size={15} />
        {label}
      </button>
      <input
        hidden
        type="file"
        accept=".lrc,.txt"
        aria-label={label}
        ref={input}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) s.attachLyrics(f, translation);
          e.target.value = '';
        }}
      />
    </>
  );
}
