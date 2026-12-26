import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Clipboard,
  Copy,
  Link2,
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
import type { ClipboardItem } from '../../../lib/types';
import {
  copyText,
  extractShareUrls,
  formatRelative,
  readClipboardText,
} from '../../../lib/utils';
import { useDebouncedValue } from '../../../hooks/useNow';
import { PageHeader } from '../../../components/ui/page-header';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import { Switch } from '../../../components/ui/switch';
import { Textarea } from '../../../components/ui/textarea';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { Skeleton } from '../../../components/ui/skeleton';
import { StatusPill } from '../../../components/ui/status-pill';

function previewText(text: string, max = 72): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

export default function ClipboardPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = useState('');
  const [draft, setDraft] = useState('');
  const [shareDraft, setShareDraft] = useState(false);
  const [reading, setReading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const debouncedQ = useDebouncedValue(searchInput.trim(), 240);

  const listQ = useQuery({
    queryKey: ['clipboard', 'list', debouncedQ],
    queryFn: () => api.clipboard.list({ q: debouncedQ || undefined, limit: 200 }),
    refetchInterval: 10_000,
    staleTime: 1500,
  });

  const data = listQ.data;
  const items = data?.items ?? [];
  const settings = data?.settings;
  const localAccess = data?.localAccess ?? true;
  const sharingEnabled = settings?.sharingEnabled ?? false;
  const remoteDisabled = !localAccess && !sharingEnabled;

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
    if (adding) return;
    if (!draft.trim()) {
      toast.error('请输入要保存的剪贴板内容');
      return;
    }
    setAdding(true);
    try {
      await saveText(draft, localAccess ? shareDraft : true);
      setDraft('');
      setShareDraft(false);
      toast.success(localAccess && shareDraft ? '已保存并共享到其他设备' : '已保存到剪贴板历史');
    } catch (error) {
      toast.error('保存剪贴板内容失败', { description: errorMessage(error) });
    } finally {
      setAdding(false);
    }
  };

  const readLocalClipboard = async () => {
    if (reading) return;
    setReading(true);
    try {
      const text = await readClipboardText();
      if (!text.trim()) {
        toast.info('本机剪贴板为空', { description: '请先复制内容，或在下方输入框手动粘贴后保存。' });
        return;
      }
      await saveText(text, false);
      toast.success('已保存本机剪贴板内容', { description: previewText(text) });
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
      if (patch.pinned === true) toast.success('已置顶');
      else if (patch.pinned === false) toast.success('已取消置顶');
      else if (patch.shared === true) toast.success('已共享给其他设备');
      else if (patch.shared === false) toast.success('已取消共享');
    } catch (error) {
      toast.error('更新剪贴板条目失败', { description: errorMessage(error) });
    } finally {
      setBusyId(null);
    }
  };

  const removeItem = async (item: ClipboardItem) => {
    if (busyId) return;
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
    if (!window.confirm('确定清空全部剪贴板历史？此操作不可恢复。')) return;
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

  const itemViews = useMemo(
    () =>
      items.map((item) => {
        const hasLinks = extractShareUrls(item.text).length > 0;
        return { item, hasLinks };
      }),
    [items],
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="剪贴板"
        description={
          localAccess
            ? '自动记录本机复制内容（默认仅保存在本机）；标记为共享的条目可被其他授权设备查看。'
            : sharingEnabled
              ? '共享剪贴板 · 当前设备仅可查看与提交共享内容。'
              : '共享剪贴板 · 主机尚未开启共享，当前设备无法访问。'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={reading}
              disabled={remoteDisabled}
              onClick={() => void readLocalClipboard()}
            >
              {!reading ? <Clipboard size={14} aria-hidden="true" /> : null}
              保存本机剪贴板
            </Button>
            <Button variant="secondary" size="sm" onClick={refresh} loading={listQ.isFetching}>
              {!listQ.isFetching ? <RefreshCw size={14} aria-hidden="true" /> : null}
              刷新
            </Button>
          </div>
        }
      />

      {remoteDisabled ? (
        <Card>
          <EmptyState
            icon={<Clipboard size={24} aria-hidden="true" />}
            title="主机未开启共享剪贴板"
            description="请在主机 Meridian 的「设置与系统 → 共享与访问 → 剪贴板」中开启共享开关，或直接在主机上操作剪贴板历史。"
          />
        </Card>
      ) : (
        <>
          <Card>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
              <div className="relative w-full min-w-0 sm:w-auto sm:max-w-sm sm:flex-1">
                <Search
                  size={14}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="搜索剪贴板内容…"
                  aria-label="搜索剪贴板"
                  spellCheck={false}
                  className="h-8 pl-8 pr-8 text-xs"
                />
                {searchInput ? (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    className="absolute right-2 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => setSearchInput('')}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              {!listQ.isPending && !listQ.isError ? (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {debouncedQ ? `搜索到 ${items.length} 条` : `共 ${data?.total ?? 0} 条`}
                </span>
              ) : null}
              {localAccess ? (
                <Button
                  variant="ghost"
                  size="sm"
                  loading={clearing}
                  disabled={clearing || items.length === 0}
                  onClick={() => void clearAll()}
                  className="sm:ml-auto"
                >
                  {!clearing ? <Trash2 size={13} aria-hidden="true" /> : null}
                  清空历史
                </Button>
              ) : null}
            </div>

            <div className="space-y-2.5 p-3">
              <Textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void addDraft();
                  }
                }}
                placeholder="粘贴或输入要保存的文本 / 链接（Ctrl/⌘ + Enter 快速保存）…"
                aria-label="添加剪贴板内容"
                spellCheck={false}
                rows={3}
                className="min-h-[72px] text-xs"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                {localAccess ? (
                  <label className="inline-flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Switch
                      checked={shareDraft}
                      disabled={!sharingEnabled || Boolean(adding)}
                      onCheckedChange={setShareDraft}
                      aria-label="同时共享给其他设备"
                    />
                    <span>
                      同时共享给其他设备
                      {!sharingEnabled ? '（需先在设置中开启共享）' : ''}
                    </span>
                  </label>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    提交的内容会进入共享剪贴板，供其他授权设备查看。
                  </span>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  loading={adding}
                  disabled={!draft.trim()}
                  onClick={() => void addDraft()}
                >
                  {!adding ? <Plus size={13} aria-hidden="true" /> : null}
                  保存
                </Button>
              </div>
            </div>
          </Card>

          {listQ.isPending ? (
            <div className="space-y-2" role="status" aria-label="正在加载剪贴板">
              {Array.from({ length: 4 }).map((_, index) => (
                <Skeleton key={index} className="h-24 w-full rounded-lg" />
              ))}
            </div>
          ) : listQ.isError ? (
            <Card>
              <ErrorState
                message={errorMessage(listQ.error)}
                onRetry={() => void listQ.refetch()}
              />
            </Card>
          ) : itemViews.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Clipboard size={24} aria-hidden="true" />}
                title={debouncedQ ? '没有匹配的剪贴板内容' : '剪贴板历史还是空的'}
                description={
                  debouncedQ
                    ? '换一个关键词再试，或清除搜索查看全部记录。'
                    : localAccess
                      ? '复制任意文本或链接后会自动记录；也可以点击右上角「保存本机剪贴板」或手动粘贴保存。'
                      : '主机尚未共享任何剪贴板内容。'
                }
                action={
                  debouncedQ ? (
                    <Button variant="secondary" size="sm" onClick={() => setSearchInput('')}>
                      清除搜索
                    </Button>
                  ) : undefined
                }
              />
            </Card>
          ) : (
            <div className="space-y-2">
              {itemViews.map(({ item, hasLinks }) => (
                <Card key={item.id} className="overflow-hidden">
                  <div className="flex flex-wrap items-start justify-between gap-2 px-3 pt-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <StatusPill tone={item.kind === 'link' ? 'info' : 'neutral'}>
                        {item.kind === 'link' ? (
                          <Link2 size={11} aria-hidden="true" />
                        ) : null}
                        {item.kind === 'link' ? '链接' : '文本'}
                      </StatusPill>
                      {item.shared ? (
                        <StatusPill tone="violet">
                          <Share2 size={11} aria-hidden="true" />
                          共享
                        </StatusPill>
                      ) : null}
                      {item.pinned ? (
                        <StatusPill tone="warning">
                          <Pin size={11} aria-hidden="true" />
                          置顶
                        </StatusPill>
                      ) : null}
                      <span className="truncate text-[11px] text-muted-foreground">
                        {item.sourceName}
                      </span>
                      <span aria-hidden="true" className="text-[11px] text-subtle-foreground">
                        ·
                      </span>
                      <span className="text-[11px] tabular-nums text-muted-foreground">
                        {formatRelative(item.updatedAt)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => copyItem(item)}
                        title="复制完整内容到本机剪贴板"
                      >
                        <Copy size={13} aria-hidden="true" />
                        复制
                      </Button>
                      {hasLinks ? (
                        <Button
                          variant="soft"
                          size="sm"
                          loading={busyId === item.id}
                          disabled={busyId !== null && busyId !== item.id}
                          onClick={() => void parseItem(item)}
                          title="提取其中的链接并加入解析队列"
                        >
                          {busyId !== item.id ? <Link2 size={13} aria-hidden="true" /> : null}
                          解析链接
                        </Button>
                      ) : null}
                      {localAccess ? (
                        <>
                          <IconButton
                            label={item.pinned ? '取消置顶' : '置顶'}
                            size="sm"
                            variant={item.pinned ? 'secondary' : 'ghost'}
                            disabled={busyId !== null}
                            onClick={() => void patchItem(item, { pinned: !item.pinned })}
                          >
                            {item.pinned ? (
                              <PinOff size={14} aria-hidden="true" />
                            ) : (
                              <Pin size={14} aria-hidden="true" />
                            )}
                          </IconButton>
                          <IconButton
                            label={item.shared ? '取消共享给其他设备' : '共享给其他设备'}
                            size="sm"
                            variant={item.shared ? 'secondary' : 'ghost'}
                            disabled={busyId !== null || (!sharingEnabled && !item.shared)}
                            onClick={() => void patchItem(item, { shared: !item.shared })}
                          >
                            <Share2 size={14} aria-hidden="true" />
                          </IconButton>
                          <IconButton
                            label="删除剪贴板条目"
                            size="sm"
                            disabled={busyId !== null}
                            onClick={() => void removeItem(item)}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </IconButton>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <pre className="m-3 mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-2.5 font-mono text-xs leading-relaxed text-foreground">
                    {item.text}
                  </pre>
                </Card>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
