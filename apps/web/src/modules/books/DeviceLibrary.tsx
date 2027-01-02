import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import {
  BookOpen,
  BookMarked,
  Check,
  CloudDownload,
  Download,
  FileUp,
  HardDrive,
  LockKeyhole,
  Pause,
  RefreshCw,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogBody,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '../../components/ui/dialog';
import { errorMessage, ApiError } from '../../lib/http';
import { formatBytes } from '../../lib/utils';
import { getRuntime } from '../../lib/runtime';
import { usePersonal } from '../groups/personal/usePersonal';
import { books, type Book } from './api';
import { BookCover } from './BookCover';
import { copyLabel } from './siteEdition';
import { percent } from './reading';
import { sourceApi } from './sources';
import { canExport, exportBook } from './bookFiles';
import { deviceStore, unlockPrivate, lockPrivate, changeEvent, type DeviceCopy } from './deviceStore';
import {
  canCopy,
  exportDeviceText,
  exportEdition,
  saveToDevice,
  resumeCopy,
  pauseCopy,
  runningCopy,
  importLocalCopy,
  syncCopy,
  installOfflineReader,
  offlineHome,
} from './deviceTransfer';
import './device.css';

export const localShelf = '?view=downloads&scope=device';
export function useDeviceCopies() {
  const client = useQueryClient();
  const state = useQuery({
    queryKey: ['books-device'],
    queryFn: deviceStore.list,
    retry: false,
    staleTime: 500,
    gcTime: 0,
  });
  useEffect(() => {
    let timer: number | undefined;
    const notify = () => {
      if (timer === undefined)
        timer = window.setTimeout(() => {
          timer = undefined;
          void client.invalidateQueries({ queryKey: ['books-device'] });
        }, 240);
    };
    window.addEventListener(changeEvent, notify);
    return () => {
      window.removeEventListener(changeEvent, notify);
      clearTimeout(timer);
    };
  }, [client]);
  return state;
}

export function useFileImport(hostConversion = false) {
  const ctl = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => ctl.current?.abort(), []);
  async function read(file: File, origin?: { key: string; title: string; author: string; private: boolean }) {
    if (ctl.current) return;
    const controller = new AbortController();
    ctl.current = controller;
    setBusy(true);
    try {
      return await importLocalCopy(file, origin, controller.signal, hostConversion);
    } catch (e) {
      if (!controller.signal.aborted) toast.error(errorMessage(e));
    } finally {
      ctl.current = null;
      setBusy(false);
    }
  }
  return { read, busy, abort: () => ctl.current?.abort() };
}

export function SaveBookDialog({
  book: initial,
  close,
  write,
}: {
  book: Book;
  close: () => void;
  write: boolean;
}) {
  const profile = usePersonal();
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState('');
  const { data: live } = useQuery({
    queryKey: ['book-detail', initial.id],
    queryFn: ({ signal }) => books.get(initial.id, signal),
    enabled: !!initial.online,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchInterval: (q) =>
      q.state.data?.online?.job || q.state.data?.online?.downloadStatus === 'retry' ? 2000 : false,
    gcTime: 0,
    retry: false,
  });
  const book = live?.online ? { ...live, section: initial.section, fraction: initial.fraction } : initial;
  // A device copy is available independently of signing in and may be shared
  // by the household. Do not seed it with anybody's personal reading position.
  const copyBook = profile.local ? book : { ...book, readAt: null, currentTitle: null, section: 0, fraction: 0 };
  const { data = [] } = useDeviceCopies();
  const client = useQueryClient();
  const navigate = useNavigate();
  const copy = data.find(
    (c) =>
      !c.privateCopy &&
      c.hostId === book.id &&
      c.version === (book.online?.sourceRevision ?? 0) &&
      c.sections === book.sections,
  );
  const immediate = canCopy(book);
  const online = book.online;
  async function run(work: () => Promise<unknown>, message?: string) {
    setWarning('');
    setBusy(true);
    try {
      await work();
      if (message) toast.success(message);
      void client.invalidateQueries({ queryKey: ['books'] });
      void client.invalidateQueries({ queryKey: ['book-detail', book.id] });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setWarning(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>下载与导出</DialogTitle>
          <DialogDescription>
            {book.title}　{book.sections} 章
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="device-dialog">
          {online && (
            <section>
              <strong>
                <HardDrive size={16} />
                主机书架
              </strong>
              <p>
                已永久保存 {online.saved} 章，临时缓存 {Math.max(0, online.cached - online.saved)} 章。
                {online.locked > 0 ? '其中 ' + online.locked + ' 章需要原站验证。' : ''}
              </p>
              {write &&
                online.downloadAllowed &&
                online.enabled &&
                !online.job &&
                online.downloadStatus !== 'retry' &&
                online.saved < book.sections - online.locked && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => run(() => sourceApi.manage(book, 'cache'), '已加入主机下载队列')}
                  >
                    <CloudDownload size={16} />
                    {online.locked ? '下载可保存章节' : '整本下载到主机'}
                  </Button>
                )}
              {(online.job || online.downloadStatus === 'retry') && (
                <>
                  <progress value={online.saved} max={Math.max(1, book.sections)} aria-label="主机下载进度" />
                  <div className="edition-actions">
                    <small>
                      {online.downloadStatus === 'retry' ? '网络暂时不可用，等待重试' : '正在下载到主机'}
                    </small>
                    {write && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => run(() => sourceApi.manage(book, 'pause'), '已暂停')}
                      >
                        <Pause size={13} />
                        暂停下载
                      </Button>
                    )}
                  </div>
                </>
              )}
              {online.failure && !online.job && <p role="status">{online.failure}</p>}
            </section>
          )}
          <section>
            <strong>
              <Smartphone size={16} />
              本机副本
            </strong>
            <p>
              {!immediate
                ? '当前版本不支持完整的本机副本。'
                : copy?.complete
                  ? '已完整保存在这台设备，可在本机书架中阅读。'
                  : '保存在此应用或浏览器中。可在「下载 → 本机副本」继续，清除站点数据会移除副本。'}
            </p>
            {!profile.local && <p>本机副本独立保存，进度和书签不参与个人同步。</p>}
            {copy && !copy.complete && <progress value={copy.received} max={copy.sections} />}
            <div className="edition-actions">
              {copy?.complete ? (
                <Button
                  size="sm"
                  onClick={() => {
                    close();
                    navigate('/books/' + copy.id, { state: { shelf: localShelf } });
                  }}
                >
                  <BookOpen size={15} />
                  阅读本机副本
                </Button>
              ) : copy && runningCopy(copy.id) ? (
                <Button size="sm" onClick={() => pauseCopy(copy.id)}>
                  <Pause size={14} />
                  暂停 {copy.received}/{copy.sections}
                </Button>
              ) : (
                immediate && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => run(() => saveToDevice(copyBook), '全书已保存到本机')}
                  >
                    <Download size={14} />
                    {copy ? '继续保存到本机' : '整本保存到本机'}
                  </Button>
                )
              )}
              <Link to={'/books' + localShelf} className="text-accent text-sm" onClick={close}>
                本机书架
              </Link>
            </div>
          </section>
          <section>
            <strong>
              <Download size={16} />
              导出文件
            </strong>
            <p>
              {online && !canExport(book, 'txt') && !canExport(book, 'epub')
                ? '需要主机已保存全部章节，且该版本允许导出。'
                : '可在其他阅读器打开。EPUB 保留章名与导航目录，正文采用可重排文字。'}
            </p>
            <div className="edition-actions">
              {!online && (
                <Button size="sm" disabled={busy} onClick={() => run(() => books.download(book))}>
                  下载原文件
                </Button>
              )}
              {(['txt', 'epub'] as const)
                .filter((fmt) => canExport(book, fmt))
                .map((fmt) => (
                  <Button key={fmt} size="sm" disabled={busy} onClick={() => run(() => exportBook(book, fmt))}>
                    导出 {fmt.toUpperCase()}
                  </Button>
                ))}
            </div>
          </section>
          {warning && (
            <p role="alert" className="text-danger">
              {warning}
            </p>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export function DeviceLibrary({
  resumeSite,
  offline = false,
  local = false,
  write = false,
}: {
  resumeSite?: (copy: DeviceCopy) => void;
  offline?: boolean;
  local?: boolean;
  write?: boolean;
}) {
  const profile = usePersonal();
  const { data = [], isPending, error, refetch } = useDeviceCopies();
  const [showPrivate, setPrivate] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState('');
  const [limit, setLimit] = useState(24);
  const [ready, setReady] = useState(offline || getRuntime().desktop);
  const [syncConflict, setConflict] = useState<{ copy: DeviceCopy; host: Book }>();
  const [filter, setFilter] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const importer = useFileImport(local && !offline);
  useEffect(() => {
    if (!offline)
      void installOfflineReader()
        .then(setReady)
        .catch(() => setReady(false));
  }, [offline]);
  const items = data.filter(
    (b) =>
      (!b.privateCopy || showPrivate) &&
      [b.title, b.author].join(' ').toLowerCase().includes(filter.trim().toLowerCase()),
  );
  async function task(c: DeviceCopy, fn: () => Promise<unknown>) {
    setBusy(c.id);
    try {
      await fn();
      await refetch();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) toast.error(errorMessage(e));
    } finally {
      setBusy('');
      setConfirm('');
    }
  }
  async function sync(c: DeviceCopy) {
    try {
      await syncCopy(c);
      toast.success('进度已同步到主机');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && c.hostId) {
        const host = await books.get(c.hostId, new AbortController().signal);
        if (host.sections !== c.sections) throw new Error('主机目录已更新，请重新保存新版本，原副本保留。');
        setConflict({ copy: c, host });
      } else throw e;
    }
  }
  const deviceName = offline ? '离线阅读' : '本机副本';
  return (
    <section className="device-library">
      <div className="device-heading">
        <div>
          <h2>
            <BookMarked size={19} /> {deviceName}
          </h2>
          <p>
            {offline
              ? '书籍、书签和进度都保存在此设备。'
              : ready
                ? getRuntime().desktop
                  ? '书籍保存在当前桌面应用。'
                  : '请收藏离线入口，断开主机后从该入口打开。'
                : '此地址无法保证断网启动。请使用 HTTPS 打开并收藏离线入口，或将作品导出为文件。'}
          </p>
        </div>
        <div className="edition-actions">
          {offline ? (
            <a href="/books" className="text-accent text-sm">
              连接主机
            </a>
          ) : (
            !getRuntime().desktop &&
            ready && (
              <a className="text-accent text-sm" href={offlineHome}>
                打开离线入口
              </a>
            )
          )}
          {
            <>
              <input
                type="file"
                hidden
                ref={input}
                accept={local && !offline ? '.txt,.epub,.docx,.md,.markdown' : '.txt,.md,.markdown,.epub'}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  if ((offline || !local) && !/\.(txt|md|markdown|epub)$/i.test(file.name)) {
                    toast.error('这里支持 TXT、Markdown 和本书架导出的原站 EPUB。');
                    return;
                  }
                  if (await importer.read(file)) {
                    toast.success('已导入本机书架');
                    void refetch();
                  }
                }}
              />
              <Button size="sm" disabled={importer.busy} onClick={() => input.current?.click()}>
                <FileUp size={14} />
                {local && !offline ? '导入到本机' : '导入 TXT / EPUB'}
              </Button>
              {importer.busy && (
                <Button size="sm" onClick={importer.abort}>
                  取消
                </Button>
              )}
            </>
          }
        </div>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {errorMessage(error)}
        </p>
      )}
      <div className="device-filter">
        <input
          aria-label="搜索本机书架"
          placeholder="查找书名或作者"
          type="search"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setLimit(24);
          }}
        />
        {data.some((c) => c.privateCopy) && (
          <button
            onClick={() => {
              if (showPrivate) {
                lockPrivate();
                setPrivate(false);
                setConfirm('');
              } else setConfirm('private');
            }}
          >
            <LockKeyhole size={14} />
            {showPrivate ? '隐藏私密' : '私密副本'}
          </button>
        )}
      </div>
      {confirm === 'private' && (
        <div className="edition-question">
          私密副本可能包含成人向作品。
          <Button
            size="sm"
            onClick={() => {
              data.filter((c) => c.privateCopy).forEach((c) => unlockPrivate(c.id));
              setPrivate(true);
              setConfirm('');
            }}
          >
            我已年满 18 岁，显示私密副本
          </Button>
          <Button size="sm" onClick={() => setConfirm('')}>
            取消
          </Button>
        </div>
      )}
      {!items.length && !error && (
        <div className="device-empty">
          <BookOpen size={28} />
          <strong>{isPending ? '正在读取…' : filter ? '本机没有匹配的书籍' : '本机暂无副本'}</strong>
          <p>在书架或阅读器中选择「下载与导出」，将整本小说保存到此设备。</p>
        </div>
      )}
      {items.slice(0, limit).map((c) => (
        <article key={c.id} className="device-row">
          <div className="device-cover">
            <BookCover book={c} />
          </div>
          <div className="device-meta">
            <strong>{c.title}</strong>
            <small>
              {[c.author, c.privateCopy ? '私密' : null, c.format.toUpperCase(), formatBytes(c.size)]
                .filter(Boolean)
                .join('　')}
            </small>
            {c.edition && (
              <small>
                {c.edition.source}　{copyLabel(c)}
                {c.edition.sheets ? '　图文版' : ''}
              </small>
            )}
            {!c.complete ? (
              <>
                <progress value={c.received} max={c.sections} />
                <small>
                  {runningCopy(c.id) ? '正在保存' : '尚未完成'} {c.received}/{c.sections} 章
                </small>
              </>
            ) : (
              <small className="device-ok">
                <Check size={13} />
                已保存 {c.sections} 章　读至 {percent(c)}%
              </small>
            )}
          </div>
          <div className="edition-actions">
            {(c.complete || (!!c.edition && c.received > 0)) && (
              <Link className="device-read" to={'/books/' + c.id} state={{ shelf: localShelf }}>
                {!c.complete ? '阅读已存章节' : c.readAt ? '继续阅读' : '开始阅读'}
              </Link>
            )}
            {runningCopy(c.id) ? (
              <Button size="sm" onClick={() => pauseCopy(c.id)}>
                暂停
              </Button>
            ) : (
              !c.complete &&
              !offline &&
              c.hostId && (
                <Button size="sm" disabled={!!busy} onClick={() => task(c, () => resumeCopy(c.id))}>
                  继续下载
                </Button>
              )
            )}
            {c.complete && c.edition && (
              <Button size="sm" disabled={!!busy} onClick={() => task(c, () => exportEdition(c))}>
                导出 EPUB
              </Button>
            )}
            {!c.complete && !!c.edition?.siteId && !!c.edition.workUrl && resumeSite && (
              <Button size="sm" onClick={() => resumeSite(c)}>
                继续保存
              </Button>
            )}
            {c.complete && c.allowTextExport && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy}
                onClick={() => task(c, () => exportDeviceText(c))}
              >
                导出 TXT
              </Button>
            )}
            {c.dirty && c.hostId && !c.privateCopy && !offline && write && profile.local && (
              <Button size="sm" disabled={!!busy} onClick={() => task(c, () => sync(c))}>
                <RefreshCw size={14} />
                同步到共享书架
              </Button>
            )}
            {!runningCopy(c.id) && (
              <button aria-label={'移除本机副本 ' + c.title} onClick={() => setConfirm(c.id)}>
                <Trash2 size={16} />
              </button>
            )}
          </div>
          {confirm === c.id && (
            <div className="edition-question">
              将移除此设备的正文、进度和书签。
              <Button size="sm" variant="ghost" onClick={() => setConfirm('')}>
                取消
              </Button>
              <Button size="sm" onClick={() => task(c, () => deviceStore.remove(c.id))}>
                确认移除
              </Button>
            </div>
          )}
          {profile.local && syncConflict?.copy.id === c.id && (
            <div className="edition-question">
              主机已读到第 {syncConflict.host.section + 1} 章，本机在第 {c.section + 1} 章。
              <Button size="sm" onClick={() => setConflict(undefined)}>
                保留两份进度
              </Button>
              <Button
                size="sm"
                onClick={() =>
                  task(c, async () => {
                    await syncCopy(c, syncConflict.host.readAt);
                    setConflict(undefined);
                    toast.success('已更新主机进度');
                  })
                }
              >
                使用本机进度
              </Button>
            </div>
          )}
        </article>
      ))}
      {items.length > limit && <Button onClick={() => setLimit(limit + 24)}>显示更多</Button>}
    </section>
  );
}
