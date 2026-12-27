import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Folder,
  FolderOpen,
  HardDrive,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';
import { Card } from '../../../components/ui/card';
import { IconButton } from '../../../components/ui/icon-button';
import type { SystemInfo } from '../../../lib/types';
import { cn } from '../../../lib/utils';
import { tabPath } from './fileTabs';
import type { useFileTabs } from './useFileTabs';

interface FileTabBarProps {
  tabs: ReturnType<typeof useFileTabs>;
  system: SystemInfo;
}

function describePath(path: string, system: SystemInfo) {
  if (path === '@locations') return '位置';
  const root = system.shareRootName || '共享空间';
  if (!path) return root;
  if (path.startsWith('@root/')) {
    const [, id, ...segments] = path.split('/');
    const name = system.remoteRoots.find((item) => item.id === id)?.name ?? '共享目录';
    return [name, ...segments].join('/');
  }
  if (path.startsWith('/') || /^[a-z]:\//i.test(path)) return path;
  return root + '/' + path;
}

function FileTabBar({ tabs, system }: FileTabBarProps) {
  const strip = useRef<HTMLDivElement>(null);
  const labels = tabs.items.map((tab) => {
    const path = tabPath(tab);
    const full = describePath(path, system);
    const name = full.split('/').pop() || full;
    const search = new URLSearchParams(tab.query).get('q');
    return {
      ...tab,
      path,
      full,
      name,
      search,
      title: search ? `${full} · 搜索「${search}」` : full,
    };
  });

  const firstPath = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const tab of labels) {
    if (firstPath.has(tab.name) && firstPath.get(tab.name) !== tab.full) ambiguous.add(tab.name);
    else firstPath.set(tab.name, tab.full);
  }

  useLayoutEffect(() => {
    const list = strip.current;
    const tab = list?.querySelector<HTMLElement>('[aria-selected=true]')?.parentElement;
    if (!list || !tab) return;
    const rect = tab.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (rect.left < bounds.left) list.scrollLeft += rect.left - bounds.left;
    if (rect.right > bounds.right) list.scrollLeft += rect.right - bounds.right;
  }, [tabs.active.id, tabs.active.query, tabs.items.length]);

  const focusTab = (id: number) => {
    strip.current
      ?.querySelector<HTMLButtonElement>(`[data-file-tab="${id}"]`)
      ?.focus({ preventScroll: true });
  };
  const close = (index: number) => {
    if (labels.length <= 1) return;
    if (tabs.active.id === labels[index].id) focusTab((labels[index + 1] ?? labels[index - 1]).id);
    tabs.close(labels[index].id);
  };
  const onKey = (event: KeyboardEvent, index: number) => {
    let position = index;
    switch (event.key) {
      case 'ArrowRight':
        position = (index + 1) % labels.length;
        break;
      case 'ArrowLeft':
        position = (index + labels.length - 1) % labels.length;
        break;
      case 'Home':
        position = 0;
        break;
      case 'End':
        position = labels.length - 1;
        break;
      case 'Delete':
        event.preventDefault();
        close(index);
        return;
      default:
        return;
    }
    event.preventDefault();
    const next = labels[position].id;
    focusTab(next);
    tabs.select(next);
  };

  return (
    <div className="file-tabs sticky top-0 z-20 flex min-w-0 items-center rounded-t-lg border border-b-0 border-border bg-muted px-1.5 pt-1.5">
      <div
        ref={strip}
        role="tablist"
        aria-label="文件标签页"
        className="flex min-w-0 items-end gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {labels.map((tab, index) => {
          const selected = tab.id === tabs.active.id;
          const Icon = tab.search
            ? Search
            : tab.path === '@locations'
              ? HardDrive
              : selected
                ? FolderOpen
                : Folder;
          const duplicate = ambiguous.has(tab.name);
          const title = duplicate ? tab.full.split('/').slice(-2).join('/') : tab.name;
          return (
            <div
              key={tab.id}
              className={cn(
                'group flex h-9 max-w-[12rem] shrink-0 items-center gap-1 rounded-t-md border border-b-0 pr-1',
                selected
                  ? 'border-border bg-card text-accent shadow-[inset_0_2px_var(--accent)]'
                  : 'border-transparent text-muted-foreground hover:bg-card/70 hover:text-foreground',
              )}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  close(index);
                }
              }}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="files-panel"
                data-file-tab={tab.id}
                id={`file-tab-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                title={tab.title}
                onKeyDown={(event) => onKey(event, index)}
                onClick={() => tabs.select(tab.id)}
                className="flex h-full min-w-0 items-center gap-1.5 rounded-md px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
              >
                <Icon size={14} className="shrink-0" aria-hidden="true" />
                <span className={cn('truncate', selected && 'font-medium')}>{title}</span>
              </button>
              {labels.length > 1 && (
                <button
                  type="button"
                  aria-label={`关闭标签页 ${tab.title}`}
                  tabIndex={selected ? 0 : -1}
                  title="关闭标签页"
                  onClick={() => close(index)}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <IconButton
        label="新建标签页"
        className="mb-1 ml-1"
        size="sm"
        onClick={() => tabs.open('@locations')}
      >
        <Plus size={16} aria-hidden="true" />
      </IconButton>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton label="管理文件标签页" className="mb-1 ml-auto" size="sm">
            <ChevronDown size={16} aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 max-w-[90vw]">
          <DropdownMenuItem onSelect={tabs.duplicate}>
            <Copy size={14} />
            复制当前标签页
          </DropdownMenuItem>
          <DropdownMenuItem disabled={labels.length === 1} onSelect={tabs.closeOthers}>
            <X size={14} />
            关闭其他标签页
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <div className="max-h-[40vh] overflow-y-auto">
            {labels.map((tab) => (
              <DropdownMenuItem
                key={tab.id}
                onSelect={() => tabs.select(tab.id)}
                className="text-xs"
              >
                {tab.id === tabs.active.id ? <Check size={14} /> : <Folder size={14} />}
                <span className="break-all">{tab.title}</span>
              </DropdownMenuItem>
            ))}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function FileTabPanel({
  tabs,
  system,
  children,
}: FileTabBarProps & { children: ReactNode }) {
  return (
    <div>
      <FileTabBar tabs={tabs} system={system} />
      <Card
        id="files-panel"
        role="tabpanel"
        aria-labelledby={`file-tab-${tabs.active.id}`}
        className="overflow-hidden rounded-t-none"
      >
        {children}
      </Card>
    </div>
  );
}
