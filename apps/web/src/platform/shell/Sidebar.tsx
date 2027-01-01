import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { Separator } from '../../components/ui/separator';
import { Logo } from '../../components/Logo';
import { cn } from '../../lib/utils';
import type { ServerEventsStatus } from '../../hooks/useServerEvents';
import {
  platformNavItems,
  TOOL_MODULES,
  isNavActive,
  type NavItem,
} from '../registry';

interface SidebarProps {
  permissions?: { clipboard: boolean; downloads: boolean } | null;
  collapsed: boolean;
  sseStatus: ServerEventsStatus;
  pendingBadge: string | null;
  runningCount: number;
  visionEnabled?: boolean;
}

function SidebarLink({
  item,
  collapsed,
  active,
  badge,
}: {
  item: NavItem;
  collapsed: boolean;
  active: boolean;
  badge: string | null;
}) {
  const Icon = item.icon;
  const link = (
    <NavLink
      to={item.to}
      end={item.end}
      aria-label={collapsed ? item.label : undefined}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group relative flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
        collapsed && 'justify-center px-0',
        active
          ? 'bg-accent-soft font-medium text-accent'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <Icon size={17} className="shrink-0" aria-hidden="true" />
      {!collapsed ? <span className="min-w-0 flex-1 truncate">{item.label}</span> : null}
      {badge ? (
        collapsed ? (
          <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-accent" aria-hidden="true" />
        ) : (
          <span className="rounded-full border border-current/20 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums">
            {badge}
          </span>
        )
      ) : null}
      {collapsed ? <span className="sr-only">{item.label}</span> : null}
    </NavLink>
  );
  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right">
        {item.label}
        {badge ? ` · ${badge} 个待处理` : ''}
      </TooltipContent>
    </Tooltip>
  );
}

function GroupLabel({ label, collapsed }: { label: string; collapsed: boolean }) {
  if (collapsed) return <Separator className="mx-1 mb-2" />;
  return (
    <div className="px-2.5 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-subtle-foreground">
      {label}
    </div>
  );
}

export function Sidebar({
  permissions,
  collapsed,
  sseStatus,
  pendingBadge,
  runningCount,
  visionEnabled = false,
}: SidebarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const statusLabel =
    sseStatus === 'online' ? '实时连接正常' : sseStatus === 'connecting' ? '正在连接…' : '连接已断开';
  const statusDot =
    sseStatus === 'online' ? 'bg-success' : sseStatus === 'connecting' ? 'bg-warning' : 'bg-danger';

  return (
    <aside
      className={cn(
        'hidden shrink-0 flex-col border-r border-border bg-card transition-[width] duration-200 md:flex',
        collapsed ? 'w-14' : 'w-[220px]',
      )}
      aria-label="侧边栏"
    >
      <div
        className={cn(
          'flex h-12 shrink-0 items-center border-b border-border px-3',
          collapsed && 'justify-center px-0',
        )}
      >
        {collapsed ? (
          <Logo size={26} />
        ) : (
          <Logo size={26} withText subtitle="本地工作台" />
        )}
      </div>

      <nav className="flex-1 space-y-4 overflow-y-auto px-2 py-3" aria-label="主导航">
        {TOOL_MODULES.map((module) => (
          <div key={module.id} className="space-y-1">
            <GroupLabel label={module.name} collapsed={collapsed} />
            {module.navItems.filter(item =>
              (item.id !== 'downloads' || permissions?.downloads !== false) &&
              (item.id !== 'clipboard' || permissions?.clipboard !== false) &&
              (item.id !== 'vision' || visionEnabled)
            ).map((item) => (
              <SidebarLink
                key={item.id}
                item={item}
                collapsed={collapsed}
                active={isNavActive(item, location.pathname)}
                badge={item.badge === 'pending' ? pendingBadge : null}
              />
            ))}
          </div>
        ))}
      </nav>

      <div className="shrink-0 space-y-1 border-t border-border p-2">
        {platformNavItems().map((item) => (
          <SidebarLink
            key={item.id}
            item={item}
            collapsed={collapsed}
            active={isNavActive(item, location.pathname)}
            badge={null}
          />
        ))}
        <button
          type="button"
          onClick={() => navigate(__DOWNLOADS__ && permissions?.downloads !== false ? '/downloads' : '/settings#workspace')}
          title={!__DOWNLOADS__ ? statusLabel : `${statusLabel} · ${runningCount > 0 ? `${runningCount} 个任务运行中` : '当前没有运行中的任务'}`}
          className={cn(
            'flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left text-xs transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50',
            collapsed && 'justify-center px-0',
          )}
        >
          <span className={cn('size-2 shrink-0 rounded-full', statusDot)} aria-hidden="true" />
          {!collapsed ? (
            <>
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate text-foreground">{statusLabel}</span>
                <span className="truncate text-[11px] tabular-nums text-muted-foreground">
                  {!__DOWNLOADS__ ? '共享空间' : runningCount > 0 ? `${runningCount} 个任务运行中` : '当前没有运行中的任务'}
                </span>
              </span>
              {runningCount > 0 ? (
                <span className="rounded-full border border-accent/25 bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-accent">
                  {runningCount}
                </span>
              ) : null}
            </>
          ) : (
            <span className="sr-only">{statusLabel}</span>
          )}
        </button>
      </div>
    </aside>
  );
}
