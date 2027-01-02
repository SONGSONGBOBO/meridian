import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  Clapperboard,
  Layers,
  LoaderCircle,
  Play,
  RefreshCw,
  SearchX,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import {
  availability,
  cluster,
  compatible,
  description,
  type Hit,
  type State,
  type Cluster,
} from './model';
import type { VodApi } from './api';
import { genreOf } from './model';
import { Highlights, GenreStrip } from './Home';

import { Cover } from './Cover';
export function Choose({
  group,
  select,
  close,
  api,
  busy,
  error,
}: {
  group: Cluster;
  select: (hits: Hit[]) => void;
  close: () => void;
  api: VodApi;
  busy: boolean;
  error: string;
}) {
  const rows = group.versions;
  const [picks, setPicks] = useState<Hit[]>([rows[0]]);
  return (
    <div className="cinema-chooser">
      <div className="cinema-choose-hero">
        <Cover api={api} hit={picks[0] || rows[0]} />
        <div>
          <h2>{rows[0].title}</h2>
          <p>{rows.length} 条结果。单独打开一个版本，或确认同版后按选择顺序合并线路。</p>
          <p>先选的来源优先。不同季度、配音或剪辑请分别打开。</p>
        </div>
      </div>
      <div className="cinema-versions">
        {rows.map((hit) => {
          const active = picks.includes(hit);
          const blocked =
            !active && (picks.length >= 8 || picks.some((other) => !compatible(other, hit)));
          return (
            <div className="cinema-version" key={hit.uid} data-chosen={active}>
              <label>
                <input
                  type="checkbox"
                  checked={active}
                  disabled={busy || blocked}
                  aria-label={'选择 ' + hit.source.name + ' ' + description(hit)}
                  onChange={() =>
                    setPicks(active ? picks.filter((item) => item !== hit) : [...picks, hit])
                  }
                />
                <span>
                  <strong>{hit.source.name}</strong>
                  <small>
                    {description(hit) || '未标明版本'} · {availability(hit)}
                  </small>
                  {hit.cast && <small>{hit.cast}</small>}
                  {blocked && <small>无法和已选项合并，可单独打开</small>}
                </span>
              </label>
              <Button size="sm" disabled={busy} onClick={() => select([hit])}>
                单独打开
              </Button>
            </div>
          );
        })}
      </div>
      {error && (
        <p className="cinema-error" role="alert">
          {error}
        </p>
      )}
      <div className="cinema-line cinema-confirm">
        <Button onClick={close} disabled={busy}>
          取消
        </Button>
        <span />
        <Button variant="primary" disabled={!picks.length} loading={busy} onClick={() => select(picks)}>
          <Layers size={15} />
          {picks.length > 1 ? '确认同版并合并' : '打开选中项'}
        </Button>
      </div>
    </div>
  );
}

export function Results({
  api,
  rows,
  keyword,
  open,
  more,
  busy,
  opening,
  progress,
  review,
}: {
  api: VodApi;
  rows: State[];
  keyword: string;
  open: (c: Cluster) => void;
  more: (s: State) => void;
  busy: boolean;
  opening: boolean;
  progress: Map<string, number>;
  review?: (s: State) => void;
}) {
  const [filter, bySource] = useState('');
  const [category, byType] = useState('');
  const [limit, expand] = useState(30);
  const [expanded, toggle] = useState(false);
  const [genre, selectGenre] = useState('');
  const [order, sortBy] = useState<'recent' | 'default'>(keyword ? 'default' : 'recent');
  const groups = useMemo(() => {
    const list = cluster(rows, filter, category).filter(
      (g) => !genre || g.versions.some((v) => genreOf(v.category) === genre),
    );
    if (order === 'recent')
      list.sort(
        (a, b) =>
          Math.max(...b.versions.map((h) => h.updatedAt || h.source.updatedAt)) -
          Math.max(...a.versions.map((h) => h.updatedAt || h.source.updatedAt)),
      );
    return list;
  }, [rows, filter, category, genre, order]);
  const categories = useMemo(
    () => Array.from(new Set(rows.flatMap((s) => s.hits.map((h) => h.category)).filter(Boolean))).sort(),
    [rows],
  );
  const done = rows.filter((r) => r.status === 'ready').length;
  const failed = rows.filter((r) => r.status === 'failed' || r.status === 'stopped').length;
  const skipped = rows.reduce((a, r) => a + r.skipped, 0);
  const pending = rows.filter((r) => r.status === 'loading' || r.status === 'queued');
  const next = rows.filter(
    (r) => r.hasMore && r.status === 'ready' && (!filter || filter === r.source.id),
  );
  return (
    <section className="cinema-results" aria-label="搜索结果">
      {!keyword && (
        <>
          <GenreStrip
            rows={rows}
            value={genre}
            onChange={(s) => {
              selectGenre(s);
              bySource('');
              byType('');
              expand(30);
            }}
          />
          <Highlights groups={groups} api={api} select={open} disabled={opening} />
        </>
      )}
      <div className="cinema-line cinema-results-head">
        <h2>
          {keyword ? '“' + keyword + '”' : genre || (order === 'recent' ? '最近更新' : '片库浏览')}{' '}
          <small>{groups.length} 部</small>
        </h2>
        <span />
        <button className="cinema-text" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
          {busy && <LoaderCircle className="animate-spin" size={14} />}
          {done}/{rows.length} 个来源完成{failed ? ' · ' + failed + ' 个未完成' : ''}
          {skipped ? ' · ' + skipped + ' 项忽略' : ''}
        </button>
        {!keyword && (
          <select
            className="cinema-select"
            aria-label="排列方式"
            title="优先按影片更新时间排列，缺少时使用片单更新时间"
            value={order}
            onChange={(e) => sortBy(e.target.value === 'recent' ? 'recent' : 'default')}
          >
            <option value="recent">最近更新</option>
            <option value="default">来源优先</option>
          </select>
        )}
        {rows.length > 1 && (
          <select
            className="cinema-select"
            aria-label="按来源筛选"
            value={filter}
            onChange={(e) => {
              bySource(e.target.value);
              expand(30);
            }}
          >
            <option value="">全部来源</option>
            {rows.map((s) => (
              <option key={s.source.id} value={s.source.id}>
                {s.source.name} ({s.hits.length})
              </option>
            ))}
          </select>
        )}
        {keyword && !!categories.length && (
          <select
            className="cinema-select"
            aria-label="按分类筛选"
            value={category}
            onChange={(e) => {
              byType(e.target.value);
              expand(30);
            }}
          >
            <option value="">全部分类</option>
            {categories.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        )}
      </div>
      {(expanded ||
        failed > 0 ||
        skipped > 0 ||
        next.length > 0 ||
        rows.some((s) => s.unmatched || s.suggestedHosts?.length)) && (
        <div className="cinema-status">
          {rows
            .filter(
              (s) =>
                expanded ||
                s.error ||
                s.unmatched ||
                s.suggestedHosts?.length ||
                s.status === 'stopped' ||
                s.hasMore ||
                s.skipped,
            )
            .map((s) => (
              <div className="cinema-line" key={s.source.id}>
                <strong>{s.source.name}</strong>
                <small>
                  {s.hits.length} 条{s.skipped ? ' · 已跳过 ' + s.skipped + ' 条无效记录' : ''}
                </small>
                <small className={s.error ? 'cinema-error' : ''}>
                  {(s.unmatched &&
                    '片源返回的整页内容均未匹配关键词，已隐藏。可清空关键词后单独浏览。') ||
                    s.error ||
                    {
                      queued: '等待中',
                      loading: '读取中',
                      ready: '已加载 ' + s.page + ' 页',
                      stopped: '已停止',
                      failed: '加载失败',
                    }[s.status]}
                </small>
                <span />
                {review && !!s.suggestedHosts?.length && (
                  <Button size="sm" disabled={busy || opening} onClick={() => review(s)}>
                    检查 {s.suggestedHosts.length} 个站外域名
                  </Button>
                )}
                {(s.error || s.status === 'stopped' || s.hasMore) && (
                  <Button disabled={busy || opening} size="sm" variant="ghost" onClick={() => more(s)}>
                    {s.error || s.status === 'stopped' ? (
                      <RefreshCw size={13} />
                    ) : (
                      <ArrowDown size={13} />
                    )}
                    {s.error || s.status === 'stopped' ? '重试' : '下一页'}
                  </Button>
                )}
              </div>
            ))}
        </div>
      )}
      {groups.length === 0 ? (
        <div role="status" className="cinema-no-data">
          {busy ? (
            <>
              <LoaderCircle size={23} className="animate-spin" />
              正在搜索 {pending.length} 个来源…
            </>
          ) : (
            <>
              <SearchX size={23} />
              {failed === rows.length
                ? '来源没有响应，请查看上方提示并重试。'
                : category || filter
                  ? '这个筛选条件下没有作品，请调整来源或分类。'
                  : '没有找到匹配的作品。可以换个片名或选择其他来源。'}
            </>
          )}
        </div>
      ) : (
        <div className="cinema-grid">
          {groups.slice(0, limit).map((g) => {
            const h = g.versions[0];
            const resumed = g.versions.find((x) => progress.has(x.uid));
            const sourceCount = new Set(g.versions.map((v) => v.source.id)).size;
            const count =
              g.versions.length > 1
                ? sourceCount === g.versions.length
                  ? sourceCount + ' 个来源'
                  : g.versions.length + ' 个版本'
                : h.source.name;
            return (
              <button
                key={g.name}
                type="button"
                className="cinema-film"
                onClick={() => open(g)}
                disabled={opening}
                aria-label={'查看 ' + h.title + '，' + count}
              >
                <span className="cinema-poster">
                  <Cover hit={h} api={api} />
                  <span className="cinema-overlay">
                    {g.versions.length > 1 ? <Layers size={13} /> : <Clapperboard size={13} />}
                    {count}
                  </span>
                  <span className="cinema-hover">
                    <ArrowRight size={19} />
                  </span>
                </span>
                <strong title={h.title}>{h.title}</strong>
                <small>
                  {[h.year, h.category || h.area, h.note].filter(Boolean).join(' · ') || availability(h)}
                </small>
                {resumed && (
                  <small className="cinema-continue">
                    <Play size={11} />
                    继续第 {progress.get(resumed.uid)! + 1} 集
                  </small>
                )}
              </button>
            );
          })}
        </div>
      )}
      {groups.length > limit && (
        <div className="cinema-end">
          <Button onClick={() => expand(limit + 30)}>
            再显示 {Math.min(groups.length - limit, 30)} 部
          </Button>
        </div>
      )}
    </section>
  );
}
