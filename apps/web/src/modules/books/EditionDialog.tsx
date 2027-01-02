import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { ErrorState } from '../../components/ui/error-state';
import { errorMessage } from '../../lib/http';
import { books, type Book } from './api';
import { sourceApi } from './sources';

export default function EditionDialog({ book, close }: { book: Book; close: () => void }) {
  const navigate = useNavigate(),
    client = useQueryClient();
  const [target, setTarget] = useState('');
  const [chapter, setChapter] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editions = useQuery({
    queryKey: ['book-editions', book.id],
    queryFn: ({ signal }) => sourceApi.editions(book.id, signal),
    gcTime: 0,
  });
  const plan = useQuery({
    queryKey: ['book-edition-plan', book.id, target],
    queryFn: ({ signal }) => sourceApi.plan(book.id, target, signal),
    enabled: !!target,
    retry: false,
    gcTime: 0,
  });
  const entry = editions.data?.find((e) => e.id === target);
  const offer = plan.data;
  const active = chapter ?? offer?.suggested ?? -1;
  const valid = offer && Number.isInteger(active) && active >= 0 && active < offer.targetSections;
  const pages = useQuery({
    queryKey: ['book-edition-heading', target, Math.floor(active / 100)],
    queryFn: ({ signal }) => books.contents(target, Math.floor(active / 100) * 100, '', signal),
    enabled: !!valid,
    retry: false,
    gcTime: 10000,
  });
  const chosen = pages.data?.find((h) => h.section === active);
  async function apply() {
    if (!offer || busy || !valid || !chosen) return;
    setBusy(true);
    setError('');
    try {
      await sourceApi.switchEdition(book.id, { ...offer, section: active });
      void client.invalidateQueries({ queryKey: ['books'] });
      client.removeQueries({ queryKey: ['book-detail', target] });
      close();
      navigate('/books/' + target, { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>切换书源</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <DialogDescription>
            《{book.title}》 · {book.online?.source}。每个来源保留自己的书签、下载和阅读进度。
          </DialogDescription>
          {editions.isPending && '正在查找其他收藏…'}
          {editions.error && (
            <ErrorState
              compact
              message={errorMessage(editions.error)}
              onRetry={() => void editions.refetch()}
            />
          )}
          {!target && (
            <>
              {!editions.data?.length && !editions.isPending && (
                <p className="text-sm">书架里还没有其他来源。先收藏同名同作者的版本，再回来对照章节。</p>
              )}
              {editions.data?.map((e) => (
                <button
                  className="flex w-full items-center gap-3 border-b py-2 text-left"
                  key={e.id}
                  onClick={() => {
                    setTarget(e.id);
                    setChapter(undefined);
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <strong className="block truncate">{e.source}</strong>
                    <span className="block truncate text-sm text-muted-foreground">
                      {e.author} · {e.sections} 章 · 已下载 {e.saved} 章{e.linked ? ' · 已关联' : ''}
                      {e.enabled ? '' : ' · 已停用'}
                    </span>
                  </div>
                  <ChevronRight size={16} />
                </button>
              ))}
              <Button asChild>
                <Link to={'/books?view=search&term=' + encodeURIComponent(book.title)}>
                  <Search size={15} />
                  查找其他来源
                </Link>
              </Button>
            </>
          )}
          {target && (
            <>
              <h3 className="font-semibold">{entry?.source}</h3>
              {plan.isPending && '正在对照章节…'}
              {plan.error && (
                <ErrorState compact message={errorMessage(plan.error)} onRetry={() => void plan.refetch()} />
              )}
              {offer && (
                <>
                  <div className="space-y-2 text-sm">
                    <p>当前章节　{offer.title}</p>
                    <p>目标版本原进度　{offer.currentTitle}</p>
                  </div>
                  <label className="block text-sm">
                    从目标版本第几章开始（共 {offer.targetSections} 章）
                    <Input
                      type="number"
                      min={1}
                      max={offer.targetSections}
                      value={active < 0 ? '' : active + 1}
                      placeholder="请输入要打开的章节序号"
                      onChange={(e) => setChapter(Number(e.target.value) - 1)}
                    />
                  </label>
                  {offer.suggested === null && (
                    <p className="text-sm text-warning">没有唯一的同名章节，请手动指定。</p>
                  )}
                  {pages.error && (
                    <ErrorState
                      compact
                      message={errorMessage(pages.error)}
                      onRetry={() => void pages.refetch()}
                    />
                  )}
                  {chosen && <p className="text-sm text-accent">将打开　{chosen.title}</p>}
                  <p className="text-xs leading-5 text-muted-foreground">
                    确认后会更新目标版本的进度。章名相同时保留节内位置，其余从章首开始。
                  </p>
                  <Link className="text-sm text-accent" to={'/books/' + target}>
                    直接打开目标版本，沿用原进度
                  </Link>
                </>
              )}
            </>
          )}
          {error && (
            <p className="text-danger" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            disabled={busy}
            onClick={() => {
              if (target) {
                setTarget('');
                setError('');
              } else close();
            }}
          >
            {target ? '返回' : '关闭'}
          </Button>
          {target && (
            <Button variant="primary" disabled={!valid || !chosen} loading={busy} onClick={apply}>
              确认切换
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
