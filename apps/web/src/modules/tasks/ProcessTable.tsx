import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AppWindow, ArrowDown, ArrowUp, Box, Shield, LockKeyhole } from 'lucide-react';
import {
  bytes,
  category,
  columns,
  groups,
  identity,
  percent,
  rate,
  rowWindow,
  ROW_HEIGHT,
  HEADER_HEIGHT,
  type Sort,
  type SortKey,
  type Task,
} from './model';
import { cn } from '../../lib/utils';

interface Props {
  items: Task[];
  sort: Sort;
  onSort: (next: Sort) => void;
  selected?: Task;
  onSelect: (task: Task) => void;
  onDetails: (task: Task) => void;
  filter: string;
  totalMemory: number;
}
const icons = { app: AppWindow, system: Shield, background: Box };
const columnHints: Partial<Record<SortKey, string>> = {
  cpu: '占全机 CPU 的百分比',
  memory: '当前工作集，包含共享内存',
  read: '进程总读取速率，包含磁盘、网络和其他设备',
  write: '进程总写入速率，包含磁盘、网络和其他设备',
};
export function ProcessTable({
  items,
  sort,
  onSort,
  selected,
  onSelect,
  onDetails,
  filter,
  totalMemory,
}: Props) {
  const view = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(480);
  const [scroll, setScroll] = useState(0);
  useLayoutEffect(() => {
    const el = view.current!;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    setHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    view.current!.scrollTop = 0;
    setScroll(0);
  }, [filter, sort]);
  const { start, end, before, after } = rowWindow(items.length, scroll, height);
  function move(event: KeyboardEvent) {
    if (event.target !== view.current) return;
    if (event.key === 'Enter' && selected) {
      event.preventDefault();
      onDetails(selected);
      return;
    }
    if (!items.length || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = selected ? items.indexOf(selected) : -1;
    const to =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowUp' ? -1 : 1)));
    onSelect(items[to]);
    const el = view.current!;
    if (to * ROW_HEIGHT < el.scrollTop) el.scrollTop = to * ROW_HEIGHT;
    else if ((to + 1) * ROW_HEIGHT + HEADER_HEIGHT > el.scrollTop + height)
      el.scrollTop = (to + 1) * ROW_HEIGHT + HEADER_HEIGHT - height;
  }
  return (
    <div
      className="tm-scroll"
      tabIndex={0}
      ref={view}
      onKeyDown={move}
      role="region"
      aria-label="进程列表，方向键选择，回车查看详情"
      onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
    >
      <table
        className="tm-table"
        aria-label="正在运行的进程"
        aria-rowcount={items.length + 1}
        style={
          { '--row': ROW_HEIGHT + 'px', '--head': HEADER_HEIGHT + 'px' } as React.CSSProperties
        }
      >
        <colgroup>
          <col />
          <col style={{ width: '9%' }} />
          <col style={{ width: '11%' }} />
          <col style={{ width: '14%' }} />
          <col style={{ width: '13%' }} />
          <col style={{ width: '13%' }} />
          <col style={{ width: '8%' }} />
        </colgroup>
        <thead>
          <tr>
            {(Object.keys(columns) as SortKey[]).map((key) => {
              const active = sort.key === key;
              const Arrow = sort.desc ? ArrowDown : ArrowUp;
              return (
                <th
                  key={key}
                  scope="col"
                  aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : 'none'}
                >
                  <button
                    type="button"
                    title={columnHints[key]}
                    className={cn(active && 'text-accent')}
                    onClick={() =>
                      onSort({ key, desc: active ? !sort.desc : key !== 'name' && key !== 'pid' })
                    }
                  >
                    {active && <Arrow size={13} aria-hidden />}
                    {columns[key]}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {before > 0 && (
            <tr aria-hidden>
              <td colSpan={7} style={{ height: before }} />
            </tr>
          )}
          {items.slice(start, end).map((p, i) => {
            const kind = category(p),
              Icon = icons[kind];
            return (
              <tr
                key={identity(p)}
                aria-rowindex={start + i + 2}
                aria-selected={p === selected}
                onClick={() => {
                  view.current?.focus({ preventScroll: true });
                  onSelect(p);
                }}
                onDoubleClick={() => onDetails(p)}
              >
                <td>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={cn(
                        'shrink-0',
                        kind === 'app'
                          ? 'text-accent'
                          : kind === 'system'
                            ? 'text-muted-foreground'
                            : 'text-subtle-foreground',
                      )}
                      size={15}
                      aria-label={groups[kind]}
                    />
                    <span className="truncate font-medium" title={p.name}>
                      {p.name}
                    </span>
                    {p.protected && (
                      <LockKeyhole
                        size={12}
                        className="shrink-0 text-subtle-foreground"
                        aria-label="受保护"
                      />
                    )}
                  </div>
                </td>
                <td className="text-muted-foreground">{p.pid}</td>
                <td>
                  <div className="tm-value">
                    <span style={{ width: (p.cpu ?? 0) + '%' }} />
                    {percent(p.cpu)}
                  </div>
                </td>
                <td>
                  <div className="tm-value">
                    <span
                      style={{
                        width: Math.min(100, (p.memory * 100) / totalMemory) + '%',
                        background: 'var(--task-violet)',
                      }}
                    />
                    {bytes(p.memory)}
                  </div>
                </td>
                <td>{rate(p.io?.read)}</td>
                <td>{rate(p.io?.write)}</td>
                <td>{p.threads}</td>
              </tr>
            );
          })}
          {after > 0 && (
            <tr aria-hidden>
              <td colSpan={7} style={{ height: after }} />
            </tr>
          )}
        </tbody>
      </table>
      {!items.length && (
        <p className="py-16 text-center text-sm text-muted-foreground" role="status">
          没有匹配的进程，请更换名称、PID 或分类。
        </p>
      )}
    </div>
  );
}
