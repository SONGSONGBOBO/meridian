import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Copy,
  Database,
  Download,
  FileText,
  Folder,
  Moon,
  Sun,
} from 'lucide-react';
import { api } from '../../lib/api';
import { isDesktop } from '../../lib/runtime';
import { parentRel } from '../../lib/files';
import { usePreferences } from '../../lib/store';
import { useResolvedTheme } from '../../hooks/useTheme';
import { useDebouncedValue } from '../../hooks/useNow';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { copyText, formatBytes } from '../../lib/utils';
import type { FileEntry, SystemInfo, NetworkShareState } from '../../lib/types';
import {
  Command,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../../components/ui/command';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { Spinner } from '../../components/ui/spinner';
import { primaryNav, settingsSectionsFor, visionVisible } from '../registry';
import { useOpenVideo, videoItemFromFileEntry } from '../../modules/videos/navigation';
import { useFileSearchEngine } from '../../modules/file-search/useFileSearchEngine';
import { useEffectiveFileSearchEngine } from '../../modules/file-search/useEffectiveFileSearchEngine';
import { SearchResultSummary } from '../../modules/file-search/SearchResultSummary';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  system: SystemInfo;
}

interface PaletteEntry {
  id: string;
  label: string;
  sub: string;
  icon: ReactNode;
  run: () => void;
}

function matchesQuery(query: string, ...fields: (string | undefined)[]): boolean {
  if (!query) return true;
  return fields.some((field) => field?.toLowerCase().includes(query));
}

export function CommandPalette({ open, onOpenChange, system }: CommandPaletteProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const theme = usePreferences((state) => state.theme);
  const setTheme = usePreferences((state) => state.setTheme);
  const resolved = useResolvedTheme(theme);
  const [query, setQuery] = useState('');
  const debounced = useDebouncedValue(query.trim(), 200);
  const [commandNode, setCommandNode] = useState<HTMLDivElement | null>(null);
  const openVideo = useOpenVideo();
  const documentVisible = useDocumentVisible();
  const localAccess = system.localAccess === true;
  const searchVisible = open && documentVisible;
  const preference = useFileSearchEngine({
    workspaceId: system.workspaceId,
    localAccess,
  });
  const effectiveSearch = useEffectiveFileSearchEngine({
    workspaceId: system.workspaceId,
    configured: preference.engine,
    localAccess,
    enabled: searchVisible && preference.ready,
  });
  const useGlobalScope = !(
    localAccess &&
    preference.ready &&
    effectiveSearch.engine === 'directory'
  );

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  // cmdk only writes aria-activedescendant after an explicit arrow-key move;
  // keep it pointing at the visually selected option from the very first render
  // and after every search/filter change for a complete combobox ARIA contract.
  useEffect(() => {
    if (!open || !commandNode) return;
    const root = commandNode;
    const sync = () => {
      const input = root.querySelector<HTMLInputElement>('[cmdk-input]');
      if (!input) return;
      const selected = root.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]');
      const selectedId = selected?.id ?? '';
      if (selectedId) {
        if (input.getAttribute('aria-activedescendant') !== selectedId) {
          input.setAttribute('aria-activedescendant', selectedId);
        }
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'id'],
    });
    return () => observer.disconnect();
  }, [open, commandNode]);

  const searchReady =
    searchVisible &&
    preference.ready &&
    !effectiveSearch.checking &&
    effectiveSearch.engine !== null;
  const searchQueryKey = useMemo(
    () =>
      [
        'files',
        'search',
        'palette',
        debounced,
        effectiveSearch.engine ?? 'blocked',
        useGlobalScope ? 'global' : 'primary',
        system.workspaceId,
      ] as const,
    [debounced, effectiveSearch.engine, system.workspaceId, useGlobalScope],
  );
  const searchQ = useQuery({
    queryKey: searchQueryKey,
    queryFn: ({ signal }) =>
      api.files.search(
        {
          q: debounced,
          limit: 8,
          engine: effectiveSearch.engine ?? undefined,
          ...(useGlobalScope ? { global: true } : {}),
        },
        signal,
      ),
    enabled: searchReady && debounced.length > 0,
    staleTime: 5000,
    retry: false,
  });
  useEffect(() => {
    if (debounced.length > 0 && !searchReady) {
      void queryClient.cancelQueries({ queryKey: searchQueryKey, exact: true });
    }
    return () => {
      void queryClient.cancelQueries({ queryKey: searchQueryKey, exact: true });
    };
  }, [debounced.length, queryClient, searchQueryKey, searchReady]);

  const searchData = searchReady ? searchQ.data : undefined;
  const searchChecking =
    debounced.length > 0 && (!preference.ready || effectiveSearch.checking);
  const searchBlocked =
    debounced.length > 0 &&
    preference.ready &&
    !effectiveSearch.checking &&
    effectiveSearch.engine === null;

  const lanTarget = system.localAccess ? system.server?.lanUrls[0] : location.origin;
  const trimmed = query.trim().toLowerCase();
  const visionEnabled = visionVisible(system);
  const settingsDescription = settingsSectionsFor(system.localAccess === true)
    .map((section) => section.label)
    .join('、');

  const pageEntries = useMemo<PaletteEntry[]>(
    () =>
      primaryNav({ visionEnabled }).filter(item =>
        (item.id !== 'downloads' || system.permissions?.downloads !== false) &&
        (item.id !== 'clipboard' || system.permissions?.clipboard !== false)
      ).filter((item) =>
        matchesQuery(trimmed, item.label, item.shortLabel, item.description, item.to),
      ).map((item) => {
        const Icon = item.icon;
        return {
          id: `nav-${item.id}`,
          label: item.label,
          sub: item.id === 'settings' ? settingsDescription : item.description,
          icon: <Icon size={16} aria-hidden="true" />,
          run: () => navigate(item.to),
        };
      }),
    [settingsDescription, trimmed, navigate, system.permissions, visionEnabled],
  );

  const actionEntries = useMemo<PaletteEntry[]>(() => {
    const actions: (PaletteEntry & { keywords?: string })[] = [
      ...(__DOWNLOADS__ && system.permissions?.downloads !== false ? [{
        id: 'action-go-downloads',
        label: '前往下载',
        sub: '解析链接与管理下载队列',
        icon: <Download size={16} aria-hidden="true" />,
        keywords: 'download xiazai 下载 解析',
        run: () => navigate('/downloads'),
      }] : []),
      {
        id: 'action-toggle-theme',
        label: resolved === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        sub: '快速切换界面外观',
        icon:
          resolved === 'dark' ? (
            <Sun size={16} aria-hidden="true" />
          ) : (
            <Moon size={16} aria-hidden="true" />
          ),
        keywords: `theme zhuti 主题 外观 ${theme}`,
        run: () => setTheme(resolved === 'dark' ? 'light' : 'dark'),
      },
      {
        id: 'action-copy-lan',
        label: '复制局域网地址',
        sub: lanTarget || '打开共享设置查看可用地址',
        icon: <Copy size={16} aria-hidden="true" />,
        keywords: 'lan url copy fuzhi 复制 局域网 地址',
        run: async () => {
          try {
            const address = isDesktop()
              ? (await (await import('@tauri-apps/api/core')).invoke<NetworkShareState>('get_network_share_state')).urls[0]
              : lanTarget;
            if (!address) {
              navigate('/settings#workspace');
              toast.info('未找到可用的局域网地址，请检查共享与网络设置');
            } else if (await copyText(address)) toast.success('已复制局域网地址', {description: address});
            else toast.error('无法复制地址');
          } catch { toast.error('请刷新网络共享状态后重试'); }
        },
      },
    ];
    return actions.filter((action) =>
      matchesQuery(trimmed, action.label, action.sub, action.keywords),
    );
  }, [trimmed, resolved, theme, setTheme, lanTarget, navigate, system.server?.lanUrls, system.permissions]);

  const fileEntries = useMemo<PaletteEntry[]>(() => {
    if (debounced.length === 0) return [];
    return (searchData?.items ?? []).map((entry: FileEntry) => {
      const isVideo = __VIDEOS__ && !entry.isDir && entry.kind === 'video';
      return {
        id: `file-${entry.path}`,
        label: entry.name,
        sub: entry.isDir
          ? `文件夹 · /${entry.path}`
          : `${formatBytes(entry.size)} · /${entry.path}`,
        icon: entry.isDir ? (
          <Folder size={16} className="text-accent" aria-hidden="true" />
        ) : (
          <FileText size={16} className="text-muted-foreground" aria-hidden="true" />
        ),
        run: () => {
          if (entry.isDir) {
            navigate(`/?${new URLSearchParams({ path: entry.path }).toString()}`);
          } else if (isVideo) {
            const item = videoItemFromFileEntry(entry);
            if (item) openVideo(item);
          } else {
            navigate(
              `/?${new URLSearchParams({ path: parentRel(entry.path), preview: entry.path }).toString()}`,
            );
          }
        },
      };
    });
  }, [debounced, searchData, navigate, openVideo]);

  const fallbackEntries = useMemo<PaletteEntry[]>(() => {
    if (!debounced || !preference.ready || !localAccess) return [];
    if (!searchBlocked && searchData?.engine !== 'none') return [];
    const entries: PaletteEntry[] = [];
    if (preference.engine !== 'directory') {
      entries.push({
        id: 'search-use-directory',
        label: '改用目录搜索',
        sub: '只按当前范围查找，不遍历整盘',
        icon: <Folder size={16} className="text-accent" aria-hidden="true" />,
        run: () => preference.setEngine('directory'),
      });
    }
    entries.push({
      id: 'search-open-index-settings',
      label: '打开搜索与索引',
      sub: '配置搜索引擎或建立本机文件索引',
      icon: <Database size={16} className="text-muted-foreground" aria-hidden="true" />,
      run: () => navigate('/settings#file-index'),
    });
    return entries;
  }, [
    debounced,
    localAccess,
    navigate,
    preference,
    searchBlocked,
    searchData?.engine,
  ]);

  const totalEntries =
    pageEntries.length +
    actionEntries.length +
    fileEntries.length +
    fallbackEntries.length;
  const searching =
    debounced.length > 0 &&
    (searchChecking || (searchReady && searchQ.isFetching));
  const hasSearchFeedback =
    debounced.length > 0 &&
    (searchBlocked || Boolean(effectiveSearch.notice) || searchData?.engine === 'none');
  const showEmpty = totalEntries === 0 && !searching && !hasSearchFeedback;
  const resultEngine = searchData?.engine ?? effectiveSearch.engine;
  const fileGroupHeading =
    resultEngine === 'index'
      ? '文件索引'
      : resultEngine === 'everything'
        ? 'Everything（主共享根）'
        : resultEngine === 'directory'
          ? useGlobalScope
            ? '共享空间'
            : '主共享根'
          : '文件搜索';
  const searchingLabel = searchChecking
    ? '正在准备搜索…'
    : effectiveSearch.engine === 'index'
      ? '正在搜索文件索引…'
      : effectiveSearch.engine === 'everything'
        ? '正在搜索 Everything…'
        : '正在搜索共享空间…';

  const choose = (entry: PaletteEntry) => {
    onOpenChange(false);
    entry.run();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="lg"
        showClose={false}
        className="top-3 bottom-auto max-h-[80dvh] sm:top-[16%] sm:translate-y-0"
        aria-label="命令面板"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          搜索文件、跳转页面或执行快捷动作
        </DialogDescription>
        <Command ref={setCommandNode} shouldFilter={false} loop label="命令面板">
          <CommandInput
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder="搜索文件、页面或快捷动作…"
            aria-label="命令面板搜索"
            spellCheck={false}
          />
          <CommandList aria-label="命令结果">
            {debounced.length > 0 ? (
              <div className="px-2 pb-1 pt-2">
                <SearchResultSummary
                  response={searchData}
                  requestedEngine={
                    preference.ready
                      ? (effectiveSearch.engine ?? effectiveSearch.configured)
                      : null
                  }
                  configuredEngine={preference.engine}
                  global={useGlobalScope}
                  system={system}
                  loading={
                    searchChecking ||
                    (searchReady && searchQ.isFetching && !searchData)
                  }
                  notice={searchBlocked ? effectiveSearch.notice : undefined}
                  compact
                />
              </div>
            ) : null}

            {pageEntries.length > 0 ? (
              <CommandGroup heading="导航">
                {pageEntries.map((entry) => (
                  <CommandItem key={entry.id} value={entry.id} onSelect={() => choose(entry)}>
                    <span className="text-muted-foreground">{entry.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{entry.label}</span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {entry.sub}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}

            {actionEntries.length > 0 ? (
              <CommandGroup heading="快捷动作">
                {actionEntries.map((entry) => (
                  <CommandItem key={entry.id} value={entry.id} onSelect={() => choose(entry)}>
                    <span className="text-muted-foreground">{entry.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{entry.label}</span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {entry.sub}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}

            {fileEntries.length > 0 ? (
              <CommandGroup heading={fileGroupHeading}>
                {fileEntries.map((entry) => (
                  <CommandItem key={entry.id} value={entry.id} onSelect={() => choose(entry)}>
                    {entry.icon}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{entry.label}</span>
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">
                        {entry.sub}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}

            {fallbackEntries.length > 0 ? (
              <CommandGroup heading="搜索来源">
                {fallbackEntries.map((entry) => (
                  <CommandItem key={entry.id} value={entry.id} onSelect={() => choose(entry)}>
                    <span className="text-muted-foreground">{entry.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{entry.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {entry.sub}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}

            {searching ? (
              <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                <Spinner size={14} />
                {searchingLabel}
              </div>
            ) : null}

            {showEmpty ? (
              <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                {query.trim() ? (
                  <>没有找到「{query.trim()}」，试试更短的关键词。</>
                ) : (
                  <>输入文件名搜索当前范围，或选择上方页面与快捷动作。</>
                )}
              </div>
            ) : null}
          </CommandList>
          <CommandFooter>
            <span className="inline-flex items-center gap-1">
              <kbd>↑</kbd>
              <kbd>↓</kbd> 选择
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd>Enter</kbd> 打开
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd>Esc</kbd> 关闭
            </span>
          </CommandFooter>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
