import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowRight, Clipboard, Copy, Link2, Search, Share2 } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import type { ClipboardItem } from '../../../lib/types';
import { copyText, extractShareUrls, formatRelative } from '../../../lib/utils';
import { useDebouncedValue } from '../../../hooks/useNow';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import { Input } from '../../../components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { Skeleton } from '../../../components/ui/skeleton';
import { StatusPill } from '../../../components/ui/status-pill';

export function QuickClipboardDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const debouncedQ = useDebouncedValue(query.trim(), 180);

  useEffect(() => {
    if (open) {
      setQuery('');
      void queryClient.invalidateQueries({ queryKey: ['clipboard'] });
    }
  }, [open, queryClient]);

  const listQ = useQuery({
    queryKey: ['clipboard', 'quick', debouncedQ],
    queryFn: () => api.clipboard.list({ q: debouncedQ || undefined, limit: 40 }),
    enabled: open,
    staleTime: 1200,
  });

  const items = listQ.data?.items ?? [];
  const sharingEnabled = listQ.data?.settings.sharingEnabled ?? false;
  const localAccess = listQ.data?.localAccess ?? true;
  const remoteDisabled = !localAccess && !sharingEnabled;

  const copyItem = (item: ClipboardItem) => {
    void copyText(item.text).then((ok) => {
      if (ok) {
        toast.success('已复制到剪贴板', {
          description: item.text.replace(/\s+/g, ' ').slice(0, 72),
        });
        onOpenChange(false);
      } else {
        toast.error('复制失败，请检查浏览器剪贴板权限');
      }
    });
  };

  const parseItem = async (item: ClipboardItem) => {
    const urls = extractShareUrls(item.text);
    if (urls.length === 0) return;
    try {
      await api.parse.enqueue(urls);
      toast.success(`已加入 ${urls.length} 条链接到解析队列`);
      void queryClient.invalidateQueries({ queryKey: ['parse'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      onOpenChange(false);
      navigate('/downloads');
    } catch (error) {
      toast.error('提交解析失败', { description: errorMessage(error) });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" aria-label="快速剪贴板" className="sm:max-h-[82dvh]">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
              <Clipboard size={14} aria-hidden="true" />
            </span>
            <div>
              <DialogTitle className="text-sm font-semibold">快速剪贴板</DialogTitle>
              <DialogDescription className="mt-0.5 text-[11px]">
                点击条目复制到本机剪贴板；含链接的条目可直接送入解析队列。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="border-b border-border px-4 py-2.5">
          <div className="relative">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
              aria-hidden="true"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索剪贴板内容…"
              aria-label="搜索剪贴板"
              spellCheck={false}
              autoFocus
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {remoteDisabled ? (
            <EmptyState
              icon={<Clipboard size={22} aria-hidden="true" />}
              title="主机未开启共享剪贴板"
              description="请在主机设置中开启共享剪贴板后再使用。"
            />
          ) : listQ.isPending ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }).map((_, index) => (
                <Skeleton key={index} className="h-14 w-full rounded-md" />
              ))}
            </div>
          ) : listQ.isError ? (
            <ErrorState
              message={errorMessage(listQ.error)}
              onRetry={() => void listQ.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState
              icon={<Clipboard size={22} aria-hidden="true" />}
              title={debouncedQ ? '没有匹配的剪贴板内容' : '剪贴板历史还是空的'}
              description={
                debouncedQ
                  ? '换一个关键词再试。'
                  : localAccess
                    ? '复制文本或链接后会自动记录在本机剪贴板历史中。'
                    : '主机尚未共享任何剪贴板内容。'
              }
            />
          ) : (
            <div className="space-y-1.5">
              {items.map((item) => {
                const hasLinks = extractShareUrls(item.text).length > 0;
                return (
                  <div
                    key={item.id}
                    className="flex items-start gap-2 rounded-md border border-border bg-card p-2.5 transition-colors hover:border-border-strong hover:bg-muted/40"
                  >
                    <button
                      type="button"
                      onClick={() => copyItem(item)}
                      className="min-w-0 flex-1 text-left outline-none"
                      title="点击复制完整内容"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        {item.kind === 'link' ? (
                          <StatusPill tone="info">
                            <Link2 size={10} aria-hidden="true" />
                            链接
                          </StatusPill>
                        ) : null}
                        {item.shared ? (
                          <StatusPill tone="violet">
                            <Share2 size={10} aria-hidden="true" />
                            共享
                          </StatusPill>
                        ) : null}
                        <span>{item.sourceName}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatRelative(item.updatedAt)}</span>
                      </div>
                      <div className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-xs text-foreground">
                        {item.text}
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {hasLinks ? (
                        <IconButton
                          label="解析此链接"
                          size="sm"
                          variant="soft"
                          onClick={() => void parseItem(item)}
                        >
                          <Link2 size={14} aria-hidden="true" />
                        </IconButton>
                      ) : null}
                      <IconButton
                        label="复制到剪贴板"
                        size="sm"
                        onClick={() => copyItem(item)}
                      >
                        <Copy size={14} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5">
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {listQ.data
              ? debouncedQ
                ? `搜索到 ${items.length} 条`
                : `共 ${listQ.data.total} 条`
              : ''}
          </span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              onOpenChange(false);
              navigate('/clipboard');
            }}
          >
            打开剪贴板页面
            <ArrowRight size={13} aria-hidden="true" />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
