import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, History, Search, Star, TvMinimal, X } from 'lucide-react';
import { Input } from '../../components/ui/input';
import { logoUrl } from './api';
import { channelNumber, type Filter } from './policy';
import type { Channel } from './types';

export function Logo({ channel }: { channel: Channel }) {
  const [failed, setFailed] = useState('');
  const path = channel.logo;
  const src = path !== failed && logoUrl(path);
  return (
    <span className="live-logo" aria-hidden>
      {src ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer"
        onError={() => setFailed(path)} /> : <TvMinimal size={17} />}
    </span>
  );
}

export function Favorite({ channel, active, toggle }: {
  channel: Channel; active: boolean; toggle: (id: string) => void;
}) {
  const title = (active ? '取消收藏' : '收藏') + channel.name;
  return (
    <button type="button" className="live-favorite" title={title} aria-label={title}
      aria-pressed={active} onClick={() => toggle(channel.id)}>
      <Star size={16} fill={active ? 'currentColor' : 'none'} />
    </button>
  );
}

export function StationSearch({ groups, group, setGroup, text, setText, enter }: {
  groups: string[]; group: string; setGroup: (group: string) => void;
  text: string; setText: (text: string) => void; enter?: () => void;
}) {
  return (
    <div className="live-find">
      <div className="live-find-box">
        <Search size={15} aria-hidden />
        <Input aria-label="搜索频道" value={text} placeholder="名称或台号"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') enter?.();
            if (e.key === 'Escape') setText('');
          }} />
        {!!text && <button type="button" aria-label="清空搜索" onClick={() => setText('')}><X size={15} /></button>}
      </div>
      {groups.length > 0 && <label className="live-picker">
        <span>{group || '全部分组'}</span><ChevronDown aria-hidden size={14} />
        <select aria-label="频道分组" value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">全部分组</option>
          {groups.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>}
    </div>
  );
}

interface StationsProps {
  list: Channel[];
  current?: string;
  favorites: string[];
  filter: Filter;
  setFilter: (filter: Filter) => void;
  toggle: (id: string) => void;
  select: (channel: Channel) => void;
  reset: () => void;
  filtered: boolean;
}

// A long IPTV import can contain thousands of channels. Render only the
// viewport and a small keyboard-navigation margin. One row is always 56px.
const row = 56;
export function Stations({ list, current, favorites, filter, setFilter, toggle, select, reset, filtered }: StationsProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  const selected = list.findIndex(c => c.id === current);
  const start = Math.max(0, Math.floor(top / row) - 6);
  const stop = Math.ceil((top + height) / row) + 6;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setHeight(node.clientHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (selected < 0) node.scrollTop = 0;
    else if (selected * row < node.scrollTop || (selected + 1) * row > node.scrollTop + node.clientHeight) {
      node.scrollTop = Math.max(0, selected * row - node.clientHeight / 2 + row / 2);
    }
    setTop(node.scrollTop);
  }, [selected, filter, current, list.length]);

  return (
    <>
      <div className="live-station-filters" role="group" aria-label="频道筛选">
        <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部</button>
        <button aria-pressed={filter === 'favorites'} onClick={() => setFilter('favorites')}><Star size={13} />收藏</button>
        <button aria-pressed={filter === 'recent'} onClick={() => setFilter('recent')}><History size={14} />最近</button>
        <span>{list.length} 台</span>
      </div>
      <div ref={ref} className="live-stations" onScroll={e => setTop(e.currentTarget.scrollTop)}>
        <div style={{ height: row * list.length, paddingTop: Math.min(start, list.length) * row }}>
          {list.slice(start, stop).map((c, index) => (
            <div className="live-station" key={c.id} data-active={c.id === current} style={{ height: row }}>
              <button className="live-tune" aria-current={c.id === current || undefined}
                aria-label={channelNumber(c) + ' ' + c.name} onClick={() => select(c)}
                onKeyDown={e => {
                  if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
                  e.stopPropagation();
                  e.preventDefault();
                  const next = start + index + (e.key === 'ArrowUp' ? -1 : 1);
                  const node = ref.current;
                  if (!node || !list[next]) return;
                  if ((next + 1) * row > node.scrollTop + node.clientHeight) node.scrollTop = (next + 1) * row - node.clientHeight;
                  if (next * row < node.scrollTop) node.scrollTop = next * row;
                  node.querySelectorAll<HTMLButtonElement>('.live-tune')[next - start]?.focus({ preventScroll: true });
                  if (!e.repeat) select(list[next]);
                }}>
                <span className="live-number">{channelNumber(c)}</span>
                <Logo channel={c} />
                <span className="live-station-name"><strong>{c.name}</strong>
                  <small>{c.group || '未分组'}{c.lines.length > 1 && '　' + c.lines.length + ' 条线路'}</small>
                </span>
              </button>
              <Favorite channel={c} active={favorites.includes(c.id)} toggle={toggle} />
            </div>
          ))}
        </div>
        {!list.length && <div className="live-quiet" role="status">
          {filtered ? '没有匹配的频道' : filter === 'favorites' ? '点频道旁的星标，即可收藏。' : '收看过的频道会出现在这里。'}
          <button className="live-link" onClick={reset}>查看全部频道</button>
        </div>}
      </div>
    </>
  );
}
