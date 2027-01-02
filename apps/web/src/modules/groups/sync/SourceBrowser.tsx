import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDownWideNarrow, Layers, ListFilter, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Empty, kindIcons, PageControls, SearchBox } from './Controls';
import { kindLabels, kinds, matches, safeText, type Kind } from './model';

type Source = { id: string; name: string; kind: Kind; count: number };
export type Filter<T> = [key: string, label: string, match: (item: T) => boolean];
type NodeInfo = { id: string; name: string };
interface Props<T extends Source> {
  items: T[];
  filters: Filter<T>[];
  describe: (item: T) => string;
  render: (item: T) => ReactNode;
  initial?: { kind: Kind; id: string };
  clearInitial?: () => void;
  node?: (item: T) => NodeInfo;
  priority?: (item: T) => number;
  updated?: (item: T) => number;
  empty: ReactNode;
}
const size = 36;
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export default function SourceBrowser<T extends Source>({
  items, filters, describe, render, initial, clearInitial, node, priority, updated, empty,
}: Props<T>) {
  const [text, setText] = useState('');
  const [kind, setKind] = useState<Kind | ''>('');
  const [filter, setFilter] = useState('');
  const [author, setAuthor] = useState('');
  const initialSort = priority ? 'priority' : 'name';
  const [sort, setSort] = useState(initialSort);
  const [index, setPage] = useState(0);
  const [expanded, showFilters] = useState(false);
  const fieldsId = useId();
  const top = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => {
    const values = new Map<string, string>();
    if (node) for (const item of items) {
      const owner = node(item);
      values.set(owner.id, safeText(owner.name, '未命名服务器'));
    }
    return [...values].sort((a, b) => collator.compare(a[1], b[1]));
  }, [items, node]);
  const test = filters.find(f => f[0] === filter)?.[2];
  const base = useMemo(() => items.filter(item => {
    if (initial) return item.id === initial.id && item.kind === initial.kind;
    if (author && node?.(item).id !== author) return false;
    if (test && !test(item)) return false;
    return !text || matches([safeText(item.name), kindLabels[item.kind], describe(item)].join(' '), text);
  }), [items, initial, author, node, test, text, describe]);
  const counts = useMemo(() => {
    const result = new Map<Kind, number>();
    for (const item of base) result.set(item.kind, (result.get(item.kind) ?? 0) + 1);
    return result;
  }, [base]);
  const visible = useMemo(() => {
    const present = new Set(items.map(item => item.kind));
    return kinds.filter(k => present.has(k) || k === kind);
  }, [items, kind]);
  const ordered = useMemo(() => base.filter(item => !kind || item.kind === kind).sort((a, b) => {
    if (sort === 'priority' && priority) {
      const difference = priority(b) - priority(a);
      if (difference) return difference;
    }
    if (sort === 'updated' && updated && updated(a) !== updated(b)) return updated(b) - updated(a);
    if (sort === 'count' && a.count !== b.count) return b.count - a.count;
    return collator.compare(a.name, b.name);
  }), [base, kind, sort, priority, updated]);
  const page = Math.max(0, Math.min(index, Math.ceil(ordered.length / size) - 1));
  const hasFilters = !!(text || kind || filter || author || sort !== initialSort);
  const count = [kind, filter, author].filter(Boolean).length;
  const reset = () => {
    setText('');
    setKind('');
    setFilter('');
    setAuthor('');
    setSort(initialSort);
    setPage(0);
    if (initial) clearInitial?.();
  };
  const turn = (value: number) => {
    setPage(value);
    top.current?.scrollIntoView({ block: 'start' });
  };
  const pagination = <PageControls page={page} set={turn} total={ordered.length} size={size} />;

  if (initial) return (
    <div className="gs-browser sg-panel">
      <div className="gs-selected">
        <ListFilter size={15} aria-hidden />
        <span>来自{kindLabels[initial.kind]}管理，仅显示所选来源</span>
        <Button size="sm" variant="ghost" onClick={reset}><X size={14} />查看全部</Button>
      </div>
      {base.length ? <div className="gs-results"><ul><li className="gs-row">{render(base[0])}</li></ul></div>
        : <Empty title="所选来源已移除，或本机尚不支持该来源" />}
    </div>
  );
  if (!items.length) return <div className="sg-panel">{empty}</div>;
  return (
    <div className="gs-browser sg-panel" ref={top}>
      <div className="gs-tools">
        <SearchBox value={text} set={v => { setText(v); setPage(0); }}
          label={node ? '搜索来源、类型或服务器' : '搜索来源、类型或状态'} />
        <Button className="gs-filter-toggle" size="sm" aria-controls={fieldsId} aria-expanded={expanded}
          onClick={() => showFilters(v => !v)}>
          <SlidersHorizontal size={14} />{expanded ? '收起' : '筛选'}{count ? ' ' + count : ''}
        </Button>
        <div className="gs-fields" id={fieldsId} data-expanded={expanded}>
          {visible.length > 1 && (
            <select className="gs-type-select" value={kind} aria-label="来源类型"
              onChange={e => { setKind(e.target.value as Kind | ''); setPage(0); }}>
              <option value="">全部类型（{base.length}）</option>
              {visible.map(k => <option key={k} value={k}>{kindLabels[k]}（{counts.get(k) ?? 0}）</option>)}
            </select>
          )}
          <select value={filter} aria-label="筛选来源状态" onChange={e => { setFilter(e.target.value); setPage(0); }}>
            <option value="">全部状态</option>
            {filters.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {(nodes.length > 1 || author) && (
            <select aria-label="筛选发布服务器" value={author} onChange={e => { setAuthor(e.target.value); setPage(0); }}>
              <option value="">全部服务器</option>
              {!nodes.some(n => n[0] === author) && author && <option value={author}>已移除的服务器</option>}
              {nodes.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
          )}
          <label className="gs-sort">
            <ArrowDownWideNarrow size={14} aria-hidden />
            <select aria-label="来源排序" value={sort} onChange={e => { setSort(e.target.value); setPage(0); }}>
              {priority && <option value="priority">待处理优先</option>}
              <option value="name">按名称</option>
              {updated && <option value="updated">最近更新</option>}
              <option value="count">数量最多</option>
            </select>
          </label>
        </div>
      </div>
      <div className="gs-columns">
        {visible.length > 1 && (
          <aside aria-label="按类型浏览" className="gs-types">
            <div className="gs-type-index">
              <button aria-pressed={!kind} onClick={() => { setKind(''); setPage(0); }}>
                <Layers size={16} aria-hidden />全部类型<span>{base.length}</span>
              </button>
              {visible.map(k => {
                const Icon = kindIcons[k];
                return (
                  <button key={k} aria-pressed={kind === k} onClick={() => { setKind(k); setPage(0); }}>
                    <Icon size={16} aria-hidden />{kindLabels[k]}<span>{counts.get(k) ?? 0}</span>
                  </button>
                );
              })}
            </div>
          </aside>
        )}
        <div className="gs-results">
          <div className="gs-total" tabIndex={-1} ref={results}>
            <span role="status">{kind ? kindLabels[kind] : '来源'} {ordered.length.toLocaleString('zh-CN')} 项</span>
            {hasFilters && <Button size="sm" variant="ghost" onClick={reset}>清除筛选</Button>}
            {pagination}
          </div>
          {ordered.length ? (
            <ul>
              {ordered.slice(page * size, (page + 1) * size).map(item => (
                <li className="gs-row" key={item.kind + ':' + item.id}>{render(item)}</li>
              ))}
            </ul>
          ) : <Empty title="没有符合条件的来源">
            <Button size="sm" onClick={reset}>查看全部来源</Button>
          </Empty>}
          {ordered.length > size && <div className="gs-total gs-bottom">
            <PageControls page={page} set={value => {
              turn(value);
              results.current?.focus({ preventScroll: true });
            }} total={ordered.length} size={size} />
          </div>}
        </div>
      </div>
    </div>
  );
}
