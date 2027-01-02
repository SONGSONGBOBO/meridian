import { useCallback, useState, useEffect, useRef, useMemo } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Play,
  Heart,
  Clock3,
  Bell,
  BellRing,
  Trash2,
  RotateCw,
  ListChecks,
  ArrowRight,
  Pause,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Switch } from '../../components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogDescription,
  DialogFooter,
} from '../../components/ui/dialog';
import { Cover } from './Cover';
import { type VodApi, problem } from './api';
import {
  episodeNote,
  forgetLocal,
  genreOf,
  genres,
  sourceKey,
  type Saved,
  type Shelf,
  type Cluster,
  type Directory,
  type State,
} from './model';
import { describeTime } from './playerModel';

export type Section = 'home' | 'following' | 'favorites' | 'history';
const sections = [
  { id: 'home', text: '影视首页', icon: Play },
  { id: 'following', text: '追剧', icon: Bell },
  { id: 'favorites', text: '收藏', icon: Heart },
  { id: 'history', text: '继续观看', icon: Clock3 },
] as const;
function checked(key: string | null) {
  try {
    return Boolean(key && localStorage.getItem(key + ':auto') === 'yes');
  } catch {
    return false;
  }
}
export function usePersonal(
  api: VodApi,
  directory: Directory,
  progressKey: string | null,
  inDetail: boolean,
  refresh: () => Promise<void>,
  personalVersion = 0,
  binding?: string,
) {
  const key = binding ? 'meridian.vod.check.' + binding : progressKey;
  const [shelf, set] = useState<Shelf>({ enabled: false, items: [] });
  const [section, go] = useState<Section>('home');
  const [note, status] = useState('');
  const [loading, wait] = useState('');
  const [auto, automatic] = useState(() => checked(key));
  const [error, warn] = useState('');
  const revision = sourceKey(directory.sources);
  const known = useRef('');
  const checking = useRef<AbortController | null>(null);
  const gen = useRef(0);
  const pull = useCallback(async () => {
    const id = ++gen.current;
    try {
      const response = await api.shelf();
      if (id === gen.current) {
        set(response);
        warn('');
      }
      return response;
    } catch (e) {
      if (id === gen.current) {
        set({ enabled: false, items: [] });
        warn(problem(e));
      }
      return null;
    }
  }, [api]);
  const scan = useCallback(
    async (items: Saved[], fetchSubscriptions: boolean) => {
      if (checking.current) return;
      const work = items.filter((b) => b.following);
      if (!work.length) return;
      const task = new AbortController();
      checking.current = task;
      status('');
      let updated = 0;
      const failed: string[] = [];
      let refreshed = false;
      try {
        if (fetchSubscriptions && directory.admin) {
          const needed = new Set(work.flatMap((b) => b.sourceIds));
          for (const s of directory.sources) {
            if (task.signal.aborted) break;
            if (!s.enabled || s.kind !== 'subscription' || !needed.has(s.id)) continue;
            wait('更新片单 · ' + s.name);
            try {
              await api.refresh(s);
              refreshed = true;
            } catch (e) {
              failed.push(s.name + ' · ' + problem(e));
            }
          }
        }
        for (const [i, b] of work.entries()) {
          if (task.signal.aborted) break;
          wait('检查 ' + (i + 1) + ' / ' + work.length + ' · ' + b.title);
          try {
            const { item } = await api.updates(b.uid, task.signal);
            if (item.newEpisodes.some((n) => !b.newEpisodes.includes(n))) updated++;
          } catch (e) {
            if (task.signal.aborted) break;
            failed.push(b.title + ' · ' + problem(e));
          }
          if (i + 1 < work.length) await new Promise<void>((resolve) => window.setTimeout(resolve, 220));
        }
        if (refreshed) await refresh();
        await pull();
        const summary = task.signal.aborted
          ? '已停止检查'
          : updated
            ? updated + ' 部作品有新集'
            : failed.length
              ? '部分来源未能检查'
              : '已检查，暂无新集';
        status(summary + (failed.length ? '。' + failed.slice(0, 3).join(' / ') : ''));
        if (updated) toast.success(summary);
      } finally {
        checking.current = null;
        wait('');
      }
    },
    [api, directory, pull, refresh],
  );
  const last = useRef('');
  useEffect(() => {
    if (inDetail || checking.current) return;
    let alive = true;
    void pull().then((data) => {
      if (!alive || !data?.enabled || checking.current) return;
      const changed = !!known.current && known.current !== revision;
      known.current = revision;
      const follows = data.items.filter((x) => x.following);
      if (!follows.length) return;
      let due = false;
      if (auto && key && last.current !== key) {
        last.current = key;
        try {
          const value = Number(localStorage.getItem(key + ':checked'));
          due = !value || Date.now() - value >= 1800000;
          if (due) localStorage.setItem(key + ':checked', String(Date.now()));
        } catch {}
      }
      if (due) void scan(follows, true);
      else if (changed)
        void scan(
          follows.filter((b) =>
            b.sourceIds.every((id) =>
              directory.sources.some(
                (s) => s.id === id && (s.kind === 'inline' || s.kind === 'subscription'),
              ),
            ),
          ),
          false,
        );
    });
    return () => {
      alive = false;
    };
  }, [revision, inDetail, api, pull, auto, key, personalVersion]);
  useEffect(
    () => () => {
      checking.current?.abort();
      gen.current++;
    },
    [],
  );
  const available = new Set(directory.sources.filter((s) => s.enabled).map((s) => s.id));
  const items = shelf.items.filter((b) => b.sourceIds.every((s) => available.has(s)));
  return {
    synced: !!binding,
    section,
    go,
    items,
    enabled: shelf.enabled,
    error,
    auto,
    note,
    loading,
    setAuto: (yes: boolean) => {
      automatic(yes);
      if (key)
        try {
          localStorage.setItem(key + ':auto', yes ? 'yes' : 'no');
        } catch {}
    },
    scan: () => void scan(items, true),
    stop: () => checking.current?.abort(),
    remove: async (s: Saved) => {
      try {
        await api.forget(s.uid);
        forgetLocal(progressKey, s.uid);
        await pull();
        toast.success('已移除个人记录');
      } catch (e) {
        toast.error(problem(e));
      }
    },
  };
}
type Personal = ReturnType<typeof usePersonal>;
export function Tabs({ shelf, returnHome }: { shelf: Personal; returnHome: () => void }) {
  const fresh = shelf.items.filter((s) => s.newEpisodes.length && s.following).length;
  return (
    <nav className="film-nav" aria-label="在线影视导航">
      {sections.map(
        ({ id, text, icon: Icon }) =>
          (id === 'home' || shelf.enabled) && (
            <button
              key={id}
              type="button"
              aria-pressed={shelf.section === id}
              onClick={() => {
                shelf.go(id);
                if (id === 'home') returnHome();
              }}
            >
              <Icon size={15} />
              {text}
              {id === 'following' && fresh > 0 && <b aria-label={fresh + ' 部有更新'}>{fresh}</b>}
            </button>
          ),
      )}
    </nav>
  );
}

export function Highlights({
  groups,
  api,
  select,
  disabled,
}: {
  groups: Cluster[];
  api: VodApi;
  select: (g: Cluster) => void;
  disabled: boolean;
}) {
  const [index, at] = useState(0);
  const choices = groups.filter((g) => g.versions.some((v) => v.hasPoster)).slice(0, 8);
  if (!choices.length) return null;
  const position = index % choices.length;
  const group = choices[position];
  const hit = group.versions.find((v) => v.hasPoster) ?? group.versions[0];
  return (
    <section className="film-feature" aria-label="片库精选">
      <Cover hit={hit} api={api} />
      <div className="film-feature-copy">
        <p>
          {hit.source.name}
          <span /> {[hit.year, hit.category].filter(Boolean).join(' · ')}
        </p>
        <h2>{hit.title}</h2>
        {hit.summary && <p className="film-feature-about">{hit.summary}</p>}
        <button disabled={disabled} onClick={() => select(group)} type="button">
          <Play size={15} fill="currentColor" />
          查看影片
        </button>
      </div>
      {choices.length > 1 && (
        <div className="film-feature-nav">
          <span>
            {String(position + 1).padStart(2, '0')} / {String(choices.length).padStart(2, '0')}
          </span>
          <button
            type="button"
            aria-label="上一部精选"
            onClick={() => at((position + choices.length - 1) % choices.length)}
          >
            <ChevronLeft size={19} />
          </button>
          <button
            type="button"
            aria-label="下一部精选"
            onClick={() => at((position + 1) % choices.length)}
          >
            <ChevronRight size={19} />
          </button>
        </div>
      )}
    </section>
  );
}
export function GenreStrip({
  rows,
  value,
  onChange,
}: {
  rows: State[];
  value: string;
  onChange: (s: string) => void;
}) {
  const counts = useMemo(() => {
    const out = new Map<string, Set<string>>();
    for (const hit of rows.flatMap((s) => s.hits)) {
      const key = genreOf(hit.category);
      const group = out.get(key) ?? new Set<string>();
      group.add(hit.title);
      out.set(key, group);
    }
    return out;
  }, [rows]);
  if (!counts.size) return null;
  return (
    <div role="group" aria-label="影视分类" className="film-genres">
      {['', ...genres, ...(counts.has('其他') ? ['其他'] : [])].map((s) => (
        <button
          key={s}
          type="button"
          disabled={!!s && !counts.has(s)}
          aria-pressed={s === value}
          onClick={() => onChange(s)}
        >
          {s || '全部'}
          {s && counts.has(s) && <small>{counts.get(s)?.size}</small>}
        </button>
      ))}
    </div>
  );
}
export function Resume({
  shelf,
  reopen,
  disabled,
}: {
  shelf: Personal;
  reopen: (s: Saved) => void;
  disabled: boolean;
}) {
  const rows = shelf.items
    .filter((s) => s.position && !s.position.finished)
    .sort((a, b) => b.position!.updated - a.position!.updated);
  if (!rows.length) return null;
  return (
    <section className="film-resume">
      <div className="cinema-line">
        <h2>继续观看</h2>
        <span />
        <button className="cinema-text" type="button" onClick={() => shelf.go('history')}>
          观看记录 <ArrowRight size={13} />
        </button>
      </div>
      <div className="film-resume-list">
        {rows.slice(0, 4).map((b) => (
          <button key={b.uid} type="button" onClick={() => reopen(b)} disabled={disabled}>
            <Play size={15} fill="currentColor" />
            <span>
              <strong>{b.title}</strong>
              <small>
                第 {b.position!.index + 1} 集 · {describeTime(b.position!.seconds)}
              </small>
            </span>
            <progress max={b.position!.duration} value={b.position!.seconds} />
          </button>
        ))}
      </div>
    </section>
  );
}
export function PersonalPage({
  shelf,
  directory,
  reopen,
  disabled,
}: {
  shelf: Personal;
  directory: Directory;
  reopen: (s: Saved) => void;
  disabled: boolean;
}) {
  const [remove, removing] = useState<Saved>();
  const following = shelf.section === 'following';
  const rows = shelf.items.filter((s) =>
    following
      ? s.following
      : shelf.section === 'favorites'
        ? s.favorite
        : !!s.position || s.watched.length > 0,
  );
  if (following) rows.sort((a, b) => Number(!!b.newEpisodes.length) - Number(!!a.newEpisodes.length));
  if (shelf.section === 'history')
    rows.sort((a, b) => (b.position?.updated ?? 0) - (a.position?.updated ?? 0));
  return (
    <section className="film-personal">
      <div className="cinema-line">
        <h2>
          {sections.find((s) => s.id === shelf.section)?.text} <small>{rows.length} 部</small>
        </h2>
        <span />
        {following && (
          <>
            <label>
              进入页面时检查
              <Switch aria-label="进入页面时检查" checked={shelf.auto} onCheckedChange={shelf.setAuto} />
            </label>
            {shelf.loading ? (
              <Button onClick={shelf.stop}>
                <Pause size={14} />
                停止检查
              </Button>
            ) : (
              <Button disabled={!rows.length || disabled} onClick={shelf.scan}>
                <RotateCw size={15} />
                检查更新
              </Button>
            )}
          </>
        )}
      </div>
      {following && (
        <p className="cinema-hint">
          {directory.admin
            ? '检查时会刷新追剧作品用到的订阅，并向 CMS 读取分集。'
            : '订阅使用主机已更新的片单，CMS 在检查时读取最新分集。'}
          开启自动检查后，每次进入在线影视时最多半小时检查一次。
        </p>
      )}
      {following && (shelf.loading || shelf.note) && (
        <p className="film-check-note" role="status">
          {shelf.loading || shelf.note}
        </p>
      )}
      {!rows.length && (
        <div className="cinema-no-data">
          <ListChecks size={29} />
          {following
            ? '在影片详情点击「追剧」，这里会显示新增和补齐的集数。'
            : shelf.section === 'favorites'
              ? '收藏的影片会显示在这里。'
              : '开始播放后可在这里找到进度。'}
        </div>
      )}
      {rows.map((s) => {
        const badges = [
          s.year,
          s.edition,
          s.sourceIds
            .map((id) => directory.sources.find((v) => v.id === id)?.name)
            .filter(Boolean)
            .join(' / '),
        ]
          .filter(Boolean)
          .join(' · ');
        const p = s.position;
        return (
          <article key={s.uid} className="film-personal-row">
            <button
              type="button"
              onClick={() => reopen(s)}
              disabled={disabled}
              aria-label={'打开记录 ' + s.title}
            >
              <span className="film-symbol">
                {s.newEpisodes.length ? <BellRing /> : p ? <Play /> : s.favorite ? <Heart /> : <Bell />}
              </span>
              <span>
                <strong>{s.title}</strong>
                <small>{badges}</small>
                <small>
                  {p
                    ? '第 ' +
                      (p.index + 1) +
                      ' 集 · ' +
                      (p.finished ? '已看完' : describeTime(p.seconds))
                    : s.available + ' 集有线路'}
                  {s.watched.length ? ' · 已看 ' + s.watched.length + ' 集' : ''}
                </small>
              </span>
              {!!s.newEpisodes.length && <b>{episodeNote(s.newEpisodes)}</b>}
            </button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={'移除记录 ' + s.title}
              onClick={() => removing(s)}
            >
              <Trash2 size={16} />
            </Button>
          </article>
        );
      })}
      <Dialog
        open={!!remove}
        onOpenChange={(v) => {
          if (!v) removing(undefined);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <div>
              <DialogTitle>移除「{remove?.title}」的个人记录？</DialogTitle>
              <DialogDescription>
                {shelf.synced
                  ? '会清除这个成员所有已同步设备上的收藏、追剧、已看和进度。原片不受影响。'
                  : '会清除当前身份的收藏、追剧、已看和进度。其他设备与原片不受影响。'}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => removing(undefined)}>取消</Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (remove) void shelf.remove(remove);
                removing(undefined);
              }}
            >
              确认移除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
