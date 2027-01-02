import { memo, useEffect, useLayoutEffect, useRef, useMemo, useState, type ReactNode } from 'react';
import {
  AudioLines,
  ChevronRight,
  CircleArrowDown,
  Ellipsis,
  ExternalLink,
  Heart,
  ListPlus,
  LoaderCircle,
  Music2,
  Play,
  Shuffle,
} from 'lucide-react';
import { useStore } from 'zustand';
import { Artwork } from './Artwork';
import { combine, formatTime, sourceName, trackKey, type Track, type Matches } from './model';
import { useDownloadable, useView } from './ui';

export function Heading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mu-heading">
      <h2>{children}</h2>
      {action}
    </div>
  );
}
export function Empty({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <section className="mu-empty">
      <Music2 size={26} />
      <b>{title}</b>
      {hint && <p>{hint}</p>}
      {children}
    </section>
  );
}
export function Busy({ text = '正在读取音乐…' }: { text?: string }) {
  return (
    <div className="mu-busy" role="status">
      <LoaderCircle className="animate-spin" size={17} />
      {text}
    </div>
  );
}
export function Fault({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="mu-notice" role="alert">
      <span>{message}</span>
      {retry && <button onClick={retry}>重试</button>}
    </div>
  );
}

const Row = memo(function Row({
  match,
  play,
  position,
  total,
}: {
  match: Matches;
  play: () => void;
  position: number;
  total: number;
}) {
  const { session, library, open } = useView();
  const t = match.track;
  const current = useStore(session.state, (s) =>
    s.current && match.copies.some((v) => trackKey(v) === trackKey(s.current!))
      ? s.playing
        ? 'playing'
        : 'paused'
      : '',
  );
  const liked = useStore(session.personal.store, (s) => s.liked.some((l) => trackKey(l) === match.key));
  const permitted = useDownloadable(t);
  const show = () => open({ kind: 'options', match });
  const source = match.copies.length > 1 ? match.copies.length + ' 个来源' : sourceName(t, library.sources);
  const label = t.playable ? '播放 ' + t.title : '查看 ' + t.title;
  const secondary = !t.playable ? '仅原站' : source;
  return (
    <div
      className={'mu-row' + (current ? ' is-current' : '')}
      data-music-row=""
      role="listitem"
      aria-posinset={position}
      aria-setsize={total}
    >
      <button
        className="mu-row-main"
        onClick={t.playable ? play : show}
        aria-label={label}
        title={[t.title, t.artist, t.album].filter(Boolean).join(' · ')}
      >
        <span className="mu-row-pic">
          <Artwork track={t} workspace={session.workspace} />
          {current && (
            <em>{current === 'playing' ? <AudioLines size={19} /> : <Play size={15} fill="currentColor" />}</em>
          )}
        </span>
        <span className="mu-row-meta">
          <b>
            {liked && <Heart size={12} fill="currentColor" />}
            {t.title}
          </b>
          <small>{[t.artist, secondary].filter(Boolean).join(' · ')}</small>
        </span>
      </button>
      <span className="mu-row-album">{t.album || t.quality}</span>
      <span className="mu-time">{t.duration > 0 ? formatTime(t.duration) : ''}</span>
      {!t.playable ? (
        <button className="mu-icon" onClick={show} aria-label="原站详情">
          <ExternalLink size={17} />
        </button>
      ) : permitted && t.source !== 'host' && t.source !== 'file' ? (
        <button
          className="mu-icon mu-accent"
          aria-label={'下载 ' + t.title}
          title="下载"
          onClick={() => open({ kind: 'save', items: [t] })}
        >
          <CircleArrowDown size={19} />
        </button>
      ) : (
        <button
          className="mu-icon"
          onClick={() => session.enqueue([t], true)}
          title="下一首播放"
          aria-label={'下一首播放 ' + t.title}
        >
          <ListPlus size={19} />
        </button>
      )}
      <button className="mu-icon" onClick={show} title="更多操作" aria-label={t.title + ' 的更多操作'}>
        <Ellipsis size={20} />
      </button>
    </div>
  );
});

/** Fixed-height list window. Keep DOM and cover requests bounded even when a
 * device directory or a combined search contains thousands of recordings. */
const WINDOW_THRESHOLD = 24;
function useWindow(length: number) {
  const table = useRef<HTMLDivElement>(null);
  const [windowed, setWindow] = useState({ start: 0, end: 14, height: 64 });
  useLayoutEffect(() => {
    const node = table.current;
    if (!node || length < WINDOW_THRESHOLD) return;
    const viewport = node.closest<HTMLElement>('.mu-scroll,.mu-drawer');
    const sample = node.querySelector<HTMLElement>('[data-music-row]');
    if (!viewport || !sample) return;
    let raf = 0;
    const measure = () => {
      const row = node.querySelector<HTMLElement>('[data-music-row]');
      const height = row?.getBoundingClientRect().height || 64;
      const offset = viewport.getBoundingClientRect().top - node.getBoundingClientRect().top;
      const start = Math.max(0, Math.min(length - 1, Math.floor(offset / height) - 6));
      const end = Math.min(length, Math.max(start + 1, Math.ceil((offset + viewport.clientHeight) / height) + 6));
      setWindow((old) =>
        old.start === start && old.end === end && old.height === height ? old : { start, end, height },
      );
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    observer.observe(node);
    viewport.addEventListener('scroll', schedule, { passive: true });
    measure();
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      viewport.removeEventListener('scroll', schedule);
    };
  }, [length]);
  if (length < WINDOW_THRESHOLD) return { table, start: 0, end: length, style: undefined };
  const start = windowed.start >= length ? 0 : windowed.start;
  const end = Math.min(length, Math.max(start + 1, windowed.end));
  return {
    table,
    start,
    end,
    style: { paddingTop: start * windowed.height, paddingBottom: (length - end) * windowed.height },
  };
}
export const Songs = memo(function Songs({
  items,
  matches,
  collapse = false,
  startList = true,
  empty,
}: {
  items: Track[];
  matches?: Matches[];
  collapse?: boolean;
  startList?: boolean;
  empty?: ReactNode;
}) {
  const { session } = useView();
  const rows = useMemo(
    () => matches ?? (collapse ? combine(items) : items.map((t) => ({ key: trackKey(t), track: t, copies: [t] }))),
    [items, matches, collapse],
  );
  const { table, start, end, style } = useWindow(rows.length);
  useEffect(() => {
    if (session.binding) session.personal.match(rows.slice(start, end).flatMap(row => row.copies));
  }, [session, rows, start, end]);
  if (!rows.length) return <>{empty ?? <Empty title="这里还没有音乐" />}</>;
  return (
    <div
      ref={table}
      className="mu-table"
      style={style}
      role="list"
      aria-label={'歌曲列表，共 ' + rows.length + ' 首'}
    >
      {rows.slice(start, end).map((m, i) => (
        <Row
          match={m}
          position={start + i + 1}
          total={rows.length}
          key={m.key}
          play={() => {
            if (startList && !session.state.getState().current)
              session.playFrom(
                rows.map((r) => r.track),
                start + i,
              );
            else session.play(m.track);
          }}
        />
      ))}
    </div>
  );
});
export function ShuffleButton({ items }: { items: Track[] }) {
  const { session } = useView();
  return (
    <button
      className="mu-icon mu-accent"
      title="随机播放当前列表"
      aria-label="随机播放当前列表"
      onClick={() => session.playAll(items, true)}
      disabled={!items.some((t) => t.playable)}
    >
      <Shuffle size={18} />
    </button>
  );
}
export function CollectionGrid({
  items,
  artists = false,
  subset,
  strip = false,
}: {
  items: Track[];
  artists?: boolean;
  subset?: Track[];
  strip?: boolean;
}) {
  const { session, open } = useView();
  return (
    <div className={strip ? 'mu-strip' : 'mu-grid'}>
      {items.map((t) => {
        const primary = artists ? t.artist : t.album;
        const name = primary || (artists ? '未知艺人' : '未知专辑');
        const secondary = artists ? '' : t.albumArtist || t.artist;
        const group = artists ? { artist: t.artist } : { album: t.album, albumArtist: t.albumArtist };
        return (
          <button
            className={'mu-tile' + (artists ? ' is-artist' : '')}
            key={JSON.stringify(group)}
            onClick={() =>
              open({
                kind: 'collection',
                name,
                subtitle: secondary,
                group: subset ? undefined : group,
                items: subset?.filter((v) =>
                  artists ? t.artist === v.artist : t.album === v.album && v.albumArtist === t.albumArtist,
                ),
              })
            }
          >
            <Artwork track={t} workspace={session.workspace} />
            <b>{name}</b>
            <small>{[secondary, t.count ? t.count + ' 首' : ''].filter(Boolean).join(' · ')}</small>
          </button>
        );
      })}
    </div>
  );
}
export function groupSongs(tracks: Track[], artist: boolean) {
  const groups = new Map<string, Track>();
  for (const t of tracks) {
    const k = artist ? t.artist : JSON.stringify([t.album, t.albumArtist]);
    const current = groups.get(k);
    if (!current) groups.set(k, { ...t, count: 1 });
    else current.count = (current.count || 0) + 1;
  }
  return [...groups.values()];
}
export function ListLink({
  label,
  sub,
  onClick,
  icon,
}: {
  label: string;
  sub?: string;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <button className="mu-link-row" onClick={onClick}>
      {icon}
      <span>
        <b>{label}</b>
        {sub && <small>{sub}</small>}
      </span>
      <ChevronRight size={16} />
    </button>
  );
}
export function Filter<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (k: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="mu-chips">
      {options.map(([k, n]) => (
        <button
          key={k}
          aria-pressed={value === k}
          onClick={(e) => {
            onChange(k);
            e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }}
        >
          {n}
        </button>
      ))}
    </div>
  );
}
