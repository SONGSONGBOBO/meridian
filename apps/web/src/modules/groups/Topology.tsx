import { useId, useState } from 'react';
import {
  Laptop,
  Monitor,
  Server,
  Smartphone,
  Tablet,
  Plus,
  Ellipsis,
  type LucideIcon,
} from 'lucide-react';
import type { Group, Peer } from './model';
import type { ShareDevice } from '../../lib/types';
import { formatRelative } from '../../lib/utils';

type Node = { id: string; title: string; sub: string; icon: LucideIcon; click?: () => void };
export function deviceIcon(name: string) {
  if (/pad|平板/i.test(name)) return Tablet;
  if (/电脑|book|笔记本|laptop|mac|pc|windows/i.test(name)) return Laptop;
  return Smartphone;
}

function Core() {
  const id = useId();
  const fill = (key: string) => 'url(#' + id + key + ')';
  return (
    <svg viewBox="0 0 212 196" className="sg-core" aria-hidden>
      <defs>
        <linearGradient id={id + 'face'} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#c7f3ff" />
          <stop offset=".53" stopColor="#73b3fb" />
          <stop offset="1" stopColor="#597be3" />
        </linearGradient>
        <linearGradient id={id + 'side'}>
          <stop stopColor="#628cec" />
          <stop offset=".5" stopColor="#335ec3" />
          <stop offset="1" stopColor="#253c8a" />
        </linearGradient>
        <linearGradient id={id + 'rim'}>
          <stop stopColor="#78dfff" />
          <stop offset="1" stopColor="#84f7db" />
        </linearGradient>
        <radialGradient id={id + 'light'}>
          <stop stopColor="#56a7f6" stopOpacity=".35" />
          <stop offset="1" stopColor="#56a7f6" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="106" cy="98" r="97" fill={fill('light')} />
      <g fill="none" stroke="var(--accent)" opacity=".3">
        <circle cx="106" cy="98" r="92" strokeDasharray="1 5" />
        <circle cx="106" cy="98" r="78" strokeWidth=".7" />
      </g>
      {[34, 17, 0].map((y, i) => (
        <g key={y} transform={'translate(0 ' + y + ')'}>
          <path d="M44 76v12q0 4 6 7l49 26q7 4 14 0l49-26q6-3 6-7V76Z" fill={fill('side')} />
          <path
            d="M49 70l50-26q7-4 14 0l50 26q11 6 0 12l-50 26q-7 4-14 0L49 82q-11-6 0-12Z"
            fill={i === 2 ? fill('face') : fill('rim')}
            stroke="#d1f0ff"
            strokeWidth="1.5"
          />
          <path d="M58 94l10 5" stroke="#96f6e6" strokeLinecap="round" strokeWidth="3" />
          <circle cx="150" cy="97" r="2" fill="#b8ebff" />
        </g>
      ))}
      <g fill="#fff" stroke="#fff" strokeWidth="3.5" strokeLinecap="round">
        <path d="M88 74l18-9 18 9-18 10Z" fill="none" />
        {[
          [86, 74],
          [106, 64],
          [126, 74],
          [106, 85],
        ].map(([x, y]) => (
          <ellipse key={x + '-' + y} cx={x} cy={y} rx="5.4" ry="3.2" />
        ))}
      </g>
    </svg>
  );
}

export function Topology({
  group,
  devices,
  admin,
  active,
  onDevice,
  onServer,
  edit,
  invite,
}: {
  group?: Group;
  devices: ShareDevice[];
  admin: boolean;
  active?: string;
  onDevice?: (d: ShareDevice) => void;
  onServer?: (s?: Peer) => void;
  edit?: () => void;
  invite?: () => void;
}) {
  const [focus, setFocus] = useState('');
  const demo = !group;
  const left: Node[] = demo
    ? [
        { id: '1', title: '我的手机', sub: '成员设备', icon: Smartphone },
        { id: '2', title: '工作笔记本', sub: '成员设备', icon: Laptop },
      ]
    : admin
      ? devices.map((d) => ({
          id: d.id,
          title: d.name,
          sub: d.lastUsedAt ? formatRelative(d.lastUsedAt) + '访问' : '等待首次访问',
          icon: deviceIcon(d.name),
          click: () => onDevice?.(d),
        }))
      : [{ id: 'me', title: '当前设备', sub: '已获组授权', icon: Smartphone }];
  if (!left.length)
    left.push({ id: 'new', title: '添加成员', sub: '选择已授权的设备', icon: Plus, click: edit });
  const right: Node[] = demo
    ? [
        { id: '3', title: '书房电脑', sub: '组主机', icon: Monitor },
        { id: '4', title: '家庭存储', sub: '成员服务器', icon: Server },
      ]
    : [
        {
          id: 'host',
          title: group.host,
          sub: active ? '组主机' : '组主机 · 当前',
          icon: Monitor,
          click: () => onServer?.(),
        },
        ...group.servers.map((s) => ({
          id: s.id,
          title: s.name,
          sub: s.id === active ? '成员服务器 · 当前' : s.origin.replace('http://', ''),
          icon: Server,
          click: () => onServer?.(s),
        })),
      ];
  if (!demo && admin && right.length === 1)
    right.push({
      id: 'add',
      title: '邀请服务器',
      sub: '生成一次性邀请',
      icon: Plus,
      click: invite,
    });
  function lane(nodes: Node[], side: 'left' | 'right') {
    const view =
      nodes.length <= 4
        ? nodes
        : [
            ...nodes.slice(0, 3),
            {
              id: side,
              title: '另有 ' + (nodes.length - 3) + ' 台',
              sub: '查看完整列表',
              icon: Ellipsis,
              click: () =>
                document
                  .getElementById('sg-' + side)
                  ?.scrollIntoView({ block: 'center', behavior: 'smooth' }),
            },
          ];
    return (
      <div className={'sg-lane sg-' + side}>
        {view.map((node, i) => {
          const Icon = node.icon;
          const y = 50 + (i - (view.length - 1) / 2) * 22;
          const line = 'M 50 50 C 68 50 70 ' + y + ' 100 ' + y;
          return (
            <div
              key={node.id}
              className="sg-branch"
              data-focus={focus === node.id}
              style={{ '--y': y + '%' } as React.CSSProperties}
            >
              <svg className="sg-line" aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none">
                <path d={line} vectorEffect="non-scaling-stroke" />
                <path className="sg-pulse" d={line} vectorEffect="non-scaling-stroke" />
              </svg>
              <button
                className="sg-node"
                type="button"
                disabled={!node.click}
                onClick={node.click}
                onMouseEnter={() => setFocus(node.id)}
                onMouseLeave={() => setFocus('')}
                onFocus={() => setFocus(node.id)}
                onBlur={() => setFocus('')}
              >
                <span className="sg-node-icon">
                  <Icon size={18} strokeWidth={1.8} />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-medium">{node.title}</span>
                  <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                    {node.sub}
                  </span>
                </span>
              </button>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="sg-map" role="group" aria-label={demo ? '共享组示意图' : '共享组连接图'}>
      {lane(left, 'left')}
      <div className="sg-center">
        <Core />
        <span className="sg-center-name">{group?.name ?? '共享组示意图'}</span>
      </div>
      {lane(right, 'right')}
    </div>
  );
}
