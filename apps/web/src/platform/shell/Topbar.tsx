import { useNavigate } from 'react-router-dom';
import {
  ChevronRight,
  Network,
  Clipboard,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
} from 'lucide-react';
import { IconButton } from '../../components/ui/icon-button';
import { cn } from '../../lib/utils';
import type { OverviewCounts } from '../../lib/types';
import { groupLabelFor, type NavItem } from '../registry';
import { ThemeMenu } from './ThemeMenu';

interface TopbarProps {
  collapsed: boolean;
  onToggleSidebar: () => void;
  onOpenCommand: () => void;
  onOpenClipboard?: () => void;
  activeItem: NavItem;
  groupServer?: string | null;
  counts: OverviewCounts | undefined;
  activeTaskCount: number;
}

export function Topbar({
  collapsed,
  onToggleSidebar,
  onOpenCommand,
  onOpenClipboard,
  activeItem,
  groupServer,
  counts,
  activeTaskCount,
}: TopbarProps) {
  const navigate = useNavigate();
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '');
  const modKey = isMac ? '⌘' : 'Ctrl';
  const parsing = (counts?.parsing ?? 0) + (counts?.queuedParse ?? 0);
  const downloading = (counts?.activeDownloads ?? 0) + (counts?.queuedDownloads ?? 0);

  return (
    <header className="app-topbar flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card px-3 sm:px-4">
      <IconButton
        label={collapsed ? '展开侧边栏' : '折叠侧边栏'}
        size="sm"
        onClick={onToggleSidebar}
        className="hidden md:inline-flex"
      >
        {collapsed ? (
          <PanelLeftOpen size={16} aria-hidden="true" />
        ) : (
          <PanelLeftClose size={16} aria-hidden="true" />
        )}
      </IconButton>

      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <span className="hidden truncate text-muted-foreground sm:inline">
          {groupLabelFor(activeItem)}
        </span>
        <ChevronRight
          size={12}
          className="hidden shrink-0 text-subtle-foreground sm:block"
          aria-hidden="true"
        />
        <span className="truncate text-sm font-medium text-foreground">{activeItem.label}</span>
      </div>

      <div className="ml-auto flex items-center gap-1.5">
        {groupServer && activeItem.id !== 'groups' && (
          <button type="button" title={groupServer + ' · 切换服务器'} aria-label="切换服务器"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent-soft px-2 text-xs text-accent"
            onClick={() => navigate('/groups')}>
            <Network size={15} /><span className="hidden max-w-32 truncate lg:inline">{groupServer}</span>
          </button>
        )}
        {__DOWNLOADS__ && activeTaskCount > 0 ? (
          <>
            <button
              type="button"
              onClick={() => navigate('/downloads')}
              title={`${parsing} 项解析 · ${downloading} 项下载`}
              className="hidden h-8 items-center gap-2 rounded-md border border-border bg-card px-2 text-xs text-muted-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 sm:inline-flex"
            >
              <LoaderCircle size={13} className="animate-spin text-accent" aria-hidden="true" />
              <span className="tabular-nums text-foreground">{activeTaskCount}</span>
              <span>个任务</span>
              <span className="relative h-1 w-14 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <span className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-accent animate-progress-slide" />
              </span>
            </button>
            <button
              type="button"
              onClick={() => navigate('/downloads')}
              aria-label={`${activeTaskCount} 个后台任务进行中`}
              className="relative inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/55 sm:hidden"
            >
              <LoaderCircle size={16} className="animate-spin text-accent" aria-hidden="true" />
              <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full border border-card bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-foreground">
                {activeTaskCount > 99 ? '99+' : activeTaskCount}
              </span>
            </button>
          </>
        ) : null}

        {__CLIPBOARD__ && onOpenClipboard && (
          <IconButton
            label="快速剪贴板"
            size="sm"
            variant="secondary"
            onClick={onOpenClipboard}
            title="快速剪贴板"
          >
            <Clipboard size={15} aria-hidden="true" />
          </IconButton>
        )}

        <button
          type="button"
          onClick={onOpenCommand}
          aria-label="打开命令面板：搜索文件或跳转"
          className="inline-flex h-8 items-center gap-2 rounded-md border border-border bg-muted/60 px-2 text-xs text-muted-foreground transition-colors outline-none hover:border-border-strong hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <Search size={14} aria-hidden="true" />
          <span className="hidden lg:inline">搜索文件或跳转…</span>
          <span className="ml-1 hidden items-center gap-0.5 lg:inline-flex" aria-hidden="true">
            <kbd>{modKey}</kbd>
            <kbd>K</kbd>
          </span>
        </button>

        <ThemeMenu />
      </div>
    </header>
  );
}
