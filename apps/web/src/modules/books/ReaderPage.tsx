import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ArrowLeftRight,
  Bookmark,
  BookmarkCheck,
  ChevronLeft,
  ChevronRight,
  Download,
  List,
  Maximize2,
  Minimize2,
  Type,
} from 'lucide-react';
import { toast } from 'sonner';
import { ErrorState } from '../../components/ui/error-state';
import { errorMessage } from '../../lib/api';
import type { SystemInfo } from '../../lib/types';
import { books, type Book, type Chapter, type Mark } from './api';
import type { PrintSheet } from './siteEdition';
import { localProgress, percent, readStorage, scrollFraction, writeStorage } from './reading';
import { ReaderPanels, defaults, themes, type Panel, type Settings } from './ReaderPanels';
import { useProgress } from './useProgress';
import { usePersonal } from '../groups/personal/usePersonal';
import { readingView, personalMarks, editMark } from '../groups/personal/books';
import { prefKey } from '../groups/personal/protocol';
import type { Replica } from '../groups/personal/replica';
import { isDevice, deviceStore } from './deviceStore';
import { SaveBookDialog, localShelf } from './DeviceLibrary';
import { exportLocalBook } from './deviceTransfer';
import './reader.css';

const PdfPage = lazy(() => import('./PdfPage'));
function Paper({ sheet, index }: { sheet: PrintSheet; index: number }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    const u = URL.createObjectURL(sheet.data);
    setSrc(u);
    return () => URL.revokeObjectURL(u);
  }, [sheet]);
  return (
    <img
      className="edition-paper"
      alt={'正文第 ' + (index + 1) + ' 页'}
      width={sheet.width}
      height={sheet.height}
      style={{ aspectRatio: sheet.width + '/' + sheet.height }}
      loading="lazy"
      decoding="async"
      src={src || undefined}
    />
  );
}
const Text = memo(function Text({ chapter }: { chapter: Chapter }) {
  return (
    <article>
      <h1>{chapter.title}</h1>
      {chapter.sheets?.length ? (
        <div className="edition-paper-roll" aria-label="图文正文">
          {chapter.sheets.map((sheet, index) => (
            <Paper sheet={sheet} index={index} key={chapter.section + '-' + index} />
          ))}
        </div>
      ) : chapter.text.split('\n', 385).length > 384 ? (
        <div className="whitespace-pre-wrap">{chapter.text}</div>
      ) : (
        chapter.text
          .trimEnd()
          .split('\n')
          .map((p, i) => <p key={i}>{p}</p>)
      )}
    </article>
  );
});

function chapterQuery(id: string, section: number) {
  return {
    queryKey: ['book-chapter', id, section],
    queryFn: ({ signal }: { signal: AbortSignal }) => books.chapter(id, section, signal),
    gcTime: 45000,
    staleTime: Infinity,
  };
}

// Scrubbing a long book should not fetch every chapter crossed by the thumb.
function ReaderProgress({
  section,
  sections,
  fraction,
  jump,
}: {
  section: number;
  sections: number;
  fraction: number;
  jump: (to: number) => void;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  const dragging = useRef(false);
  function finish() {
    dragging.current = false;
    if (preview !== null && preview !== section) jump(preview);
    setPreview(null);
  }
  const value = preview ?? section;
  return (
    <div className="reader-progress">
      <input
        aria-label="阅读进度"
        type="range"
        min={0}
        max={Math.max(0, sections - 1)}
        value={value}
        disabled={sections < 2}
        onPointerDown={(e) => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerUp={finish}
        onPointerCancel={() => {
          dragging.current = false;
          setPreview(null);
        }}
        onBlur={finish}
        onChange={(e) => (dragging.current ? setPreview(Number(e.target.value)) : jump(Number(e.target.value)))}
      />
      <small>
        {sections
          ? value +
            1 +
            ' / ' +
            sections +
            '　' +
            percent({ sections, section: value, fraction: preview === null ? fraction : 0 }) +
            '%'
          : '加载中'}
      </small>
    </div>
  );
}

const EditionDialog = lazy(() => import('./EditionDialog'));
export default function ReaderPage({ system, offline = false }: { system?: SystemInfo; offline?: boolean }) {
  const { id = '' } = useParams();
  const { state } = useLocation();
  const device = isDevice(id);
  const sync = usePersonal();
  const personal = device || offline ? undefined : sync.data;
  const back = offline ? '/' : '/books' + (state?.shelf ?? (device ? localShelf : ''));
  const writable = device || (system?.permissions?.write ?? true);
  const info = useQuery({
    queryKey: ['book-detail', id],
    enabled: !offline || device,
    queryFn: ({ signal }) => books.get(id, signal),
    gcTime: 0,
    staleTime: Infinity,
  });
  if (offline && !device) return <Link to="/">返回本机书架</Link>;
  if (!device && sync.waiting) return (
    <main className="space-y-3 p-5 text-sm">
      <Link to={back} replace>返回书架</Link>
      <p role="status">{sync.message || '正在核对个人同步身份…'}</p>
      <Link className="text-accent" to="/groups/sync?view=personal">查看个人同步</Link>
    </main>
  );
  if (!info.data)
    return (
      <main className="p-5">
        <Link to={back} replace>
          返回书架
        </Link>
        {info.isError ? (
          <ErrorState message={errorMessage(info.error)} onRetry={() => void info.refetch()} />
        ) : (
          <p className="py-16 text-center" role="status">
            正在打开…
          </p>
        )}
      </main>
    );
  const initial = personal ? readingView(info.data, personal) : writable ? info.data : localProgress(info.data);
  return (
    <Reader
      key={id + (personal ? sync.me?.bindingId : '')}
      personal={personal}
      book={
        Number.isInteger(state?.chapter) && state.chapter >= 0 && state.chapter < info.data.sections
          ? { ...initial, section: state.chapter, fraction: 0 }
          : initial
      }
      back={back}
      writable={writable}
      deletable={!!personal || device || (writable && (system?.permissions?.delete ?? true))}
    />
  );
}

interface Props {
  personal?: Replica;
  book: Book;
  back: string;
  writable: boolean;
  deletable: boolean;
}
function Reader({ book, back, writable, deletable, personal }: Props) {
  const { id } = book;
  const pdf = book.format === 'pdf';
  const isEdition = isDevice(id) && 'edition' in book && !!book.edition;
  const canDownload =
    !isDevice(id) ||
    ('complete' in book &&
      book.complete === true &&
      (isEdition || ('allowTextExport' in book && book.allowTextExport === true)));
  const saveLabel = isEdition ? '导出 EPUB' : isDevice(id) ? '导出 TXT' : '下载与导出';
  const navigate = useNavigate();
  const client = useQueryClient();
  const [section, setSection] = useState(book.section);
  const [sections, setSections] = useState(book.sections);
  const [fraction, setFraction] = useState(book.fraction);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [edition, setEdition] = useState(false);
  const [showSave, setShowSave] = useState(false);
  const [focus, setFocus] = useState(false);
  const [settings, setSettings] = useState<Settings>(() => {
    const initial = {
      ...defaults,
      theme: document.documentElement.dataset.theme === 'dark' ? ('night' as const) : defaults.theme,
    };
    if (personal) {
      const prefs = personal.get('preference', prefKey('reader'))?.value;
      return prefs && 'theme' in prefs ? prefs : initial;
    }
    return { ...initial, ...readStorage('settings', initial) };
  });
  const [rendered, setRendered] = useState(-1);
  const scrollBox = useRef<HTMLDivElement>(null);
  const pendingFraction = useRef(book.fraction);
  const touch = useRef<[number, number] | null>(null);
  const save = useProgress(id, writable, personal);
  const chapter = useQuery({ ...chapterQuery(id, section), enabled: !pdf });
  const fallback = useQuery({
    queryKey: ['book-original-link', id, section],
    queryFn: ({ signal }) =>
      books.contents(id, section, '', signal).then((items) => {
        const value = items[0];
        if (value?.section !== section || !value.url || !book.online) return '';
        const dest = new URL(value.url);
        return /^https?:$/.test(dest.protocol) && dest.origin === new URL(book.online.url).origin
          ? dest.href
          : '';
      }),
    enabled: !!book.online && chapter.isError,
    retry: false,
    gcTime: 0,
  });
  const marks = useQuery({ queryKey: ['book-marks', id], queryFn: () => books.marks(id), gcTime: 0, enabled: !personal });
  const unit = pdf ? '页' : isEdition ? '章' : '节';
  const visibleMarks = personal ? personalMarks(personal, id, sections, unit) : marks.data ?? [];
  const here = visibleMarks.find((m) => m.section === section && Math.abs(m.fraction - fraction) < 0.001);
  const ready = pdf ? rendered === section : !!chapter.data;
  const paper = !!chapter.data?.sheets?.length;
  const title = pdf ? '第 ' + (section + 1) + ' 页' : (chapter.data?.title ?? '');
  const [, background, color] = themes[settings.theme] || themes.paper;
  const current = { sections, section, fraction };

  const onPdf = useCallback(
    (count: number) => {
      setSections(count);
      setSection((s) => Math.min(s, count - 1));
      setRendered(Math.min(section, count - 1));
    },
    [section],
  );

  function update(value: number) {
    pendingFraction.current = value;
    setFraction(value);
    save({ section, sections, fraction: value });
  }

  function restore(value: number) {
    const el = scrollBox.current;
    if (!el || !ready || !sections) return;
    el.scrollTop = value * Math.max(0, el.scrollHeight - el.clientHeight);
    update(value);
  }

  useLayoutEffect(() => {
    if (ready) restore(pendingFraction.current);
  }, [section, ready, sections, settings, focus]);

  useEffect(() => {
    if (pdf || !ready) return;
    if (isEdition) {
      // Large sheets are lazy decoded. Keep a single adjacent chapter instead
      // of retaining many chapters during rapid navigation.
      client.removeQueries({
        queryKey: ['book-chapter', id],
        type: 'inactive',
        predicate: (q) => Math.abs(Number(q.queryKey[2]) - section) > 1,
      });
      if (paper || ('edition' in book && (book.edition as import('./siteEdition').Edition)?.sheets)) return;
    }
    if (section + 1 >= sections) return;
    const timer = setTimeout(() => {
      void client.prefetchQuery(chapterQuery(id, section + 1));
    }, 450);
    return () => clearTimeout(timer);
  }, [pdf, ready, section, sections, id, client, isEdition, paper]);

  function jump(target: number, offset = 0) {
    if (target < 0 || target >= sections) return;
    setPanel(null);
    if (target === section) {
      restore(offset);
      return;
    }
    pendingFraction.current = offset;
    setFraction(offset);
    setSection(target);
    if (pdf) setRendered(-1);
  }

  function turn(direction: -1 | 1) {
    const el = scrollBox.current;
    if (!el || !ready) return;
    const end = el.scrollHeight - el.clientHeight;
    if (direction > 0 && el.scrollTop >= end - 1) {
      if (section + 1 === sections) update(1);
      else jump(section + 1);
    } else if (direction < 0 && el.scrollTop <= 1) jump(section - 1, 1);
    else el.scrollBy(0, direction * Math.max(80, el.clientHeight - 64));
  }

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        panel ||
        edition ||
        showSave ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.target as HTMLElement).closest('[role="dialog"],input,select,textarea')
      )
        return;
      if (e.key === 'Escape') {
        if (focus) setFocus(false);
        else navigate(back, { replace: true });
      } else if (e.key === 'ArrowLeft') jump(section - 1);
      else if (e.key === 'ArrowRight') jump(section + 1);
      else if (e.key === 'PageDown' || (e.key === ' ' && !(e.target as HTMLElement).closest('button,a')))
        turn(1);
      else if (e.key === 'PageUp') turn(-1);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });

  async function toggleMark(remove?: Mark) {
    try {
      if (personal) {
        if (!editMark(personal, id, remove ? { ...remove, sections } : current, !!remove)) {
          throw new Error('个人记录不可用，请重新确认身份');
        }
      } else {
        const label = Array.from(title.replace(/\s+/g, ' ').trim()).slice(0, 150).join('') || '正文';
        await books.mark(id, remove ? { ...remove, sections } : { ...current, label }, !!remove);
        await marks.refetch();
      }
      toast.success(remove ? '已删除书签' : '已添加书签', { duration: 1200 });
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }
  const bookmarkLabel = here ? (deletable ? '删除当前位置书签' : '查看书签') : '添加书签';

  return (
    <main className={'reader' + (focus ? ' reader-focus' : '')} style={{ background, color }}>
      <header className="reader-bar">
        <Link to={back} replace aria-label="返回书架">
          <ArrowLeft size={19} />
          <span>书架</span>
        </Link>
        <div className="reader-name">
          <strong>{book.title}</strong>
          <small>{title}</small>
        </div>
        {writable && book.online && (
          <button
            title="切换书源"
            aria-label="切换书源"
            onClick={async () => {
              if (await save.flush()) setEdition(true);
            }}
          >
            <ArrowLeftRight size={18} />
          </button>
        )}
        {canDownload && (
          <button
            aria-label={saveLabel}
            title={saveLabel}
            onClick={() => {
              if (isDevice(id))
                void deviceStore
                  .get(id)
                  .then(exportLocalBook)
                  .catch((e) => toast.error(errorMessage(e)));
              else if (pdf) void books.download(book).catch((e) => toast.error(errorMessage(e)));
              else
                void save.flush().then((ok) => {
                  if (ok) setShowSave(true);
                });
            }}
          >
            <Download size={18} />
          </button>
        )}
        {(writable || personal) && (
          <button
            disabled={!ready}
            aria-label={bookmarkLabel}
            title={bookmarkLabel}
            onClick={() => (here && !deletable ? setPanel('marks') : void toggleMark(here))}
          >
            {here ? <BookmarkCheck size={19} fill="currentColor" fillOpacity=".25" /> : <Bookmark size={19} />}
          </button>
        )}
        <button aria-label="专注阅读" title="专注阅读，点击正文恢复工具栏" onClick={() => setFocus(true)}>
          <Maximize2 size={17} />
        </button>
      </header>
      {showSave && (
        <SaveBookDialog book={{ ...book, ...current }} write={writable} close={() => setShowSave(false)} />
      )}
      {edition && (
        <Suspense fallback={null}>
          <EditionDialog book={book} close={() => setEdition(false)} />
        </Suspense>
      )}
      {focus && (
        <button className="reader-exit" aria-label="退出专注阅读" onClick={() => setFocus(false)}>
          <Minimize2 size={17} />
        </button>
      )}
      <div
        ref={scrollBox}
        className="reader-scroll"
        tabIndex={0}
        aria-label="阅读正文"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (ready && el.scrollHeight > el.clientHeight) {
            const value = scrollFraction(el.scrollTop, el.scrollHeight, el.clientHeight);
            if (value !== pendingFraction.current) update(value);
          }
        }}
        onTouchStart={(e) => {
          const p = e.touches[0];
          touch.current =
            e.touches.length === 1 && p.clientX > 28 && p.clientX < innerWidth - 28
              ? [p.clientX, p.clientY]
              : null;
        }}
        onTouchCancel={() => {
          touch.current = null;
        }}
        onTouchEnd={(e) => {
          if (
            !touch.current ||
            (window.visualViewport?.scale ?? 1) > 1.01 ||
            window.getSelection()?.toString() ||
            (pdf && settings.zoom > 1) ||
            (paper && settings.paperZoom > 1)
          )
            return;
          const dx = e.changedTouches[0].clientX - touch.current[0],
            dy = e.changedTouches[0].clientY - touch.current[1];
          if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 2) jump(section + (dx < 0 ? 1 : -1));
          touch.current = null;
        }}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('button,a') || window.getSelection()?.toString()) return;
          if (focus) setFocus(false);
        }}
      >
        {pdf ? (
          <Suspense fallback={<p role="status">正在打开 PDF…</p>}>
            <PdfPage id={id} section={section} zoom={settings.zoom} ready={onPdf} />
          </Suspense>
        ) : chapter.isError ? (
          <div>
            <ErrorState message={errorMessage(chapter.error)} onRetry={() => void chapter.refetch()} />
            {fallback.data && (
              <div className="pb-8 text-center">
                <a
                  href={fallback.data}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline"
                >
                  在原站打开本章
                </a>
              </div>
            )}
          </div>
        ) : (
          chapter.data && (
            <div
              className={
                'reader-text' +
                (settings.indent ? ' indent-paragraphs' : '') +
                (settings.theme === 'night' ? ' edition-night' : '')
              }
              style={{
                width: paper ? 'calc((100% - 24px) * ' + settings.paperZoom + ')' : undefined,
                maxWidth: paper ? Math.round(550 * settings.paperZoom) : settings.width,
                fontSize: settings.size,
                lineHeight: settings.line,
                fontFamily: settings.serif
                  ? '"Songti SC", STSong, SimSun, "Noto Serif CJK SC", serif'
                  : 'inherit',
              }}
            >
              <Text chapter={chapter.data} />
            </div>
          )
        )}
        {!ready && !chapter.isError && !pdf && (
          <p role="status" className="p-8 text-center">
            正在加载正文…
          </p>
        )}
        {ready && (
          <div className="reader-end">
            {section + 1 < sections ? (
              <button onClick={() => jump(section + 1)}>
                下一{unit}
                <ChevronRight size={16} />
              </button>
            ) : fraction < 1 ? (
              <button
                onClick={() => {
                  restore(1);
                  toast.success('已标记读完');
                }}
              >
                标记读完
              </button>
            ) : (
              <Link to={back} replace>
                已读完，返回书架
              </Link>
            )}
          </div>
        )}
      </div>
      <footer className="reader-bar">
        <button aria-label="目录" onClick={() => setPanel('contents')}>
          <List size={19} />
          <span>目录</span>
        </button>
        <button aria-label="书签列表" onClick={() => setPanel('marks')}>
          <Bookmark size={18} />
          <span>书签</span>
        </button>
        <button aria-label={'上一' + unit} disabled={!section} onClick={() => jump(section - 1)}>
          <ChevronLeft size={20} />
        </button>
        <ReaderProgress {...current} jump={jump} />
        <button aria-label={'下一' + unit} disabled={section + 1 >= sections} onClick={() => jump(section + 1)}>
          <ChevronRight size={20} />
        </button>
        <button aria-label="阅读设置" onClick={() => setPanel('settings')}>
          <Type size={19} />
          <span>设置</span>
        </button>
      </footer>
      {panel && (
        <ReaderPanels
          panel={panel}
          id={id}
          section={section}
          sections={sections}
          pdf={pdf}
          imageChapter={paper}
          close={() => setPanel(null)}
          jump={jump}
          marks={visibleMarks}
          marksError={!personal && marks.error ? errorMessage(marks.error) : ''}
          remove={deletable ? toggleMark : undefined}
          settings={settings}
          setSettings={(value) => {
            setSettings(value);
            if (personal) personal.put('preference', prefKey('reader'), value);
            else writeStorage('settings', value);
          }}
        />
      )}
    </main>
  );
}
