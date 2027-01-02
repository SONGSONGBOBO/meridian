import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, BookOpen, RefreshCw, ShieldCheck } from 'lucide-react';
import { Dialog, DialogTitle, DialogDescription, DialogContent } from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import { freshId } from './deviceStore';
import { profile } from './SiteAccess';
import type { Site } from './sources';
import { publicAddress } from './originPolicy';
import { sitePageState, type SiteAlternative, type SitePageEvent, type Refusal } from './sitePageState';

type Props = {
  site: Site;
  url: string;
  ticket?: string;
  page?: number;
  title?: string;
  controls?: ReactNode;
  alternative?: SiteAlternative;
  onIssue?: (message: string) => void;
  returnLabel?: string;
  close: () => void;
  changed: (url: string) => void;
  useResults?: (links: [string, string][]) => void;
};
// The native view is a sibling of the trusted renderer, not an iframe. It
// owns the page and its sign-in state. All selection data is host-validated.
export function BookPanel({
  site,
  url,
  ticket,
  page,
  title,
  controls,
  close,
  changed,
  useResults,
  alternative,
  onIssue,
  returnLabel,
}: Props) {
  const surface = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState('');
  const [refusal, setRefusal] = useState<Refusal>();
  const [loading, setLoading] = useState(true);
  const [generation, reload] = useState(0);
  const destination = useRef({ url, ticket, page });
  destination.current = { url, ticket, page };
  const visit = useRef<() => void>(() => {});
  const [slot] = useState(() => profile(site));
  const callback = useRef(changed);
  callback.current = changed;
  const issue = useRef(onIssue);
  issue.current = onIssue;
  const send = useRef<(action: string) => Promise<string | null>>(async () => null);
  const [hint, setHint] = useState('');
  useEffect(() => {
    const session = freshId().slice('device-'.length);
    const label = 'book-website-inline-' + site.id.replaceAll('-', '') + '-' + slot + '-' + session;
    const view = surface.current;
    if (!view) return;
    let disposed = false;
    let active = false;
    let refused = false;
    let lastAccepted = '';
    let cleanup: (() => void) | undefined;
    let resizeFrame = 0;
    let warning: number | undefined;
    let nav = 0;
    let last = '';
    setLoading(true);
    setFailed('');
    setRefusal(undefined);
    setHint('');
    let queue = Promise.resolve<string | null>(null);
    const command = (action: string) => {
      const dest = destination.current;
      const sequence = nav;
      queue = queue
        .catch(() => null)
        .then(async () => {
          if (disposed && action !== 'close') return null;
          if ((action === 'read' || action === 'search') && sequence !== nav) return null;
          const rect = view.getBoundingClientRect();
          const px = [rect.left, rect.top, rect.width, rect.height].map((n) =>
            Math.max(0, Math.round(n * window.devicePixelRatio)),
          );
          if (action === 'resize' && (!active || px.join() === last || !px[2] || !px[3])) return null;
          last = px.join();
          const { invoke } = await import('@tauri-apps/api/core');
          if (disposed && action !== 'close') return null;
          return invoke<string | null>('book_reader_panel', {
            request: {
              action,
              session,
              source: site.id,
              slot,
              address: dest.url,
              ticket: dest.ticket,
              page: dest.page,
              bounds: px,
            },
          });
        });
      return queue;
    };
    send.current = command;
    const resized = () => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (active) void command('resize').catch(() => {});
      });
    };
    const observer = new ResizeObserver(resized);
    observer.observe(view);
    window.addEventListener('resize', resized);
    const start = requestAnimationFrame(() => {
      void (async () => {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        if (disposed) return;
        cleanup = await getCurrentWebview().listen<SitePageEvent>('book-panel-page', (event) => {
          if (disposed || refused || event.payload[0] !== label) return;
          clearTimeout(warning);
          setLoading(false);
          const state = sitePageState(event.payload);
          setHint(state.hint);
          if (state.hint) issue.current?.(state.hint);
          if (state.refusal) {
            // A native child covers its parent's HTML. Release the denied
            // view before offering local actions. Keep verification pages.
            refused = true;
            active = false;
            setRefusal(state.refusal);
            void command('close').catch(() => {
              if (!disposed) setHint('请点返回书架关闭原站窗口。');
            });
            return;
          }
          if (!state.address) return;
          const selected = publicAddress(site, state.address);
          if (selected && selected.url !== lastAccepted) {
            lastAccepted = selected.url;
            callback.current(selected.url);
          }
        });
        if (disposed) {
          cleanup();
          return;
        }
        visit.current = () => {
          const sequence = ++nav;
          refused = false;
          lastAccepted = '';
          setRefusal(undefined);
          clearTimeout(warning);
          setHint('');
          setLoading(true);
          setFailed('');
          warning = window.setTimeout(() => {
            if (!disposed) {
              setLoading(false);
              const message = '页面仍未就绪，可稍后重新检查或返回书架。';
              setHint(message);
              issue.current?.(message);
            }
          }, 45000);
          void command(destination.current.ticket ? 'read' : 'search')
            .then(() => {
              if (!disposed && !refused && sequence === nav) {
                active = true;
                resized();
              }
            })
            .catch((e) => {
              if (!disposed && sequence === nav) {
                clearTimeout(warning);
                setFailed(String(e));
                setHint(String(e));
                issue.current?.('无法打开原站窗口，请检查书源和目录状态。');
                setLoading(false);
              }
            });
        };
        visit.current();
      })().catch((e) => {
        if (!disposed) {
          setFailed(String(e));
          issue.current?.('无法连接桌面阅读窗口。');
          setLoading(false);
        }
      });
    });
    const unload = () => {
      void command('close').catch(() => {});
    };
    window.addEventListener('pagehide', unload);
    return () => {
      disposed = true;
      visit.current = () => {};
      clearTimeout(warning);
      cancelAnimationFrame(start);
      cancelAnimationFrame(resizeFrame);
      window.removeEventListener('resize', resized);
      window.removeEventListener('pagehide', unload);
      observer.disconnect();
      cleanup?.();
      unload();
    };
  }, [site.id, slot]);
  // Reuse the native profile, process and geometry across page turns.
  useEffect(() => {
    visit.current();
  }, [generation, url, ticket, page]);
  async function readLinks() {
    try {
      const raw = await send.current('results');
      if (!raw) throw new Error('请先在原站搜索。');
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || !rows.length) throw new Error('此页没有可带回的作品链接。');
      useResults?.(rows);
    } catch (e) {
      setHint(e instanceof Error ? e.message : String(e));
    }
  }
  async function useCurrent() {
    try {
      const target = publicAddress(site, (await send.current('location')) || '');
      if (target) {
        callback.current(target.url);
        setHint('已识别当前页');
      } else setHint(ticket ? '请先在阅读区打开章节。' : '请先点击作品书名。');
    } catch (e) {
      setHint(String(e));
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent size="full" showClose={false} className="book-native-panel">
        <header>
          <Button size="sm" variant="ghost" onClick={close}>
            <ArrowLeft size={16} />
            {returnLabel || '返回书架'}
          </Button>
          <DialogTitle>{title || site.name + ' · 站内搜索'}</DialogTitle>
          {refusal !== 'limited' && (
            <Button size="sm" onClick={() => reload((x) => x + 1)}>
              <RefreshCw size={14} />
              {refusal ? '重新加载' : '刷新'}
            </Button>
          )}
        </header>
        <div ref={surface} className="book-native-surface">
          {refusal ? (
            <section className="book-page-refusal" role="alert">
              <BookOpen aria-hidden="true" size={32} strokeWidth={1.5} />
              <p>
                {site.name} · HTTP {refusal === 'denied' ? '403' : '429'}
              </p>
              <h3>{refusal === 'denied' ? '原站拒绝了这次访问' : '原站限制了访问频率'}</h3>
              <p>
                {refusal === 'limited' ? '请稍后再试。' : '当前页面没有可操作的验证入口。'}
                {returnLabel
                  ? '请返回检测结果查看目录与阅读窗口的独立状态。'
                  : ticket
                    ? '阅读位置没有改变。可以返回目录，或使用本机已有的版本。'
                    : '可以返回书架浏览已有推荐，或粘贴作品链接。'}
              </p>
              <div>
                <Button onClick={close}>{returnLabel || (ticket ? '返回目录' : '返回书架')}</Button>
                {alternative && (
                  <Button
                    variant="primary"
                    onClick={() => {
                      close();
                      alternative.run();
                    }}
                  >
                    {alternative.label}
                  </Button>
                )}
              </div>
            </section>
          ) : failed ? (
            <div role="alert">{failed}。请返回书架选择文件或其他版本。</div>
          ) : (
            <span>{loading ? '正在加载原站页面…' : '原站阅读区'}</span>
          )}
        </div>
        <footer>
          <DialogDescription>
            <ShieldCheck size={14} />
            {refusal ? (
              '已停止访问，不会自动重试。'
            ) : (
              <span>
                {site.name} · 账号空间 {slot} ·{' '}
                {loading ? '载入中' : hint || (ticket ? '正文由原站显示' : '点选书名后自动带回作品')}
              </span>
            )}
          </DialogDescription>
          {!refusal && controls}
          {!refusal && useResults && (
            <Button size="sm" onClick={readLinks}>
              带回本页结果
            </Button>
          )}
          {!refusal && (
            <Button size="sm" onClick={useCurrent}>
              {ticket ? '同步当前章' : '带回当前作品'}
            </Button>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
