import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { Square, LoaderCircle } from 'lucide-react';
import { musicApi } from './api';
import { errorMessage } from '../../lib/http';
import { useView } from './ui';
import { aggregateSources, combine, normalize, searchable, type Track } from './model';
import { Busy, CollectionGrid, Empty, Fault, Filter, groupSongs, Heading, Songs } from './SongList';

interface Progress {
  name: string;
  id: string;
  page: number;
  more: boolean;
  error?: string;
  done: boolean;
}
const tabs = [
  ['songs', '歌曲'],
  ['albums', '专辑'],
  ['artists', '艺人'],
] as const;

export default function Search({ query }: { query: string }) {
  const { library, session, source } = useView();
  const local = useStore(session.personal.store, (v) => v.local);
  const [kind, setKind] = useState<(typeof tabs)[number][0]>('songs');
  const [rows, setRows] = useState<Track[]>([]);
  const [states, setStates] = useState<Progress[]>([]);
  const [active, setActive] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [batch, setBatch] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const sources =
    source === 'all'
      ? aggregateSources(library.sources)
      : library.sources.filter((s) => s.enabled && s.id === source && !s.needsKey);
  const key = JSON.stringify([query, source, ...sources.map((s) => [s.id, s.revision])]);
  const results = useMemo(() => combine(rows), [rows]);
  useEffect(() => {
    session.rememberVersions(results);
  }, [session, results]);
  const addHistory = () => {
    if (source !== 'all' || !query.trim()) return;
    // Search history stays on this client, never included in remote requests.
    session.personal.store.setState((s) => ({
      searches: [query, ...s.searches.filter((v) => normalize(v) !== normalize(query))].slice(0, 12),
    }));
  };
  const build = (offset: number): Progress[] =>
    sources.slice(offset, offset + 10).map((s) => ({ name: s.name, id: s.id, page: 0, done: false, more: false }));
  function run(targets: Progress[], initial = false) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const valid = () => !abort.signal.aborted && controller.current === abort;
    setStopped(false);
    if (initial) {
      setBatch(0);
      setRows([]);
      setStates(targets);
    } else setStates((old) => [...old.filter((o) => !targets.some((v) => v.id === o.id)), ...targets]);
    setActive(targets.length > 0);
    // Local work begins immediately. All providers in this generation share
    // one debounce window, regardless of which worker finishes first.
    const settle = initial
      ? new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 235);
          abort.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        })
      : Promise.resolve();
    let cursor = 0;
    async function runner() {
      while (valid() && cursor < targets.length) {
        const unit = targets[cursor++];
        if (unit.id !== 'host' && unit.id !== 'device') {
          await settle;
          if (!valid()) return;
        }
        const result = { ...unit, done: true, error: undefined as string | undefined };
        try {
          const data =
            unit.id === 'device'
              ? { items: local.filter((t) => searchable(t, query)), more: false }
              : unit.id === 'host'
                ? await musicApi.tracks({ q: query, limit: 40, offset: unit.page * 40 }, abort.signal)
                : await musicApi.online(unit.id, query, unit.page, abort.signal);
          if (!valid()) return;
          result.more = data.more;
          if (data.items.length) setRows((previous) => [...previous, ...data.items]);
        } catch (e) {
          if (!valid()) return;
          result.error = errorMessage(e);
        }
        if (valid()) setStates((old) => old.map((o) => (o.id === unit.id ? result : o)));
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, targets.length) }, runner)).then(() => {
      if (valid()) setActive(false);
    });
  }
  useEffect(() => {
    const jobs = build(0);
    if (source === 'all' || source === 'host')
      jobs.unshift({ id: 'host', name: '主机曲库', page: 0, done: false, more: false });
    if (source === 'device' || (source === 'all' && local.length))
      jobs.unshift({ id: 'device', name: '此设备', page: 0, done: false, more: false });
    run(jobs, true);
    const history = window.setTimeout(addHistory, 1600);
    return () => {
      clearTimeout(history);
      controller.current?.abort();
    };
  }, [key]);
  const remaining = Math.max(0, sources.length - batch - 10);
  const good = states.filter((s) => s.done && !s.error);
  const more = good.filter((s) => s.more);
  const loaded = results.map((m) => m.track);
  return (
    <div>
      <Filter options={tabs} label="结果类型" value={kind} onChange={setKind} />
      <Heading
        action={
          <div className="mu-search-status" role="status">
            {stopped ? '已停止' : (active ? '搜索中 ' : '已查 ') + good.length + '/' + states.length + ' 个来源'}
            {active && (
              <button
                className="mu-icon"
                title="停止搜索"
                aria-label="停止搜索"
                onClick={() => {
                  controller.current?.abort();
                  setStopped(true);
                  setActive(false);
                }}
              >
                <Square size={14} fill="currentColor" />
              </button>
            )}
          </div>
        }
      >
        匹配 {results.length} 首
      </Heading>
      {!rows.length ? (
        active ? (
          <Busy text="正在查找不同版本…" />
        ) : (
          <Empty title="没有匹配的曲目" hint="试试歌名、艺人、专辑或其他来源" />
        )
      ) : kind === 'songs' ? (
        <Songs items={rows} matches={results} startList={false} />
      ) : (
        <CollectionGrid
          items={groupSongs(loaded, kind === 'artists')}
          subset={loaded}
          artists={kind === 'artists'}
        />
      )}
      {states
        .filter((s) => s.error)
        .map((s) => (
          <Fault
            key={s.id}
            message={s.name + ' · ' + s.error}
            retry={!active ? () => run([{ ...s, done: false, error: undefined }]) : undefined}
          />
        ))}
      {active && rows.length > 0 && (
        <div className="mu-busy">
          <LoaderCircle size={15} className="animate-spin" />
          正在补充来源…
        </div>
      )}
      {stopped && (
        <button className="mu-more" onClick={() => run(states.filter((s) => !s.done))}>
          继续搜索
        </button>
      )}
      {!active && more.length > 0 && (
        <button
          className="mu-more"
          onClick={() => run(more.map((s) => ({ ...s, page: s.page + 1, done: false })))}
        >
          加载更多匹配歌曲
        </button>
      )}
      {!active && remaining > 0 && (
        <button
          className="mu-more"
          onClick={() => {
            setBatch(batch + 10);
            run(build(batch + 10));
          }}
        >
          继续搜索其他来源（还有 {remaining} 个）
        </button>
      )}
    </div>
  );
}
