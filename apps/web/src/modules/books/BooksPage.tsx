import { SaveBookDialog } from './DeviceLibrary';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ArrowRight,
  ArrowLeftRight,
  Globe2,
  Settings2,
  RefreshCw,
  Bell,
  Pause,
  Eraser,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  Ellipsis,
  FolderPlus,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { ErrorState } from '../../components/ui/error-state';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { errorMessage } from '../../lib/api';
import type { SystemInfo } from '../../lib/types';
import { formatBytes } from '../../lib/utils';
import { books, type Book } from './api';
import { localProgress, locationLabel, percent, readStorage, writeStorage } from './reading';
import { usePersonal } from '../groups/personal/usePersonal';
import { orderedShelf, readingView } from '../groups/personal/books';
import { bookKey } from '../groups/personal/protocol';
import { BookCover, EmptyBooks } from './BookCover';
import { ShelfDialog, type Action } from './ShelfDialogs';
import './shelf.css';
import './online.css';
import { sourceApi } from './sources';
import { downloadLabel } from './sourcePolicy';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogDescription,
  DialogFooter,
} from '../../components/ui/dialog';

const EditionDialog = lazy(() => import('./EditionDialog'));
const OnlineBooks = lazy(() => import('./OnlineBooks'));

const pageSize = 36;
export default function BooksPage() {
  const { permissions, workspaceId } = useOutletContext<SystemInfo>();
  const sync = usePersonal();
  const writable = permissions?.write ?? true;
  const deletable = writable && (permissions?.delete ?? true);
  const client = useQueryClient();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const area = params.get('view');
  const scope = params.get('scope') || '';
  const online = area === 'discover' || area === 'sources' || area === 'downloads' || area === 'search';
  const [edition, setEdition] = useState<Book>();
  const [saving, setSaving] = useState<Book>();
  const [clearing, setClearing] = useState<Book | null>(null);
  const [updating, setUpdating] = useState('');
  const groupId = params.has('group') ? Number(params.get('group')) : null;
  const page = Math.max(1, Math.min(1e6, Number.parseInt(params.get('page') ?? '') || 1));
  const sort = params.get('sort') || 'recent';
  const q = params.get('q') || '';
  const [search, setSearch] = useState(q);
  const [list, setList] = useState(() => readStorage('list', false));
  const [action, setAction] = useState<Action | null>(() =>
    writable && location.state?.source ? { type: 'import', sources: [location.state.source] } : null,
  );
  const [drag, setDrag] = useState(false);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [moving, setMoving] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const recent = useMemo(() => sync.data?.items('reading').map(item => item.key) ?? [], [sync.data, sync.version]);
  const personalOrder = sort === 'recent' && recent.length > 0 && !online;
  const filter = {
    groupId, q, sort: !sync.local && sort === 'recent' ? 'added' : sort,
    scope, offset: (page - 1) * pageSize, limit: pageSize,
  };
  const shelf = useQuery({
    queryKey: personalOrder ? ['books', filter, sync.me?.bindingId, recent] : ['books', filter],
    queryFn: ({ signal }) => personalOrder
      ? orderedShelf(recent, filter.offset, filter.limit, offset => books.list({ ...filter, offset, limit: 100 }, signal), signal)
      : books.list(filter, signal),
    staleTime: 0,
    refetchOnMount: 'always',
    gcTime: personalOrder ? 0 : 60_000,
    refetchInterval: (query) =>
      query.state.data?.books.some((b) => b.online?.job && b.online.owner === workspaceId) ? 2000 : false,
  });
  const data = shelf.data;
  const active = data?.groups.find((g) => g.id === groupId);
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  const view = (book: Book) => !sync.local ? readingView(book, sync.data) : writable ? book : localProgress(book);
  const firstPage = !online && page === 1 && !q && groupId === null && !scope;
  const lastRead = firstPage && !personalOrder ? recent[0] : undefined;
  const latestHere = lastRead && data?.books.find(b => bookKey(b.id) === lastRead);
  const remoteResume = useQuery({
    queryKey: ['personal-book-resume', workspaceId, sync.me?.bindingId, lastRead, data?.total],
    enabled: !!lastRead && !!data && !latestHere && data.total > pageSize,
    retry: false, gcTime: 0, staleTime: 60_000,
    queryFn: async ({ signal }) => {
      let offset = pageSize;
      while (offset < (data?.total ?? 0) && !signal.aborted) {
        const next = await books.list({ ...filter, offset, limit: 100 }, signal);
        const match = next.books.find(b => bookKey(b.id) === lastRead);
        if (match) return match;
        if (!next.books.length) break;
        offset += next.books.length;
      }
      return null;
    },
  });
  useEffect(() => {
    // Consume the file-manager handoff once, before any group filter changes.
    if (location.state?.source) setParams(params, { replace: true, state: null });
  }, [location.state, params, setParams]);

  function change(changes: Record<string, number | string | null>) {
    setSelected(null);
    const next = new URLSearchParams(params);
    next.delete('page');
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, String(value));
    }
    setParams(next, { replace: true });
    if ('page' in changes) top.current?.closest('main')?.scrollTo(0, 0);
  }

  useEffect(() => {
    setSearch(q);
  }, [q]);
  useEffect(() => {
    if (search.trim() === q) return;
    const timer = setTimeout(() => change({ q: search.trim() }), 250);
    return () => clearTimeout(timer);
  }, [search, params]);
  useEffect(() => {
    if (!data || shelf.isFetching) return;
    if (groupId && !active) change({ group: null });
    else if (page > pages) change({ page: pages });
  }, [data, shelf.isFetching, page, pages, groupId, active]);

  function refresh(group?: number | null) {
    if (group !== undefined) {
      setSearch('');
      change({ group, q: null, scope: null });
    }
    void client.invalidateQueries({ queryKey: ['books'] });
  }
  const openImport = () => setAction({ type: 'import', sources: [] });
  async function move(group: number) {
    if (!selected?.length || moving) return;
    setMoving(true);
    try {
      await books.move(selected, group || null);
      toast.success('已移动 ' + selected.length + ' 本');
      setSelected(null);
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setMoving(false);
    }
  }
  const groups = [
    { id: null, name: '全部', count: data?.all ?? 0 },
    { id: 0, name: '未分组', count: data?.ungrouped ?? 0 },
    ...(data?.groups ?? []),
  ];
  const last = latestHere || (lastRead ? remoteResume.data : undefined);
  let resume = sync.local ? data?.resume && view(data.resume) : last ? view(last) : null;
  if (resume && !resume.readAt) resume = null;
  if ((!writable || !sync.local) && data && firstPage) {
    for (const item of data.books) {
      const local = view(item);
      if ((local.readAt ?? 0) > (resume?.readAt ?? 0)) resume = local;
    }
  }
  const readerLink = (book: Book) => ({ to: '/books/' + book.id, state: { shelf: location.search } });
  async function manage(book: Book, command: 'refresh' | 'cache' | 'pause' | 'clear' | 'follow') {
    setUpdating(book.id);
    try {
      if (command === 'follow') {
        await sourceApi.follow(book);
        toast.success(book.online?.following ? '已取消追更' : '已开启追更，主机每两小时检查目录');
        refresh();
        return;
      }
      const result =
        command === 'cache' && book.online?.firstOrdinal != null && book.online.lastOrdinal != null
          ? await sourceApi.range(book.id, book.online.firstOrdinal, book.online.lastOrdinal)
          : await sourceApi.manage(book, command);
      toast.success(
        command === 'refresh'
          ? result
            ? '更新了 ' + result + ' 章'
            : '已经是最新目录'
          : command === 'cache'
            ? '已加入主机下载队列'
            : command === 'pause'
              ? '已请求暂停'
              : '已清除本书缓存',
      );
      if (command === 'clear') client.removeQueries({ queryKey: ['book-chapter', book.id] });
      client.removeQueries({ queryKey: ['book-contents', book.id] });
      refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setUpdating('');
      setClearing(null);
    }
  }
  const navigation = (
    <nav aria-label="书架功能" className="book-areas">
      <Link to="/books" aria-current={!online ? 'page' : undefined}>
        <BookOpen size={16} />
        我的书架
      </Link>
      <Link to="/books?view=discover" aria-current={area === 'discover' ? 'page' : undefined}>
        <Globe2 size={16} />
        发现
      </Link>
      <Link to="/books?view=search" aria-current={area === 'search' ? 'page' : undefined}>
        <Search size={16} />
        搜索
      </Link>
      <Link to="/books?view=downloads" aria-current={area === 'downloads' ? 'page' : undefined}>
        <Download size={16} />
        下载
      </Link>
      <Link to="/books?view=sources" aria-current={area === 'sources' ? 'page' : undefined}>
        <Settings2 size={16} />
        书源
      </Link>
    </nav>
  );
  if (online)
    return (
      <div className="shelf mx-auto max-w-[1220px]">
        {navigation}
        <Suspense fallback={<p role="status">正在打开…</p>}>
          <OnlineBooks groups={data?.groups ?? []} recent={data?.books ?? []} />
        </Suspense>
      </div>
    );

  return (
    <div
      ref={top}
      className="shelf mx-auto min-h-[68dvh] max-w-[1220px]"
      onDragOver={(e) => {
        if (writable && !action && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDrag(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        if (writable && !action && e.dataTransfer.files.length)
          setAction({ type: 'import', sources: Array.from(e.dataTransfer.files) });
      }}
    >
      {navigation}
      {drag && (
        <div className="pointer-events-none fixed inset-4 z-50 grid place-items-center rounded-xl border-2 border-dashed border-accent bg-card/95 text-lg text-accent">
          松开以导入书架
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        <h1 className="mr-auto text-xl font-semibold tracking-tight">藏书</h1>
        <div className="relative order-last w-full sm:order-none sm:w-56">
          <Search className="absolute top-2.5 left-3 text-muted-foreground" size={16} />
          <Input
            className="pl-9"
            type="search"
            aria-label="搜索书架"
            placeholder="书名、作者或文件名"
            maxLength={120}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {writable && (
          <>
            <Button aria-label="新建分组" onClick={() => setAction({ type: 'group' })}>
              <FolderPlus size={16} />
              <span>
                <span className="hidden min-[400px]:inline">新建</span>分组
              </span>
            </Button>
            <Button variant="primary" onClick={openImport}>
              <Plus size={17} />
              导入
            </Button>
          </>
        )}
      </div>
      <div className="mt-3 flex items-center gap-1 border-b sm:mt-4">
        <nav className="flex min-w-0 flex-1 gap-4 overflow-x-auto sm:gap-6" aria-label="书架分组">
          {groups.map((g) => (
            <button
              key={g.id ?? 'all'}
              aria-current={g.id === groupId ? 'page' : undefined}
              className="shelf-tab"
              onClick={() => change({ group: g.id })}
            >
              <span className="max-w-40 truncate">{g.name}</span>
              <small>{g.count}</small>
            </button>
          ))}
        </nav>
        <select
          aria-label="书籍范围"
          value={scope}
          className="h-9 max-w-28 shrink-0 bg-transparent px-1 text-xs [&>option]:bg-card"
          onChange={(e) => change({ scope: e.target.value })}
        >
          <option value="">全部来源</option>
          <option value="web">在线收藏</option>
          <option value="following">追更中</option>
          <option value="updates">有新章节</option>
          <option value="downloads">章节下载</option>
        </select>
        {active && writable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" aria-label="管理当前分组">
                <Ellipsis size={18} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setAction({ type: 'group', group: active })}>
                <Pencil size={15} />
                重命名分组
              </DropdownMenuItem>
              {deletable && (
                <DropdownMenuItem onSelect={() => setAction({ type: 'deleteGroup', group: active })}>
                  <Trash2 size={15} />
                  删除分组
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {shelf.isError ? (
        <ErrorState message={errorMessage(shelf.error)} onRetry={() => void shelf.refetch()} />
      ) : !data ? (
        <p className="py-12 text-center text-muted-foreground" role="status">
          正在打开书架…
        </p>
      ) : data.total === 0 && scope ? (
        <div className="shelf-empty">
          <EmptyBooks />
          <h2 className="mt-5 text-base font-semibold">当前筛选没有书籍</h2>
          <Button
            className="mt-4"
            onClick={() => {
              setSearch('');
              change({ q: null, scope: null, group: null });
            }}
          >
            查看全部书籍
          </Button>
        </div>
      ) : data.total === 0 ? (
        <div className="shelf-empty">
          <EmptyBooks />
          <h2 className="mt-5 text-lg font-semibold">
            {q ? '没有找到匹配的书籍' : active || groupId === 0 ? '这个分组还是空的' : '书架还是空的'}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {q
              ? '试试其他书名或作者'
              : !writable
                ? '当前设备为只读，可阅读主机已导入的内容。'
                : '支持 TXT、Markdown、EPUB、DOCX 和 PDF'}
          </p>
          {q ? (
            <Button
              className="mt-5"
              onClick={() => {
                setSearch('');
                change({ q: null });
              }}
            >
              清除搜索
            </Button>
          ) : (
            writable && (
              <Button variant="primary" className="mt-5" size="lg" onClick={openImport}>
                <Upload size={16} />
                导入书籍与文档
              </Button>
            )
          )}
          {writable && !q && (
            <p className="mt-3 hidden text-xs text-muted-foreground sm:block">
              也可以直接拖入文件，或从「文件」添加
            </p>
          )}
        </div>
      ) : (
        <>
          {resume && !selected && (
            <Link {...readerLink(resume)} className="shelf-resume">
              <div className="w-14 shrink-0 sm:w-16">
                <BookCover book={resume} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-accent">
                  <BookOpen size={14} />
                  继续阅读
                </div>
                <h2 className="mt-1.5 truncate text-base font-semibold sm:text-lg">{resume.title}</h2>
                <p className="mt-1.5 truncate text-xs text-muted-foreground">
                  {locationLabel(resume)}　{percent(resume)}%
                </p>
              </div>
              <ArrowRight size={20} className="shrink-0 text-accent" />
            </Link>
          )}
          {selected ? (
            <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 bg-background py-4 text-xs sm:py-5">
              <label className="mr-auto flex items-center gap-2">
                <input
                  type="checkbox"
                  aria-label="全选本页"
                  className="size-4 accent-accent"
                  disabled={moving}
                  checked={data.books.length > 0 && data.books.every((b) => selected.includes(b.id))}
                  onChange={(e) => setSelected(e.target.checked ? data.books.map((b) => b.id) : [])}
                />
                本页已选 {selected.length}
              </label>
              <Button size="sm" disabled={moving} onClick={() => setSelected(null)}>
                取消
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="primary" loading={moving} disabled={!selected.length}>
                    移动到分组
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="max-h-[50dvh] overflow-y-auto" align="end">
                  {groups.slice(1).map((g) => (
                    <DropdownMenuItem key={g.id} disabled={g.id === groupId} onSelect={() => void move(g.id!)}>
                      <span className="max-w-56 truncate">{g.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : (
            <div className="my-4 flex items-center gap-2 text-xs text-muted-foreground sm:my-5">
              <span className="mr-auto truncate">
                {q ? '找到 ' : '共 '}
                {data.total} 本
              </span>
              {writable && (
                <Button variant="ghost" size="sm" className="px-1" onClick={() => setSelected([])}>
                  多选
                </Button>
              )}
              <select
                aria-label="书架排序"
                className="h-9 rounded-md bg-transparent px-1 text-foreground [&>option]:bg-card"
                value={sort}
                onChange={(e) => change({ sort: e.target.value })}
              >
                <option value="recent">最近阅读</option>
                <option value="added">最近导入</option>
                <option value="title">书名排序</option>
              </select>
              <div className="flex rounded-md border bg-card p-0.5">
                {[LayoutGrid, List].map((Icon, i) => (
                  <button
                    key={i}
                    aria-label={i ? '列表视图' : '封面视图'}
                    aria-pressed={Boolean(i) === list}
                    className="grid size-8 place-items-center rounded-sm aria-pressed:bg-accent-soft aria-pressed:text-accent"
                    onClick={() => {
                      setList(Boolean(i));
                      writeStorage('list', Boolean(i));
                    }}
                  >
                    <Icon size={16} />
                  </button>
                ))}
              </div>
            </div>
          )}
          <ul className={list ? 'shelf-list' : 'shelf-grid'}>
            {data.books.map((raw) => {
              const book = view(raw);
              const progress = percent(book);
              return (
                <li key={book.id} className="shelf-item">
                  {selected && (
                    <label className="absolute inset-0 z-10 cursor-pointer rounded-md has-[:checked]:ring-2 has-[:checked]:ring-accent">
                      <input
                        className="absolute top-2 right-2 size-5 accent-accent"
                        type="checkbox"
                        aria-label={'选择 ' + book.title}
                        checked={selected.includes(book.id)}
                        disabled={moving}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked ? [...selected, book.id] : selected.filter((id) => id !== book.id),
                          )
                        }
                      />
                    </label>
                  )}
                  <Link
                    {...readerLink(book)}
                    tabIndex={selected ? -1 : undefined}
                    title={book.title}
                    className="shelf-link"
                  >
                    <BookCover book={book} />
                    <div className="book-info">
                      <h3>{book.title}</h3>
                      {list && (
                        <p>
                          {[
                            book.author,
                            book.format.toUpperCase(),
                            book.online?.source ?? formatBytes(book.size),
                            data.groups.find((g) => g.id === book.groupId)?.name,
                          ]
                            .filter(Boolean)
                            .join('　')}
                        </p>
                      )}
                      <p>
                        {book.online &&
                        (book.online.additions ||
                          book.online.job ||
                          book.online.failure ||
                          book.online.saved > 0 ||
                          !book.readAt)
                          ? downloadLabel(book, workspaceId)
                          : book.readAt
                            ? progress === 100
                              ? '已读完'
                              : '已读 ' + progress + '%'
                            : book.author || '未读'}
                      </p>
                      {book.readAt && (
                        <div className="book-meter">
                          <span style={{ width: progress + '%' }} />
                        </div>
                      )}
                    </div>
                  </Link>
                  {!selected && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button className="book-more" aria-label={'管理 ' + book.title}>
                          <Ellipsis size={17} />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {book.online && (
                          <>
                            <div className="max-w-56 break-words px-2 py-2 text-xs text-muted-foreground">
                              {book.online.source}　已缓存 {book.online.cached} / {book.sections} 章
                              {!book.online.enabled && <p>书源已停用，仍可阅读缓存</p>}
                              {book.online.failure && <p className="text-warning">{book.online.failure}</p>}
                              {book.online.followError && (
                                <p className="text-warning">{book.online.followError}</p>
                              )}
                            </div>
                            {writable && (
                              <>
                                <DropdownMenuItem
                                  disabled={!!updating}
                                  onSelect={() => void manage(book, 'follow')}
                                >
                                  <Bell size={15} />
                                  {book.online.following ? '取消追更' : '开启追更'}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={!book.online.enabled || !!updating}
                                  onSelect={() => void manage(book, 'refresh')}
                                >
                                  <RefreshCw size={15} />
                                  检查更新
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => setEdition(book)}>
                                  <ArrowLeftRight size={15} />
                                  切换书源
                                </DropdownMenuItem>
                                {book.online.downloadAllowed && (
                                  <DropdownMenuItem asChild>
                                    <Link to="/books?view=downloads">
                                      <Download size={15} />
                                      下载管理
                                    </Link>
                                  </DropdownMenuItem>
                                )}
                                {book.online.job && book.online.owner === workspaceId ? (
                                  <DropdownMenuItem onSelect={() => void manage(book, 'pause')}>
                                    <Pause size={15} />
                                    暂停下载
                                  </DropdownMenuItem>
                                ) : (
                                  book.online.downloadAllowed &&
                                  book.online.saved < book.sections - book.online.locked && (
                                    <DropdownMenuItem
                                      disabled={!book.online.enabled || !!updating}
                                      onSelect={() => void manage(book, 'cache')}
                                    >
                                      <Download size={15} />
                                      {book.online.saved
                                        ? '继续下载'
                                        : book.online.locked
                                          ? '下载公开章节'
                                          : '下载全部章节'}
                                    </DropdownMenuItem>
                                  )
                                )}
                              </>
                            )}
                            {deletable &&
                              book.online.cached > 0 &&
                              !(book.online.job && book.online.owner === workspaceId) && (
                                <DropdownMenuItem onSelect={() => setClearing(book)}>
                                  <Eraser size={15} />
                                  清除本书缓存
                                </DropdownMenuItem>
                              )}
                            <DropdownMenuItem asChild>
                              <a target="_blank" href={book.online.url} rel="noreferrer">
                                <Globe2 size={15} />
                                原站查看
                              </a>
                            </DropdownMenuItem>
                          </>
                        )}
                        {writable && (
                          <DropdownMenuItem onSelect={() => setAction({ type: 'edit', book })}>
                            <Pencil size={15} />
                            编辑与分组
                          </DropdownMenuItem>
                        )}
                        {book.format !== 'pdf' && (
                          <DropdownMenuItem onSelect={() => setSaving(book)}>
                            <Download size={15} />
                            下载与导出
                          </DropdownMenuItem>
                        )}
                        {(!book.online ||
                          (book.online.downloadAllowed &&
                            !book.online.locked &&
                            book.online.exportTxt &&
                            book.online.saved === book.sections)) && (
                          <DropdownMenuItem
                            onSelect={() =>
                              void books.download(book).catch((e) => toast.error(errorMessage(e)))
                            }
                          >
                            <Download size={15} />
                            {book.online ? '导出 TXT' : '下载原文件'}
                          </DropdownMenuItem>
                        )}
                        {deletable && (
                          <DropdownMenuItem
                            className="text-danger"
                            onSelect={() => setAction({ type: 'remove', book })}
                          >
                            <Trash2 size={15} />
                            移出书架
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              );
            })}
          </ul>
          {pages > 1 && (
            <div className="mt-7 flex items-center justify-center gap-4">
              <Button disabled={page === 1} aria-label="上一页" onClick={() => change({ page: page - 1 })}>
                <ChevronLeft size={16} />
              </Button>
              <span className="text-xs tabular-nums">
                {page} / {pages}
              </span>
              <Button disabled={page === pages} aria-label="下一页" onClick={() => change({ page: page + 1 })}>
                <ChevronRight size={16} />
              </Button>
            </div>
          )}
        </>
      )}
      {saving && <SaveBookDialog book={saving} write={writable} close={() => setSaving(undefined)} />}
      {edition && (
        <Suspense fallback={null}>
          <EditionDialog book={edition} close={() => setEdition(undefined)} />
        </Suspense>
      )}
      {clearing && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) setClearing(null);
          }}
        >
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>清除本书缓存</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                清除《{clearing.title}
                》的临时缓存与已下载章节，保留收藏、目录、进度和书签。之后需要联网重新获取正文。
              </DialogDescription>
            </DialogBody>
            <DialogFooter>
              <Button onClick={() => setClearing(null)}>取消</Button>
              <Button variant="destructive" loading={!!updating} onClick={() => manage(clearing, 'clear')}>
                确认清除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {action && (
        <ShelfDialog
          action={action}
          activeGroup={groupId}
          groups={data?.groups ?? []}
          refresh={refresh}
          close={() => setAction(null)}
        />
      )}
    </div>
  );
}
