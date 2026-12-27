import { useEffect, useState } from 'react';
import { useNavigate, useOutletContext } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Clipboard,
  Copy,
  Link2,
  FileText,
  LockKeyhole,
  MoreHorizontal,
  Settings2,
  Wifi,
  WifiOff,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  X,
} from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import type { ClipboardItem, SystemInfo } from '../../../lib/types';
import {
  cn,
  copyText,
  extractShareUrls,
  formatRelative,
  readClipboardText,
} from '../../../lib/utils';
import { useDebouncedValue } from '../../../hooks/useNow';
import { ClipboardPagination, useClipboardHistory } from './ClipboardPagination';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import { Switch } from '../../../components/ui/switch';
import { Textarea } from '../../../components/ui/textarea';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { Skeleton } from '../../../components/ui/skeleton';

function previewText(text: string, max = 72): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

export default function ClipboardPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = useState('');
  const [draft, setDraft] = useState('');
  const [shareDraft, setShareDraft] = useState(true);
  const [limit, setLimit] = useState(20);
  const [composing, setComposing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [settingBusy, setSettingBusy] = useState(false);
  const system = useOutletContext<SystemInfo>();
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const debouncedQ = useDebouncedValue(searchInput.trim(), 240);

  const { query: listQ, page, pages, goTo } = useClipboardHistory('list', debouncedQ, limit);
  const localAccess = system.localAccess;
  const state = useQuery({
    queryKey: ['clipboard', 'settings'],
    queryFn: api.clipboard.state,
    enabled: localAccess,
    staleTime: 1500,
  });
  const data = listQ.data;
  const settings = localAccess ? (state.data?.settings ?? data?.settings) : data?.settings;
  const sharingEnabled = settings?.sharingEnabled ?? false;
  const remoteDisabled = !localAccess && !!data && !sharingEnabled;
  const items = data?.items ?? [];

  useEffect(() => {
    if (remoteDisabled) {
      setSelectedId(null);
      setComposing(false);
      setDraft('');
    }
  }, [remoteDisabled]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['clipboard'] });
  };

  const saveText = async (text: string, shared: boolean) => {
    const item = await api.clipboard.create({
      text,
      shared: localAccess ? shared : true,
    });
    invalidate();
    return item;
  };

  const addDraft = async () => {
    if (adding || reading || !settings || remoteDisabled) return;
    if (!draft.trim()) {
      toast.error('请输入要保存的剪贴板内容');
      return;
    }
    setAdding(true);
    try {
      const item = await saveText(draft, share);
      setDraft('');
      setShareDraft(true);
      setComposing(false);
      setSearchInput('');
      goTo(1);
      document.querySelector('main')?.scrollTo({ top: 0 });
      toast.success(item.shared ? '已保存并共享到其他设备' : '已保存到本机');
    } catch (error) {
      toast.error('保存剪贴板内容失败', { description: errorMessage(error) });
    } finally {
      setAdding(false);
    }
  };

  const readLocalClipboard = async () => {
    if (reading || (draft.trim() && !window.confirm('读取剪贴板会替换当前草稿，是否继续？')))
      return;
    setReading(true);
    try {
      const text = await readClipboardText();
      if (!text.trim()) {
        toast.info('本机剪贴板为空', {
          description: '请先复制内容，或在下方输入框手动粘贴后保存。',
        });
        return;
      }
      setDraft(text);
    } catch (error) {
      toast.info('无法直接读取本机剪贴板', {
        description: `${errorMessage(error)}。请在下方输入框手动粘贴后保存。`,
      });
    } finally {
      setReading(false);
    }
  };

  const copyItem = (item: ClipboardItem) => {
    void copyText(item.text).then((ok) => {
      if (ok) toast.success('已复制到剪贴板', { description: previewText(item.text) });
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };

  const parseItem = async (item: ClipboardItem) => {
    const urls = extractShareUrls(item.text);
    if (urls.length === 0) {
      toast.error('这条内容中没有可解析的 http(s) 链接');
      return;
    }
    setBusyId(item.id);
    try {
      await api.parse.enqueue(urls);
      toast.success(`已加入 ${urls.length} 条链接到解析队列`, {
        description: '正在跳转到下载页。',
      });
      void queryClient.invalidateQueries({ queryKey: ['parse'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      navigate('/downloads');
    } catch (error) {
      toast.error('提交解析失败', { description: errorMessage(error) });
    } finally {
      setBusyId(null);
    }
  };

  const patchItem = async (item: ClipboardItem, patch: { pinned?: boolean; shared?: boolean }) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await api.clipboard.update(item.id, patch);
      invalidate();
      if (patch.pinned === true) {
        goTo(1);
        toast.success('已置顶');
      } else if (patch.pinned === false) toast.success('已取消置顶');
      else if (patch.shared === true) toast.success('已共享给其他设备');
      else if (patch.shared === false) toast.success('已取消共享');
    } catch (error) {
      toast.error('更新剪贴板条目失败', { description: errorMessage(error) });
    } finally {
      setBusyId(null);
    }
  };

  const removeItem = async (item: ClipboardItem) => {
    if (busyId || !window.confirm('确定删除这条剪贴板记录吗？')) return;
    setBusyId(item.id);
    try {
      await api.clipboard.remove(item.id);
      invalidate();
      toast.success('已删除剪贴板条目');
    } catch (error) {
      toast.error('删除失败', { description: errorMessage(error) });
    } finally {
      setBusyId(null);
    }
  };

  const clearAll = async () => {
    if (clearing) return;
    if (!window.confirm('将清空所有页的剪贴板历史，包括置顶记录，且无法恢复。确定清空吗？')) return;
    setClearing(true);
    try {
      const result = await api.clipboard.clear();
      invalidate();
      toast.success(`已清空 ${result.removed} 条剪贴板记录`);
    } catch (error) {
      toast.error('清空失败', { description: errorMessage(error) });
    } finally {
      setClearing(false);
    }
  };

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['clipboard'] });
  };

  const selected = items.find((item) => item.id === selectedId);
  const canParse = __DOWNLOADS__ && system.permissions?.downloads !== false;
  const paged = (target: number) => {
    goTo(target);
    document.querySelector('main')?.scrollTo({ top: 0 });
  };

  const toggleSharing = async (checked: boolean) => {
    if (!localAccess || settingBusy) return;
    setSettingBusy(true);
    try {
      const saved = await api.clipboard.updateSettings({ sharingEnabled: checked });
      queryClient.setQueryData(['clipboard', 'settings'], saved);
      invalidate();
      toast.success(checked ? '已开启网络共享' : '已关闭网络共享');
    } catch (error) {
      toast.error('无法更新共享设置', { description: errorMessage(error) });
    } finally {
      setSettingBusy(false);
    }
  };

  const share = sharingEnabled && (!localAccess || shareDraft);
  return (
    <div className="mx-auto max-w-5xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold tracking-tight">剪贴板</h1>
        <div className="flex items-center gap-1.5">
          <Button
            variant="primary"
            className="h-10 sm:h-9"
            disabled={remoteDisabled || !settings}
            onClick={() => setComposing(true)}
          >
            <Plus size={16} aria-hidden="true" />
            新增
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton label="剪贴板菜单" variant="secondary" className="size-10 sm:size-9">
                <MoreHorizontal size={18} aria-hidden="true" />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-44 [&_[role=menuitem]]:min-h-11 sm:[&_[role=menuitem]]:min-h-9"
            >
              <DropdownMenuItem onSelect={refresh}>
                <RefreshCw size={16} />
                刷新历史
              </DropdownMenuItem>
              {localAccess && (
                <>
                  <DropdownMenuItem onSelect={() => navigate('/settings#clipboard')}>
                    <Settings2 size={16} />
                    剪贴板设置
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger focus:text-danger"
                    disabled={clearing}
                    onSelect={() => void clearAll()}
                  >
                    <Trash2 size={16} />
                    清空全部历史
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5">
        {sharingEnabled ? (
          <Wifi className="shrink-0 text-accent" size={18} aria-hidden="true" />
        ) : (
          <WifiOff className="shrink-0 text-muted-foreground" size={18} aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{localAccess ? '网络共享' : '共享剪贴板'}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {!settings
              ? '正在读取共享状态…'
              : localAccess
                ? sharingEnabled
                  ? settings.shareCaptures
                    ? '已授权设备可查看共享内容，包括新自动采集的文本。'
                    : '手动保存默认共享，自动记录仅本机可见。'
                  : '仅本机可见。重新开启后，已共享的记录会恢复可见。'
                : sharingEnabled
                  ? '仅显示共享记录，新内容会发送给已授权设备。'
                  : '主机已暂停网络共享。'}
          </p>
        </div>
        {localAccess && (
          <Switch
            aria-label="网络共享"
            checked={sharingEnabled}
            disabled={!settings || settingBusy || adding}
            onCheckedChange={toggleSharing}
          />
        )}
      </div>

      {remoteDisabled ? (
        <Card>
          <EmptyState
            icon={<WifiOff size={24} />}
            title="主机未开启共享剪贴板"
            description="请在主机的剪贴板页面开启网络共享。"
          />
        </Card>
      ) : (
        <Card>
          <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-x-3 rounded-t-lg border-b border-border bg-card px-3 pb-0 pt-2.5 sm:py-2.5">
            <div className="relative w-full min-w-0 sm:w-auto sm:max-w-sm sm:flex-1">
              <Search
                size={15}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="搜索文字或链接"
                aria-label="搜索剪贴板"
                spellCheck={false}
                className="h-10 pl-9 pr-10 text-base sm:h-9 sm:text-sm"
              />
              {searchInput && (
                <IconButton
                  label="清空搜索"
                  className="absolute right-1 top-1/2 -translate-y-1/2"
                  onClick={() => setSearchInput('')}
                >
                  <X size={15} aria-hidden="true" />
                </IconButton>
              )}
            </div>
            <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 sm:w-auto sm:gap-x-3">
              <div className="flex min-h-10 items-center gap-2 text-xs text-muted-foreground">
                <span className="tabular-nums" role="status">
                  {data
                    ? `${debouncedQ ? '匹配' : '共'} ${data.total} 条`
                    : listQ.isError
                      ? '加载失败'
                      : '读取中…'}
                </span>
                <select
                  className="h-9 cursor-pointer rounded-md bg-card text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  value={limit}
                  aria-label="每页条数"
                  onChange={(event) => {
                    setLimit(Number(event.target.value));
                    paged(1);
                  }}
                >
                  {[10, 20, 50].map((n) => (
                    <option key={n} value={n}>
                      {n} 条/页
                    </option>
                  ))}
                </select>
              </div>
              {pages > 1 && <ClipboardPagination page={page} pages={pages} onPage={paged} />}
            </div>
          </div>
          {listQ.isPending ? (
            <div className="space-y-2 p-3" role="status" aria-label="正在加载剪贴板">
              {Array.from({ length: 4 }, (_, index) => (
                <Skeleton key={index} className="h-20 rounded-md" />
              ))}
            </div>
          ) : listQ.isError ? (
            <ErrorState message={errorMessage(listQ.error)} onRetry={() => void listQ.refetch()} />
          ) : items.length === 0 ? (
            <EmptyState
              icon={<Clipboard size={24} />}
              title={debouncedQ ? '没有匹配的记录' : '还没有剪贴板记录'}
              description={
                debouncedQ ? '换个关键词，或清空搜索查看全部记录。' : '点击「新增」保存文字或链接。'
              }
              action={
                debouncedQ ? (
                  <Button size="sm" onClick={() => setSearchInput('')}>
                    清空搜索
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="divide-y divide-border">
              {items.map((item) => (
                <article
                  key={item.id}
                  className="flex min-w-0 items-start gap-1.5 px-3 py-3 transition-colors hover:bg-muted/40 sm:gap-4 sm:px-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      {item.pinned && (
                        <span className="inline-flex items-center gap-1 text-warning">
                          <Pin size={12} />
                          置顶
                        </span>
                      )}
                      {item.kind === 'link' && (
                        <span className="inline-flex items-center gap-1 text-accent">
                          <Link2 size={13} />
                          链接
                        </span>
                      )}
                      <span
                        className={cn(
                          'inline-flex items-center gap-1',
                          item.shared && sharingEnabled && 'text-accent',
                        )}
                      >
                        {item.shared ? <Share2 size={12} /> : <LockKeyhole size={12} />}
                        {item.shared ? (sharingEnabled ? '共享' : '共享已暂停') : '仅本机'}
                      </span>
                      <span className="max-w-28 truncate" title={item.sourceName}>
                        {item.sourceName}
                      </span>
                      <span>{formatRelative(item.updatedAt)}</span>
                    </div>
                    <button
                      className="mt-1.5 block w-full rounded-sm text-left text-sm leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      title="查看完整内容"
                      onClick={() => setSelectedId(item.id)}
                    >
                      <span className="line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {item.text}
                      </span>
                    </button>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      size="sm"
                      variant="soft"
                      aria-label="复制"
                      className="size-10 px-0 sm:h-9 sm:w-auto sm:px-3"
                      onClick={() => copyItem(item)}
                      title="复制完整内容"
                    >
                      <Copy size={16} aria-hidden="true" />
                      <span className="hidden sm:inline">复制</span>
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          label="更多操作"
                          className="size-10 sm:size-9"
                          disabled={busyId === item.id}
                        >
                          <MoreHorizontal size={18} />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        className="min-w-44 [&_[role=menuitem]]:min-h-11 sm:[&_[role=menuitem]]:min-h-9"
                      >
                        <DropdownMenuItem onSelect={() => setSelectedId(item.id)}>
                          <FileText size={16} />
                          查看全文
                        </DropdownMenuItem>
                        {canParse && extractShareUrls(item.text).length > 0 && (
                          <DropdownMenuItem
                            disabled={!!busyId}
                            onSelect={() => void parseItem(item)}
                          >
                            <Link2 size={16} />
                            解析链接
                          </DropdownMenuItem>
                        )}
                        {localAccess && (
                          <>
                            <DropdownMenuItem
                              disabled={!!busyId}
                              onSelect={() => void patchItem(item, { pinned: !item.pinned })}
                            >
                              {item.pinned ? <PinOff size={16} /> : <Pin size={16} />}
                              {item.pinned ? '取消置顶' : '置顶'}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!!busyId || (!sharingEnabled && !item.shared)}
                              onSelect={() => void patchItem(item, { shared: !item.shared })}
                            >
                              <Share2 size={16} />
                              {item.shared ? '取消共享' : '共享给其他设备'}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              className="text-danger focus:text-danger"
                              disabled={!!busyId}
                              onSelect={() => void removeItem(item)}
                            >
                              <Trash2 size={16} />
                              删除记录
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </article>
              ))}
              {pages > 1 && (
                <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                  <span className="text-xs text-muted-foreground">共 {data?.total} 条</span>
                  <ClipboardPagination page={page} pages={pages} onPage={paged} />
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      <Dialog
        open={composing && !remoteDisabled}
        onOpenChange={(open) => {
          if (!adding) setComposing(open);
        }}
      >
        <DialogContent size="md" className="pb-[env(safe-area-inset-bottom)]">
          <DialogHeader>
            <div>
              <DialogTitle>新增剪贴板记录</DialogTitle>
              <DialogDescription className="mt-1 text-xs">
                {share ? '保存后，拥有剪贴板权限的设备可见。' : '保存后仅本机可见。'}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              disabled={adding || reading}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void addDraft();
                }
              }}
              placeholder="输入或粘贴文字、链接…"
              aria-label="添加剪贴板内容"
              spellCheck={false}
              rows={5}
              className="max-h-[34dvh] min-h-28 text-base sm:text-sm"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={reading}
                disabled={adding}
                onClick={() => void readLocalClipboard()}
              >
                {!reading && <Clipboard size={14} />}读取剪贴板
              </Button>
              {localAccess && (
                <label className="flex items-center gap-2 text-xs">
                  <Switch
                    checked={share}
                    disabled={!sharingEnabled || adding}
                    onCheckedChange={setShareDraft}
                    aria-label="同时共享给其他设备"
                  />
                  {sharingEnabled ? '共享给其他设备' : '网络共享已关闭'}
                </label>
              )}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={adding} onClick={() => setComposing(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={adding}
              disabled={!draft.trim() || reading || !settings}
              onClick={() => void addDraft()}
            >
              {share ? '保存并共享' : '仅保存到本机'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!selected && !remoteDisabled && !listQ.isError}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
      >
        <DialogContent size="lg" className="pb-[env(safe-area-inset-bottom)]">
          <DialogHeader>
            <div className="min-w-0">
              <DialogTitle>完整内容</DialogTitle>
              <DialogDescription className="mt-1 truncate text-xs">
                {selected?.sourceName} · {selected && formatRelative(selected.updatedAt)}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed [overflow-wrap:anywhere]">
              {selected?.text}
            </pre>
          </DialogBody>
          <DialogFooter>
            <Button variant="primary" onClick={() => selected && copyItem(selected)}>
              <Copy size={15} />
              复制全文
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
