import { useImperativeHandle, type Ref, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  FolderOpen,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  Search,
  Square,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { getRuntime } from '../../lib/runtime';
import { errorMessage } from '../../lib/http';
import { SiteDownload } from './SiteDownload';
import { BookPanel } from './BookPanel';
import { ReadingVersions, useReadingVersion } from './ReadingVersions';
import { sourceApi, type Choice, type Hit, type OriginCatalog, type OriginChapter, type Site } from './sources';
import { OriginDirectory, type Section } from './originDirectory';
import { catalogFile, pageForChapter, publicAddress } from './originPolicy';
import { normalize } from './sourcePolicy';
import { canIsolate, currentSiteUrl, printSiteChapter, SiteLink, systemBrowser } from './SiteAccess';

const visibleCount = 30;
type Props = {
  site: Site;
  book: Hit;
  catalog: OriginCatalog;
  first: OriginChapter[];
  current?: OriginChapter;
  remember: (chapter: OriginChapter) => void;
  refresh: () => void;
  initialSave: boolean;
  resumeId?: string;
  known: Choice[];
  commands: Ref<{ read: () => void; download: () => void }>;
};

async function saveCatalog(site: Site, book: Hit, entries: OriginChapter[], signal: AbortSignal) {
  const blob = await catalogFile(site, book, entries, signal);
  if (signal.aborted) return;
  const dest = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = dest;
  link.download = book.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 100) + ' - 章节目录.html';
  link.click();
  setTimeout(() => URL.revokeObjectURL(dest), 60000);
}

type Mode = 'contents' | 'save';

// Website access and explicit local copies are separate. Only the current
// directory and short-lived catalogue ticket live in this dialog.
export function OriginReader({
  site,
  book,
  catalog,
  first,
  current,
  remember,
  refresh,
  initialSave,
  resumeId,
  known,
  commands,
}: Props) {
  const saveArea = useRef<HTMLDivElement>(null);
  function showSave() {
    setMode('save');
    requestAnimationFrame(() => {
      saveArea.current?.querySelector<HTMLElement>('.book-original')?.focus({ preventScroll: true });
      saveArea.current?.scrollIntoView({ block: 'start' });
    });
  }
  const [mode, setMode] = useState<Mode>(initialSave ? 'save' : 'contents');
  const initialPage = Math.min(
    catalog.pages,
    Math.max(1, catalog.startPage > 1 ? catalog.startPage : current?.page || 1),
  );
  const [page, setPage] = useState(initialPage);
  const [jump, setJump] = useState('');
  const [filter, setFilter] = useState('');
  const [all, setAll] = useState(false);
  const [offset, setOffset] = useState(0);
  const [pending, setPending] = useState('');
  const [printing, setPrinting] = useState(false);
  const [failed, setFailed] = useState('');
  const [revision, setRevision] = useState(0);
  const [active, setActive] = useState(current);
  const listBox = useRef<HTMLDivElement>(null);
  const [spotlight, setSpotlight] = useState<{ url: string }>();
  const [permission, setPermission] = useState('');
  const [directory] = useState(() => new OriginDirectory(site, book.url, catalog, first));
  const currentRequest = useRef<AbortController | null>(null);
  const isolated = canIsolate(site);
  const windows = isolated && getRuntime().platform === 'windows';
  const complete = directory.complete;
  const range = directory.page(page) ?? [];
  const activeUrl = current?.url || active?.url || book.startUrl || '';
  const selected = directory.find(activeUrl);
  const confirmed = !!selected && permission === selected.url;
  const term = normalize(filter);
  const filtered = useMemo(() => {
    const candidates = all || term ? directory.all() : range;
    return term ? candidates.filter((c) => c.searchKey.includes(term)) : candidates;
  }, [directory, revision, all, term, range]);
  const pageCount = Math.ceil(filtered.length / visibleCount);
  const blocked = !!pending || printing;
  const pageLabel = (n: number) =>
    '第 ' + ((n - 1) * catalog.pageSize + 1) + ' – ' + Math.min(n * catalog.pageSize, catalog.total) + ' 章';
  const error = (e: unknown) => (e instanceof Error ? errorMessage(e) : String(e));
  useLayoutEffect(() => {
    if (!spotlight || mode !== 'contents') return;
    const box = listBox.current;
    const row = box?.querySelector<HTMLElement>('.is-target');
    if (!row || !box) return;
    box.scrollTop +=
      row.getBoundingClientRect().top -
      box.getBoundingClientRect().top -
      (box.clientHeight - row.clientHeight) / 2;
    row.scrollIntoView({ block: 'nearest' });
  }, [spotlight, mode]);
  function selectRow(chapter: Section) {
    setSpotlight({ url: chapter.url });
    setPage(chapter.page);
    setAll(false);
    setFilter('');
    setJump('');
    setOffset(Math.floor(((chapter.number - 1) % catalog.pageSize) / visibleCount));
  }
  async function load(n: number, signal: AbortSignal) {
    const cached = directory.page(n);
    if (cached) return cached;
    const data = await sourceApi.catalog(site.id, catalog.ticket, n, signal);
    if (signal.aborted) throw new Error('已取消');
    if (data.page !== n) throw new Error('页码不匹配，请刷新目录');
    const items = directory.add(n, data.chapters);
    setRevision((v) => v + 1);
    return items;
  }
  function stop() {
    currentRequest.current?.abort();
    currentRequest.current = null;
    setPending('');
  }
  async function task(label: string, work: (signal: AbortSignal) => Promise<void>) {
    stop();
    const controller = new AbortController();
    currentRequest.current = controller;
    setFailed('');
    setPending(label);
    try {
      await work(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) setFailed(error(e));
    } finally {
      if (currentRequest.current === controller) {
        currentRequest.current = null;
        setPending('');
      }
    }
  }
  function go(n: number, idx = 0) {
    if (n < 1 || n > catalog.pages) return;
    void task('读取目录', async (signal) => {
      const list = await load(n, signal);
      if (signal.aborted) return;
      const row = list[idx];
      if (!row) throw new Error('目录有变动，未找到该章');
      selectRow(row);
    });
  }
  useEffect(() => {
    const url = activeUrl;
    void task('定位章节', async (signal) => {
      const rows = await load(initialPage, signal);
      if (signal.aborted) return;
      const match = rows.find((c) => c.url === url);
      if (match) {
        setActive(match);
        selectRow(match);
      }
    });
    return () => currentRequest.current?.abort();
  }, []);
  function openChapter(c: Section) {
    setActive(c);
    remember(c);
    setPermission('');
  }
  function jumpTo() {
    const target = pageForChapter(Number(jump), catalog.total, catalog.pageSize);
    if (!target) {
      setFailed('请输入 1 到 ' + catalog.total + ' 之间的章节序号');
      return;
    }
    go(target.page, target.offset);
  }
  function collectAll(download: boolean, find?: string, range?: [number, number]) {
    void task('读取目录', async (signal) => {
      const first = range ? Math.ceil(range[0] / catalog.pageSize) : 1;
      const last = range ? Math.ceil(range[1] / catalog.pageSize) : catalog.pages;
      if (!(first >= 1 && last >= first && last <= catalog.pages)) throw new Error('所选范围不在目录内');
      for (let n = first; n <= last; n++) {
        if (signal.aborted) return;
        setPending('读取目录 ' + (n - first + 1) + ' / ' + (last - first + 1));
        await load(n, signal);
        if (signal.aborted) return;
        const item = find ? directory.find(find) : undefined;
        if (item) {
          selectRow(item);
          openChapter(item);
          setMode('contents');
          return;
        }
      }
      if (range) return;
      if (find) throw new Error('在本书目录中没有找到该章，请确认网站与作品');
      if (download) {
        if (directory.size !== catalog.total)
          throw new Error('目录已更新，当前只有 ' + directory.size + ' 条。请刷新后再保存完整目录。');
        setPending('生成可离线查阅的目录');
        await saveCatalog(site, book, directory.all(), signal);
      } else {
        setAll(true);
        setOffset(0);
      }
    });
  }
  async function sync() {
    try {
      const url = await currentSiteUrl(site);
      const target = publicAddress(site, url);
      if (!target?.chapter) {
        toast.info('请先在原站打开本书的章节');
        return;
      }
      const match = directory.find(target.url);
      if (!match) {
        if (
          (target.url.startsWith('https://chun18.com/') && !target.url.startsWith(book.url + '/')) ||
          complete
        ) {
          setFailed('当前原站章节不属于这本书');
          return;
        }
        collectAll(false, target.url);
        return;
      }
      selectRow(match);
      openChapter(match);
      toast.success('已同步到 ' + match.title);
    } catch (e) {
      setFailed(error(e));
    }
  }
  async function save() {
    if (!selected || selected.locked || !confirmed || blocked) return;
    setFailed('');
    setPrinting(true);
    try {
      const out = await printSiteChapter(site, catalog.ticket, selected.page, selected.url);
      if (out) toast.success(out === 'pdf' ? '已保存当前章 PDF' : '已打开系统打印窗口');
      setPermission('');
    } catch (e) {
      setFailed(error(e));
    } finally {
      setPrinting(false);
    }
  }
  async function readInBrowser() {
    const item = selected ?? (!activeUrl ? directory.at(1) : undefined);
    const url = item?.url || activeUrl || book.url;
    try {
      await systemBrowser(site, url);
      if (item) openChapter(item);
    } catch (e) {
      toast.error(error(e));
    }
  }
  const versions = useReadingVersion(site, book, catalog, directory);
  const embedded = isolated && site.capabilities.embeddedReader;
  const [panel, setPanel] = useState<Section>();
  const [inlineAt, setInlineAt] = useState<Section>();
  function showPanel(c?: Section) {
    if (!c) {
      versions.reveal('当前章还未载入，请先定位或选择一个章节。');
      return;
    }
    setInlineAt(c);
    setPanel(c);
  }
  function advance(delta: number) {
    const cursor = inlineAt ?? panel;
    if (!cursor) return;
    const target = pageForChapter(cursor.number + delta, catalog.total, catalog.pageSize);
    if (!target) return;
    void task('读取下一段目录', async (signal) => {
      const entries = await load(target.page, signal);
      if (!signal.aborted) showPanel(entries[target.offset]);
    });
  }
  function read(c?: Section) {
    if (versions.active) {
      versions.open(
        c?.title ?? (book.startUrl && book.startUrl === selected?.url ? selected.title : undefined),
      );
      return;
    }
    if (embedded) showPanel(c ?? selected ?? (activeUrl ? undefined : directory.at(1)));
    else versions.reveal('请选择或导入含正文的版本，目录本身不能用于离线阅读。');
  }
  useImperativeHandle(commands, () => ({
    read: () => read(),
    download: () => {
      if (site.capabilities.publicArticle) showSave();
      else if (versions.active) versions.save();
      else {
        setMode('save');
        versions.reveal('要下载整本小说，请选择可保存的正文版本。下方也可单独保存目录。');
      }
    },
  }));
  const previous = selected && directory.at(selected.number - 1);
  const next = selected && directory.at(selected.number + 1);
  return (
    <section className="origin-reader">
      <ReadingVersions
        site={site}
        book={book}
        catalog={catalog}
        known={known}
        versions={versions}
        embedded={embedded}
        embed={() => showPanel(selected ?? (activeUrl ? undefined : directory.at(1)))}
      />
      {panel && (
        <BookPanel
          site={site}
          alternative={{
            label: versions.active ? '阅读已选版本' : '选择阅读版本',
            run: () => {
              if (versions.active) versions.open();
              else versions.reveal('可打开已有版本，或导入你有权使用的文件。');
            },
          }}
          title={book.title + ' · ' + (inlineAt?.title ?? panel.title)}
          url={panel.url}
          ticket={catalog.ticket}
          page={panel.page}
          close={() => {
            setPanel(undefined);
            setInlineAt(undefined);
            setMode('contents');
          }}
          changed={(url) => {
            const seen = directory.find(url);
            if (seen) {
              setInlineAt(seen);
              openChapter(seen);
              selectRow(seen);
            }
          }}
          controls={
            <>
              <Button
                size="sm"
                disabled={blocked || !inlineAt || inlineAt.number <= 1}
                onClick={() => advance(-1)}
              >
                上一章
              </Button>
              <Button
                size="sm"
                disabled={blocked || !inlineAt || inlineAt.number >= catalog.total}
                onClick={() => advance(1)}
              >
                下一章
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setPanel(undefined);
                  setMode('contents');
                }}
              >
                目录
              </Button>
            </>
          }
        />
      )}
      <div className="origin-tabs">
        <button aria-pressed={mode === 'contents'} onClick={() => setMode('contents')}>
          <BookOpen size={15} />
          章节目录
        </button>
        <button aria-pressed={mode === 'save'} onClick={showSave}>
          <Download size={15} />
          下载与保存
        </button>
        <span>{catalog.total} 章</span>
      </div>
      {activeUrl && (
        <div className="site-current">
          <div className="site-current-name">
            <small>当前章节</small>
            <strong>{selected?.title || active?.title || '链接中的章节'}</strong>
            {selected?.locked && <span className="access-badge">原站验证</span>}
          </div>
          <div className="origin-actions">
            {previous && (
              <button onClick={() => read(previous)}>
                <ChevronLeft size={14} />
                上一章
              </button>
            )}
            {selected && selected.number > 1 && !previous && (
              <button disabled={blocked} onClick={() => go(selected.page - 1, catalog.pageSize - 1)}>
                加载上一章
              </button>
            )}
            {selected ? (
              <button
                onClick={() => {
                  selectRow(selected);
                  setMode('contents');
                }}
              >
                定位
              </button>
            ) : (
              <button disabled={blocked} onClick={() => collectAll(false, activeUrl)}>
                查找所在章节
              </button>
            )}
            {next && (
              <button onClick={() => read(next)}>
                下一章
                <ChevronRight size={14} />
              </button>
            )}
            {selected && selected.number < catalog.total && !next && (
              <button disabled={blocked} onClick={() => go(selected.page + 1)}>
                加载下一章
              </button>
            )}
            {isolated && (
              <button disabled={blocked} onClick={sync}>
                <RefreshCw size={13} />
                同步当前章
              </button>
            )}
          </div>
        </div>
      )}
      {mode === 'contents' ? (
        <>
          <div className="origin-controls">
            {catalog.pages > 1 && (
              <select
                className="mini-select"
                aria-label="目录区间"
                value={all ? 0 : page}
                disabled={blocked}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (n) go(n);
                  else {
                    setAll(true);
                    setOffset(0);
                  }
                }}
              >
                {complete && <option value={0}>全部章节</option>}
                {Array.from({ length: catalog.pages }, (_, i) => (
                  <option value={i + 1} key={i}>
                    {pageLabel(i + 1)}
                  </option>
                ))}
              </select>
            )}
            <form
              className="chapter-jump"
              onSubmit={(e) => {
                e.preventDefault();
                jumpTo();
              }}
            >
              <Input
                type="number"
                aria-label="跳转章节序号"
                min={1}
                max={catalog.total}
                placeholder="章节序号"
                value={jump}
                onChange={(e) => setJump(e.target.value)}
              />
              <Button size="sm" type="submit" disabled={blocked || !jump}>
                跳转
              </Button>
            </form>
          </div>
          <div className="origin-find">
            <Search size={15} />
            <Input
              type="search"
              aria-label="查找章节"
              placeholder={complete ? '搜索整本书的章节' : '查找已载入的章节'}
              value={filter}
              maxLength={100}
              onChange={(e) => {
                setFilter(e.target.value);
                setOffset(0);
              }}
            />
            {!complete && (
              <button disabled={blocked} onClick={() => collectAll(false)}>
                加载全目录
              </button>
            )}
          </div>
          <div ref={listBox} className="origin-list" key={page + '-' + offset + '-' + filter}>
            {filtered.slice(visibleCount * offset, visibleCount * (offset + 1)).map((c) => (
              <button
                type="button"
                key={c.url}
                className={
                  (activeUrl === c.url ? 'is-current ' : '') + (spotlight?.url === c.url ? 'is-target' : '')
                }
                onClick={() => read(c)}
              >
                <span>{c.title}</span>
                {c.locked ? (
                  <small>
                    <LockKeyhole size={12} />
                    原站验证
                  </small>
                ) : (
                  <ChevronRight className="ml-auto shrink-0" size={14} />
                )}
              </button>
            ))}
            {!pending && !filtered.length && (
              <p className="py-3 text-sm text-muted-foreground">
                未找到该章节{complete ? '' : '，可加载全目录后再查'}
              </p>
            )}
          </div>
          {filtered.length > 0 && pageCount > 1 && (
            <div className="reader-pager origin-pager">
              <Button
                size="sm"
                disabled={blocked || (!offset && (term !== '' || all || page === 1))}
                onClick={() => (offset ? setOffset(offset - 1) : go(page - 1, catalog.pageSize - 1))}
              >
                上一页
              </Button>
              <span>
                {offset + 1} / {pageCount}
              </span>
              <Button
                size="sm"
                disabled={
                  blocked || (offset + 1 === pageCount && (term !== '' || all || page === catalog.pages))
                }
                onClick={() => (offset + 1 < pageCount ? setOffset(offset + 1) : go(page + 1))}
              >
                下一页
              </Button>
            </div>
          )}
          <small className="origin-note">
            {versions.active
              ? '点击章节将按章名匹配所选版本，阅读进度独立保存。'
              : embedded
                ? '点击章节在书架内显示原站页面，访问权限由原站核对。'
                : '点击章节可选择正文版本，原站页面需单独打开。'}
            <SiteLink
              site={site}
              className="text-accent"
              url={activeUrl || first[0]?.url || book.url}
              onOpen={() => {
                const item = selected ?? directory.at(1);
                if (item) openChapter(item);
              }}
            >
              {activeUrl ? '在独立窗口打开当前章' : '在独立窗口打开首章'}
            </SiteLink>
            {isolated && (
              <button type="button" className="text-accent" onClick={readInBrowser}>
                {activeUrl ? '用系统浏览器打开当前章' : '用系统浏览器打开首章'}
              </button>
            )}
          </small>
        </>
      ) : (
        <div className="origin-saves" ref={saveArea}>
          {site.capabilities.publicArticle && (
            <SiteDownload
              resumeId={resumeId}
              book={book}
              site={site}
              catalog={catalog}
              directory={directory}
              current={selected ?? (!activeUrl ? directory.at(1) : undefined)}
              isolated={isolated}
              blocked={blocked}
              loadAll={(range) => collectAll(false, undefined, range)}
            />
          )}
          <details open={!site.capabilities.publicArticle} className="origin-other">
            <summary>其他保存方式</summary>
            <h4>
              <FileText size={17} />
              另存当前章节
            </h4>
            {isolated && (
              <div className="origin-actions">
                <SiteLink
                  site={site}
                  url={activeUrl || first[0]?.url || book.url}
                  onOpen={() => {
                    const item = selected ?? directory.at(1);
                    if (item) openChapter(item);
                  }}
                >
                  在原站打印窗口打开{activeUrl ? '当前章' : '首章'}
                </SiteLink>
              </div>
            )}
            {isolated ? (
              <>
                {selected?.locked ? (
                  <p>此章标明需要原站验证。请在官方平台确认可用的离线阅读方式。</p>
                ) : (
                  <>
                    <p>
                      {selected
                        ? '在应用的原站窗口打开此章，确认已完整显示，返回后保存。'
                        : '先从目录打开要保存的公开章节。'}
                      {windows
                        ? '将按原站打印版式保存 PDF，文件仅保存在你选择的位置。'
                        : '请在系统打印窗口中选择另存为 PDF。'}
                    </p>
                    {selected && (
                      <label>
                        <input
                          type="checkbox"
                          checked={confirmed}
                          disabled={printing}
                          onChange={(e) => setPermission(e.target.checked ? selected.url : '')}
                        />
                        已确认我有权保存当前章
                      </label>
                    )}
                    <Button
                      size="sm"
                      loading={printing}
                      disabled={blocked || !selected || !confirmed}
                      onClick={save}
                    >
                      <Download size={15} />
                      {windows ? '保存当前章 PDF' : '打印或另存为 PDF'}
                    </Button>
                  </>
                )}
              </>
            ) : (
              <p>
                另存为 PDF 需在浏览器中操作。打开有权保存的章节后，可用原站下载功能或浏览器的「打印 → 另存为
                PDF」。会员内容请使用原站提供的离线方式。
              </p>
            )}
            <h4>
              <FolderOpen size={17} />
              保存章节目录
            </h4>
            <p>
              导出可离线查找的 HTML 目录，包含原站链接，不含正文。
              {!complete ? '保存全目录会按顺序补齐缺少的目录页。' : ''}
            </p>
            <div className="origin-actions">
              <Button size="sm" disabled={blocked} onClick={() => collectAll(true)}>
                <ArrowDownToLine size={14} />
                保存全目录
              </Button>
              {!complete && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={blocked}
                  onClick={() =>
                    void task('生成已载入的目录', (signal) => saveCatalog(site, book, directory.all(), signal))
                  }
                >
                  仅保存已载入的 {directory.size} 章
                </Button>
              )}
            </div>
          </details>
        </div>
      )}
      {pending && (
        <div className="origin-progress" role="status">
          <LoaderCircle size={14} className="animate-spin" />
          {pending}
          <Button size="sm" variant="ghost" onClick={stop}>
            <Square size={13} />
            停止
          </Button>
        </div>
      )}
      {failed && (
        <div className="origin-progress" role="alert">
          {failed}
          <Button size="sm" onClick={refresh}>
            刷新目录
          </Button>
        </div>
      )}
    </section>
  );
}
