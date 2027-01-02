import { useState } from 'react';
import { DeviceLibrary, SaveBookDialog } from './DeviceLibrary';
import { Link, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, CloudDownload, Download, HardDrive, Pause, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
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
import type { SystemInfo } from '../../lib/types';
import { errorMessage } from '../../lib/http';
import { BookCover } from './BookCover';
import { books, type Book } from './api';
import { sourceApi, type Site } from './sources';
import { useSiteLinks } from './localLibrary';
import { ResultRow, type PickBook } from './BookTiles';
import { originalSite, publicAddress } from './originPolicy';

export function DownloadManager({ sites, choose }: { sites: Site[]; choose: PickBook }) {
  const { permissions, workspaceId, localAccess } = useOutletContext<SystemInfo>();
  const write = permissions?.write ?? true;
  const remove = write && (permissions?.delete ?? true);
  const [params, setParams] = useSearchParams();
  const scope = ['origin', 'web', 'device'].includes(params.get('scope') || '')
    ? params.get('scope')!
    : 'downloads';
  const setScope = (next: string) => setParams({ view: 'downloads', scope: next }, { replace: true });
  const [saving, setSaving] = useState<Book>();
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState('');
  const [range, setRange] = useState<Book>();
  const [clear, setClear] = useState<Book>();
  const client = useQueryClient();
  const limit = 16;
  const info = useQuery({
    enabled: scope !== 'origin' && scope !== 'device',
    queryKey: ['books', 'transfers', scope, page],
    queryFn: ({ signal }) =>
      books.list({ q: '', scope, sort: 'recent', groupId: null, offset: page * limit, limit }, signal),
    refetchInterval: (q) =>
      q.state.data?.books.some((b) => b.online?.job && b.online.owner === workspaceId) ? 2000 : false,
  });
  async function run(book: Book, work: () => Promise<unknown>, message: string) {
    setBusy(book.id);
    try {
      await work();
      toast.success(message);
      setClear(undefined);
      setRange(undefined);
      client.removeQueries({ queryKey: ['book-chapter', book.id], type: 'inactive' });
      void client.invalidateQueries({ queryKey: ['books'] });
      void client.invalidateQueries({ queryKey: ['book', book.id] });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy('');
    }
  }
  const data = info.data;
  return (
    <section>
      <div className="transfer-head">
        <div>
          <h2>离线下载</h2>
          <p>主机下载可供已连接的设备阅读。本机副本可单独保存进度、书签并离线阅读。</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {['downloads', 'device', 'web', 'origin'].map((s) => (
            <Button
              key={s}
              size="sm"
              variant={scope === s ? 'soft' : 'ghost'}
              onClick={() => {
                setScope(s);
                setPage(0);
              }}
            >
              {s === 'downloads'
                ? '主机下载'
                : s === 'device'
                  ? '本机副本'
                  : s === 'origin'
                    ? '原站保存'
                    : '在线藏书'}
            </Button>
          ))}
          <Button
            className={scope === 'origin' || scope === 'device' ? 'hidden' : ''}
            size="icon"
            variant="ghost"
            aria-label="刷新下载进度"
            onClick={() => void info.refetch()}
          >
            <RefreshCw className={info.isFetching ? 'animate-spin' : ''} size={15} />
          </Button>
        </div>
      </div>
      {saving && <SaveBookDialog book={saving} write={write} close={() => setSaving(undefined)} />}
      {scope === 'device' && (
        <DeviceLibrary
          local={localAccess}
          write={write}
          resumeSite={(copy) => {
            const site = sites.find((s) => s.id === copy.edition?.siteId && s.enabled);
            const work = site && publicAddress(site, copy.edition?.workUrl || '');
            if (!site || !work || work.chapter || site.capabilities.private !== copy.privateCopy) {
              toast.error('请检查书源是否启用，或重新打开作品');
              return;
            }
            choose({
              resumeId: copy.id,
              site,
              hit: { title: copy.title, author: copy.author, url: work.url, intro: '', latest: '' },
            });
          }}
        />
      )}
      {scope === 'origin' && <SavedDownloads sites={sites} choose={choose} />}
      {scope !== 'origin' && scope !== 'device' && info.isPending && (
        <p role="status" className="py-8 text-muted-foreground">
          正在读取下载记录…
        </p>
      )}
      {info.error && <ErrorState message={errorMessage(info.error)} onRetry={() => void info.refetch()} />}
      {data && !data.books.length && (
        <div className="shelf-empty">
          <HardDrive size={32} className="mb-3 text-accent" />
          <strong>
            {page ? '本页已没有记录' : scope === 'downloads' ? '还没有下载任务' : '还没有收藏在线书籍'}
          </strong>
          <p className="my-3 text-sm text-muted-foreground">开启下载后，可以暂停、续传或只保存指定章节。</p>
          {page ? (
            <Button onClick={() => setPage(0)}>返回第一页</Button>
          ) : scope === 'downloads' ? (
            <Button onClick={() => setScope('web')}>选择在线藏书</Button>
          ) : (
            <Button asChild>
              <Link to="/books?view=discover">去发现找书</Link>
            </Button>
          )}
        </div>
      )}
      {data?.books.map((book) => {
        const state = book.online;
        if (!state) return null;
        const running = (!!state.job && state.owner === workspaceId) || state.downloadStatus === 'retry';
        const paused = (!!state.job && !running) || !!state.failure;
        const available = Math.max(0, book.sections - (state.locked || 0));
        const full = available > 0 && state.saved >= available;
        const linked = state.firstOrdinal != null && state.lastOrdinal != null;
        const unable = !!busy || !state.downloadAllowed || !state.enabled;
        return (
          <article key={book.id} className="transfer-row">
            <Link
              className="transfer-cover"
              to={'/books/' + book.id}
              aria-label={'阅读' + book.title}
              state={{ shelf: '?view=downloads' }}
            >
              <BookCover book={book} />
            </Link>
            <div className="min-w-0">
              <div className="flex items-center gap-3">
                <h3 className="truncate font-semibold">{book.title}</h3>
                <small
                  className={
                    'shrink-0 ' + (full ? 'text-success' : paused ? 'text-warning' : 'text-muted-foreground')
                  }
                >
                  {state.downloadStatus === 'retry'
                    ? '等待重试'
                    : state.downloadStatus === 'failed'
                      ? '下载异常'
                      : running
                        ? '下载中'
                        : !available
                          ? '原站验证'
                          : full
                            ? state.locked
                              ? '公开章已下载'
                              : '已下载'
                            : paused
                              ? '已暂停'
                              : state.saved
                                ? '部分下载'
                                : '未下载'}
                </small>
              </div>
              <p className="mt-1 truncate text-xs text-muted-foreground">
                {state.source}　已下载 {Math.min(available, state.saved)} / {book.sections} 章　临时缓存{' '}
                {Math.max(0, state.cached - state.saved)} 章
              </p>
              {state.locked > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">{state.locked} 章需在原站确认权限</p>
              )}
              <progress
                aria-label={'下载进度 ' + book.title}
                className="save-progress"
                value={Math.min(available, state.saved)}
                max={Math.max(1, book.sections)}
              />
              {linked && (
                <p className="text-xs text-muted-foreground">
                  任务范围　第 {state.firstOrdinal! + 1} – {state.lastOrdinal! + 1} 章
                </p>
              )}
              {(state.failure || state.followError) && (
                <p className="text-xs text-warning">{state.failure || state.followError}</p>
              )}
              {!state.enabled && <p className="text-xs text-warning">已停用书源，仍可阅读已保存章节</p>}
              {!state.downloadAllowed && <p className="text-xs text-muted-foreground">该书源仅支持在线阅读</p>}
            </div>
            <div className="transfer-actions">
              <Button size="sm" variant="ghost" asChild>
                <Link to={'/books/' + book.id} state={{ shelf: '?view=downloads' }}>
                  <BookOpen size={14} />
                  阅读
                </Link>
              </Button>
              {write &&
                state.downloadAllowed &&
                (running ? (
                  <Button
                    size="sm"
                    disabled={!!busy}
                    onClick={() => run(book, () => sourceApi.manage(book, 'pause'), '已请求暂停')}
                  >
                    <Pause size={14} />
                    暂停
                  </Button>
                ) : (
                  available > 0 &&
                  !full && (
                    <>
                      <Button size="sm" disabled={unable} onClick={() => setRange(book)}>
                        选择章节
                      </Button>
                      <Button
                        size="sm"
                        variant="soft"
                        loading={busy === book.id}
                        disabled={unable}
                        onClick={() =>
                          run(
                            book,
                            () =>
                              linked
                                ? sourceApi.range(book.id, state.firstOrdinal!, state.lastOrdinal!)
                                : sourceApi.manage(book, 'cache'),
                            '已加入主机下载队列',
                          )
                        }
                      >
                        <CloudDownload size={15} />
                        {linked ? '继续任务' : state.locked ? '下载公开章' : '下载全书'}
                      </Button>
                    </>
                  )
                ))}
              {state.downloadAllowed && (
                <Button size="sm" onClick={() => setSaving(book)}>
                  下载与导出
                </Button>
              )}
              {state.exportTxt && !state.locked && state.saved === book.sections && (
                <Button
                  size="sm"
                  onClick={() => books.download(book).catch((e) => toast.error(errorMessage(e)))}
                >
                  <Download size={14} />
                  导出 TXT
                </Button>
              )}
              {remove && !running && state.cached > 0 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={'清理缓存 ' + book.title}
                  onClick={() => setClear(book)}
                >
                  <Trash2 size={15} />
                </Button>
              )}
              {write && state.downloadAllowed && (
                <label className="follow-control">
                  <input
                    type="checkbox"
                    checked={state.autoDownload}
                    disabled={!!busy || !state.enabled}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      void run(
                        book,
                        async () => {
                          if (checked && !state.following) await sourceApi.follow(book);
                          await sourceApi.autoDownload(book.id, checked);
                        },
                        checked ? '已开启追更并自动下载新章' : '已关闭自动下载，继续检查更新',
                      );
                    }}
                  />
                  追更并自动下载新章
                </label>
              )}
            </div>
          </article>
        );
      })}
      {data && data.total > limit && (
        <div className="reader-pager">
          <Button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </Button>
          {page + 1} / {Math.ceil(data.total / limit)}
          <Button disabled={(page + 1) * limit >= data.total} onClick={() => setPage(page + 1)}>
            下一页
          </Button>
        </div>
      )}
      {range && (
        <RangeDialog
          book={range}
          busy={!!busy}
          close={() => setRange(undefined)}
          save={(first, last) => run(range, () => sourceApi.range(range.id, first, last), '已加入主机下载队列')}
        />
      )}
      {clear && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) setClear(undefined);
          }}
        >
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>清除缓存</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                将清除《{clear.title}》的下载和临时缓存，保留书籍、进度与书签。
              </DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button disabled={!!busy} onClick={() => setClear(undefined)}>
                取消
              </Button>
              <Button
                variant="destructive"
                loading={!!busy}
                onClick={() => run(clear, () => sourceApi.manage(clear, 'clear'), '已清除本书缓存')}
              >
                确认清除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

function RangeDialog({
  book,
  busy,
  save,
  close,
}: {
  book: Book;
  busy: boolean;
  save: (first: number, last: number) => void;
  close: () => void;
}) {
  const [first, setFirst] = useState(book.section + 1);
  const [last, setLast] = useState(Math.min(book.sections, book.section + 20));
  const valid =
    Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last >= first && last <= book.sections;
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>选择下载章节</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <DialogDescription>
            《{book.title}》共 {book.sections} 章。跳过已保存和需原站验证的章节。
          </DialogDescription>
          <div className="flex flex-wrap gap-2">
            {[20, 50, 100].map((n) => (
              <Button
                size="sm"
                key={n}
                onClick={() => {
                  setFirst(book.section + 1);
                  setLast(Math.min(book.section + n, book.sections));
                }}
              >
                从当前章起 {n} 章
              </Button>
            ))}
            <Button
              size="sm"
              onClick={() => {
                setFirst(1);
                setLast(book.sections);
              }}
            >
              全书
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <label>
              起始章节
              <Input
                type="number"
                min={1}
                max={book.sections}
                value={first || ''}
                onChange={(e) => setFirst(Number(e.target.value))}
              />
            </label>
            <label>
              结束章节
              <Input
                type="number"
                min={first || 1}
                max={book.sections}
                value={last || ''}
                onChange={(e) => setLast(Number(e.target.value))}
              />
            </label>
          </div>
          {!valid && <p className="text-sm text-danger">请选择有效的起止章节</p>}
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button variant="primary" disabled={!valid} loading={busy} onClick={() => save(first - 1, last - 1)}>
            下载{valid ? ' ' + (last - first + 1) + ' 章' : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SavedDownloads({ sites, choose }: { sites: Site[]; choose: PickBook }) {
  const [limit, setLimit] = useState(20);
  const publicSites = new Map(
    sites.filter((s) => originalSite(s) && !s.capabilities.private).map((s) => [s.id, s]),
  );
  const items = useSiteLinks().flatMap((link) => {
    const site = publicSites.get(link.siteId);
    if (!site || !publicAddress(site, link.url)) return [];
    return [{ site, hit: { ...link, latest: link.chapter?.title || '', intro: '' } }];
  });
  return (
    <div className="origin-download-list">
      <h3>原站作品</h3>
      <p>
        从本机收藏中选书，核对原站可保存的章节。保存完成后可在「本机副本」离线阅读或导出
        EPUB，也可以选择已有的阅读版本。
      </p>
      {!items.length && (
        <p>
          尚未收藏公开的原站作品。
          <Link className="text-accent" to="/books?view=discover">
            去发现找书
          </Link>
        </p>
      )}
      <ul className="book-hits">
        {items.slice(0, limit).map((item) => (
          <li className="min-w-0" key={item.hit.url}>
            <ResultRow choose={choose} copies={[item]} />
          </li>
        ))}
      </ul>
      {items.length > limit && <Button onClick={() => setLimit(limit + 20)}>显示更多</Button>}
      {sites.some((s) => s.capabilities.private) && (
        <p>私密收藏仅在各自书源中显示。打开作品后选择「下载与保存」。</p>
      )}
    </div>
  );
}
