import { useMusic } from './MusicScope';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useOutletContext, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useStore } from 'zustand';
import { toast } from 'sonner';
import { ChevronDown, Music2, Plus, Search as SearchIcon, SlidersHorizontal, X, RefreshCw } from 'lucide-react';
import type { SystemInfo } from '../../lib/types';
import type { MusicSession } from './session';
import { fileTrack, type Library } from './model';
import { type Area, type Drawer, type Section, type View, MusicView } from './ui';
import { musicApi } from './api';
import { Busy } from './SongList';
import { Player } from './Player';
import { Panel } from './Drawers';
import { Discover, LibraryView } from './LibraryViews';
import Search from './Search';
const FolderPicker = lazy(() =>
  import('../media-sources/SourceDirectoryDialog').then((m) => ({ default: m.SourceDirectoryDialog })),
);
const Jobs = __DOWNLOADS__ ? lazy(() => import('./Downloads').then((m) => ({ default: m.Downloads }))) : null;
import { errorMessage } from '../../lib/http';
import { LoaderCircle } from 'lucide-react';
import './music.css';

export default function MusicPage() {
  const { session, library, error, retry } = useMusic();
  if (error && (!session || !library))
    return (
      <section className="mu-empty" role="alert">
        <h2>暂时无法打开音乐库</h2>
        <p>{errorMessage(error)}</p>
        <button onClick={retry}>重试</button>
      </section>
    );
  if (session && library) return <MusicBrowser session={session} library={library} />;
  return (
    <div role="status" className="flex min-h-40 items-center justify-center gap-2">
      <LoaderCircle className="animate-spin" size={16} />
      正在打开音乐库…
    </div>
  );
}

function MusicBrowser({ session, library }: { session: MusicSession; library: Library }) {
  const { jobs } = useMusic();
  const system = useOutletContext<SystemInfo>();
  const location = useLocation(), navigate = useNavigate();
  const requested = new URLSearchParams(location.search).get('source');
  const stationId = requested && library.sources.find(s => s.enabled && !s.needsKey && s.id === requested)?.id;
  const [area, setArea] = useState<Area>(requested ? 'discover' : session.browser.area as Area);
  const [section, setSection] = useState<Section>(session.browser.section as Section);
  const [source, setSource] = useState(requested ? stationId || 'all' : session.browser.source);
  // A keyword from the previous session must not be sent to a newly opened source.
  const [text, setText] = useState(requested ? '' : session.browser.term),
    [query, setQuery] = useState(requested ? '' : session.browser.term);
  const [ime, setIme] = useState(false);
  const [panels, setPanels] = useState<Drawer[]>([]);
  const [folder, setFolder] = useState(false);
  const [drag, setDrag] = useState(false);
  const compact = useStore(session.state, (s) => s.compact);
  const hasSong = useStore(session.state, (s) => !!s.current);
  const pending = useStore(session.state, (s) => s.pending);
  const fail = useStore(session.state, (s) => s.error);
  const root = useRef<HTMLDivElement>(null),
    browser = useRef<HTMLDivElement>(null);
  const scrolling = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null),
    directory = useRef<HTMLInputElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const scrollTop = useRef(0);
  const client = useQueryClient();
  useEffect(() => {
    if (!requested) return;
    if (!stationId) toast('音乐源未启用、需要密钥或当前设备无权访问。');
    navigate('/music', { replace: true });
  }, [requested, stationId, navigate]);
  const playerEntry = location.state?.musicPlayer;
  const expanded = compact && hasSong && !!playerEntry;
  const closePlayer = useCallback(() => {
    if (playerEntry === 'layer') navigate(-1);
    else if (playerEntry === 'arrival') navigate('/music', { replace: true, state: null });
  }, [navigate, playerEntry]);
  useEffect(() => {
    if (playerEntry && !hasSong) closePlayer();
  }, [hasSong, playerEntry, closePlayer]);
  const program = useRef<string | null>(null);
  const active = panels.at(-1);
  const history = useStore(session.personal.store, (s) => s.searches);
  const [showRecent, setShowRecent] = useState(false);
  const downloads = Boolean(__DOWNLOADS__ && library.downloads && system.permissions?.downloads !== false);
  const hostWrite = downloads && system.permissions?.write !== false;

  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    // Handle orientation changes before paint. Sidebar and split-view changes
    // may only resize the container. Never mutate layout inside ResizeObserver.
    const update = () => {
      const compact = node.getBoundingClientRect().width < 675;
      if (compact !== session.state.getState().compact) session.state.setState({ compact });
    };
    update();
    let frame = 0;
    const watch = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width < 675 === session.state.getState().compact || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    });
    watch.observe(node);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      cancelAnimationFrame(frame);
      watch.disconnect();
    };
  }, [session]);
  useEffect(() => {
    const node = root.current;
    const viewport = window.visualViewport;
    const shell = node?.closest<HTMLElement>('.app-shell');
    if (!node || !shell || !viewport || !compact) return;
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const editing =
          node.contains(document.activeElement) && document.activeElement?.matches('input,textarea,select');
        if (editing && viewport.scale === 1 && innerHeight - viewport.height > 130) {
          shell.style.setProperty('--music-visible-height', viewport.height + 'px');
        } else shell.style.removeProperty('--music-visible-height');
      });
    };
    viewport.addEventListener('resize', resize);
    node.addEventListener('focusin', resize);
    node.addEventListener('focusout', resize);
    return () => {
      cancelAnimationFrame(frame);
      shell.style.removeProperty('--music-visible-height');
      viewport.removeEventListener('resize', resize);
      node.removeEventListener('focusin', resize);
      node.removeEventListener('focusout', resize);
    };
  }, [compact]);
  useEffect(() => {
    if (area === 'downloads' && !downloads) setArea('discover');
    if (!['device', 'all', 'host'].includes(source) && !library.sources.some((s) => s.enabled && s.id === source))
      setSource('all');
  }, [downloads, area, source, library.sources]);
  useEffect(() => {
    if (ime || area === 'discover') return;
    if (!text.trim()) {
      setQuery('');
      return;
    }
    const timer = setTimeout(() => setQuery(text.trim()), 45);
    return () => clearTimeout(timer);
  }, [text, ime, area]);
  const view: View = useMemo(() => {
    const reset = () => setPanels([]);
    const go = (a: Area, tab: Section = 'all') => {
      setArea(a);
      setSection(tab);
      setSource('all');
      setText('');
      setQuery('');
      reset();
      setShowRecent(false);
      if (scrolling.current) scrolling.current.scrollTop = 0;
    };
    const site = (next: string) => {
      if (scrolling.current && source === 'all' && !query) scrollTop.current = scrolling.current.scrollTop;
      reset();
      setArea('discover');
      setSource(next);
      setShowRecent(false);
      requestAnimationFrame(() => {
        if (scrolling.current) scrolling.current.scrollTop = next === 'all' && !query ? scrollTop.current : 0;
      });
    };
    return {
      system,
      session,
      library,
      source,
      open: (p) => {
        if (!browser.current?.inert) restore.current = document.activeElement as HTMLElement;
        setPanels((old) => [...old.slice(-7), p]);
        setShowRecent(false);
      },
      reset,
      close: () => setPanels((old) => old.slice(0, -1)),
      closePlayer,
      go,
      site,
      files: (isDir) => (isDir ? directory : file).current?.click(),
      chooseFolder: () => setFolder(true),
      refresh: () => {
        void client.invalidateQueries({ queryKey: ['music', session.workspace] });
      },
      downloads,
      hostWrite,
    };
  }, [system, session, library, source, client, downloads, hostWrite, query, closePlayer]);
  useLayoutEffect(() => {
    if (active || !restore.current) return;
    if (restore.current.isConnected) restore.current.focus({ preventScroll: true });
    restore.current = null;
  }, [active]);
  useEffect(() => {
    const v = location.state?.musicFile;
    if (!v || typeof v.path !== 'string' || program.current === location.key) return;
    program.current = location.key;
    navigate('/music', { replace: true, state: null });
    session.play(fileTrack(v.path, v.size, v.modified));
  }, [location, session, navigate]);
  useEffect(() => {
    if (location.search === '?downloads' && downloads) {
      view.go('downloads');
      navigate('/music', { replace: true });
    }
  }, [location.search, downloads]);
  useLayoutEffect(() => {
    if (scrolling.current) scrolling.current.scrollTop = session.browser.top;
  }, [session]);
  useEffect(() => {
    session.browser = { ...session.browser, area, section, source, term: query };
  }, [area, section, source, session, query]);
  const lastQuery = useRef(query);
  useEffect(() => {
    if (scrolling.current && query !== lastQuery.current) scrolling.current.scrollTop = 0;
    lastQuery.current = query;
  }, [query]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        folder ||
        document.querySelector('[role=dialog]:not(.mu-expanded)')
      )
        return;
      if (e.key === 'Escape' && !expanded) {
        if (active) view.close();
        else if (text) {
          setText('');
          setQuery('');
          setShowRecent(false);
        } else if (source !== 'all') view.site('all');
        else return;
        e.preventDefault();
        return;
      }
      if (
        e.target instanceof HTMLElement &&
        e.target.closest('input,button,select,a,textarea,[contenteditable=true]')
      )
        return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === '/' && !expanded && !active) {
        e.preventDefault();
        input.current?.focus();
        return;
      }
      if (!hasSong) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) session.toggle();
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        if (e.shiftKey) void session.advance(dir);
        else session.seek(session.clock.getState().time + dir * 5);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view, expanded, folder, hasSong, active, session, text, source]);
  const loadFiles = (files: File[]) => {
    const tracks = session.openFiles(files);
    if (!tracks) return;
    view.go('library', 'device');
    if (tracks.length === 1) session.play(tracks[0]);
    else toast.success('已在此设备打开 ' + tracks.length + ' 首，点击歌曲开始播放');
  };
  const addFolder = async (path: string) => {
    setFolder(false);
    try {
      await musicApi.addFolder(path);
      view.go('library', 'folders');
      view.refresh();
      toast.success('正在更新音乐目录');
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };
  const tabs: [Area, string][] = [
    ['discover', '发现'],
    ['library', '音乐库'],
  ];
  if (downloads) tabs.push(['downloads', '下载']);
  const station = library.sources.find((s) => s.id === source);
  const scopeName = station?.name || (source === 'device' ? '此设备' : source === 'host' ? '主机' : '全部来源');
  const select = (v: string) => {
    if (v === 'manage') view.open({ kind: 'sources' });
    else view.site(v);
  };
  return (
    <MusicView.Provider value={view}>
      <div
        ref={root}
        className={'mu-root' + (compact ? ' is-compact' : '')}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDrag(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setDrag(false);
          loadFiles([...e.dataTransfer.files]);
        }}
      >
        <div className="mu-content">
          <div ref={browser} className="mu-browser" inert={!!active}>
            <header className="mu-head">
              <div className="mu-headline">
                <h1>
                  <Music2 fill="currentColor" size={26} />
                  音乐
                </h1>
                <nav className="mu-tabs" aria-label="音乐导航">
                  {tabs.map(([key, label]) => (
                    <button key={key} aria-pressed={area === key} onClick={() => view.go(key)}>
                      {label}
                      {key === 'downloads' && jobs > 0 && (
                        <span className="mu-task-dot" title={jobs + ' 个音乐任务'} />
                      )}
                    </button>
                  ))}
                </nav>
                <button
                  className="mu-icon mu-add"
                  title="添加音乐"
                  aria-label="添加音乐"
                  onClick={() => view.open({ kind: 'import' })}
                >
                  <Plus size={20} />
                </button>
              </div>
              {area !== 'downloads' && (
                <div className="mu-search-line">
                  <form
                    className="mu-search"
                    role="search"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!ime) {
                        setShowRecent(false);
                        setQuery(text.trim());
                        input.current?.blur();
                      }
                    }}
                  >
                    <SearchIcon size={17} />
                    <input
                      ref={input}
                      aria-label="搜索歌曲、艺人或专辑"
                      type="search"
                      value={text}
                      placeholder={area === 'discover' ? '歌曲、艺人或专辑' : '在当前分类中搜索'}
                      maxLength={128}
                      enterKeyHint="search"
                      autoComplete="off"
                      onCompositionStart={() => setIme(true)}
                      onCompositionEnd={(e) => {
                        setIme(false);
                        if (area === 'discover') setQuery(e.currentTarget.value.trim());
                      }}
                      onChange={(e) => {
                        const value = e.target.value;
                        setText(value);
                        // Only committed text goes to the local index. Remote providers
                        // keep a separate debounce and never see intermediate IME input.
                        if (area === 'discover' && !ime && !(e.nativeEvent as InputEvent).isComposing)
                          setQuery(value.trim());
                      }}
                      onFocus={() => setShowRecent(true)}
                      onBlur={() => setShowRecent(false)}
                    />
                    {text && (
                      <button
                        className="mu-clear"
                        type="button"
                        aria-label="清除搜索"
                        onClick={() => {
                          setText('');
                          setQuery('');
                          input.current?.focus();
                        }}
                      >
                        <X size={15} />
                      </button>
                    )}
                    {area === 'discover' && (
                      <label className="mu-select">
                        <span>{scopeName}</span>
                        <ChevronDown size={14} />
                        <select aria-label="搜索范围" value={source} onChange={(e) => select(e.target.value)}>
                          <option value="all">全部来源</option>
                          <option value="device">此设备</option>
                          <option value="host">主机曲库</option>
                          {library.sources
                            .filter((s) => s.enabled)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          <option value="manage">管理音乐源…</option>
                        </select>
                      </label>
                    )}
                  </form>
                  {area === 'discover' && (
                    <button
                      className="mu-icon mu-filter"
                      aria-label="管理音乐源"
                      title="管理音乐源"
                      onClick={() => view.open({ kind: 'sources' })}
                    >
                      <SlidersHorizontal size={18} />
                    </button>
                  )}
                </div>
              )}
              {showRecent && !text && area === 'discover' && history.length > 0 && (
                <div className="mu-history" onMouseDown={(e) => e.preventDefault()}>
                  {history.slice(0, 5).map((q) => (
                    <button
                      key={q}
                      onClick={() => {
                        setText(q);
                        setQuery(q);
                        input.current?.blur();
                      }}
                    >
                      {q}
                    </button>
                  ))}
                  <button onClick={() => session.personal.store.setState({ searches: [] })}>清空</button>
                </div>
              )}
              {compact && pending && !hasSong && (
                <div className="mu-notice">
                  <span>正在准备 {pending.title}</span>
                  <button onClick={() => session.cancelSwitch()}>取消</button>
                </div>
              )}
              {compact && fail && !pending && (
                <div className="mu-notice">
                  <span>{fail}</span>
                  <button onClick={() => session.state.setState({ error: '' })}>关闭</button>
                </div>
              )}
            </header>
            <div
              ref={scrolling}
              className="mu-scroll"
              onScroll={(e) => {
                session.browser.top = e.currentTarget.scrollTop;
              }}
            >
              {library.scan.running && section !== 'folders' && (
                <button className="mu-scan" onClick={() => view.go('library', 'folders')}>
                  <RefreshCw size={15} className="animate-spin" />
                  正在扫描 · {library.scan.scanned} 首
                </button>
              )}
              {area === 'discover' ? (
                query ? (
                  <Search key={source + query} query={query} />
                ) : (
                  <Discover />
                )
              ) : area === 'library' ? (
                <LibraryView section={section} query={query} />
              ) : (
                Jobs && (
                  <Suspense fallback={<Busy />}>
                    <Jobs />
                  </Suspense>
                )
              )}
            </div>
          </div>
          {active && <Panel key={panels.length} panel={active} back={panels.length > 1} />}
        </div>
        {!compact && <Player />}
        {drag && <div className="mu-drop">松开以打开本机音频与歌词</div>}
        <input
          aria-label="选择音频"
          hidden
          type="file"
          ref={file}
          accept="audio/*,.flac,.ogg,.opus,.m4a,.mp3,.wav,.aac,.aiff,.lrc"
          multiple
          onChange={(e) => {
            loadFiles(Array.from(e.target.files || []));
            e.target.value = '';
          }}
        />
        <input
          aria-label="选择本机音乐文件夹"
          hidden
          type="file"
          ref={directory}
          multiple
          {...{ webkitdirectory: '' }}
          onChange={(e) => {
            loadFiles(Array.from(e.target.files || []));
            e.target.value = '';
          }}
        />
      </div>
      {folder && (
        <Suspense fallback={null}>
          <FolderPicker
            system={system}
            open
            onOpenChange={setFolder}
            onSelect={addFolder}
            existingPaths={library.collection.folders.map((f) => f.path)}
          />
        </Suspense>
      )}
      {compact && <FullPlayer expanded={expanded} close={closePlayer} />}
    </MusicView.Provider>
  );
}

function FullPlayer({ expanded, close }: { expanded: boolean; close: () => void }) {
  const gesture = useRef<{ pointer: number; x: number; y: number; distance: number } | null>(null);
  const ignoreUntil = useRef(0);
  return (
    <Dialog.Root
      open={expanded}
      onOpenChange={(visible) => {
        if (!visible) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="mu-expanded-bg" />
        <Dialog.Content
          className="mu-expanded"
          aria-describedby={undefined}
          onPointerDown={(e) => {
            gesture.current = null;
            if (!e.isPrimary || e.pointerType === 'mouse' || !(e.target instanceof Element)) return;
            if (!e.target.closest('.mu-cover, .mu-player-top') || e.target.closest('.mu-quality')) return;
            gesture.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, distance: 0 };
          }}
          onPointerMove={(e) => {
            const g = gesture.current;
            if (!g || g.pointer !== e.pointerId) return;
            const y = e.clientY - g.y;
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
              if (Math.abs(e.clientX - g.x) > 12 || y < -8) {
                gesture.current = null;
                return;
              }
              if (y < 10) return;
              e.currentTarget.setPointerCapture(e.pointerId);
            }
            g.distance = Math.max(0, y);
            e.currentTarget.style.setProperty('--mu-pull', Math.round(g.distance * 0.68) + 'px');
          }}
          onPointerUp={(e) => {
            const g = gesture.current;
            if (!g || g.pointer !== e.pointerId) return;
            gesture.current = null;
            e.currentTarget.style.removeProperty('--mu-pull');
            if (e.currentTarget.hasPointerCapture(e.pointerId)) ignoreUntil.current = performance.now() + 250;
            if (g.distance > Math.min(96, e.currentTarget.clientHeight * 0.16)) close();
          }}
          onPointerCancel={(e) => {
            gesture.current = null;
            e.currentTarget.style.removeProperty('--mu-pull');
          }}
          onClickCapture={(e) => {
            if (e.detail && performance.now() < ignoreUntil.current) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <Dialog.Title className="sr-only">音乐播放器</Dialog.Title>
          <Player compact />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
