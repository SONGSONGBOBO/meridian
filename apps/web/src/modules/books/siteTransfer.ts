import { pageCompressor } from './editionRaster';
import { changeEvent, deviceStore, freshId, unlockPrivate, type DeviceCopy } from './deviceStore';
import { installOfflineReader } from './deviceTransfer';
import { sourceApi, type OriginCatalog, type Hit, type Site } from './sources';
import {
  createEdition,
  decodeSheet,
  MAX_CHAPTER_BYTES,
  savedSelection,
  type Selection,
  type ArticleRequest,
  type PublicArticle,
  type PrintSheet,
} from './siteEdition';
import { createCommitNotice, runSiteTransfer, type TransferProgress } from './siteTransferRun';

export type Progress = TransferProgress;
export { TransferCleanupError } from './siteTransferRun';
type Inputs = {
  site: Site;
  book: Hit;
  catalog: OriginCatalog;
  plan: Selection;
  signal: AbortSignal;
  onProgress: (p: Progress) => void;
  surface?: () => HTMLElement | null;
};
const active = new Set<string>();
function sleep(time: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, time);
    function stop() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', stop, { once: true });
  });
}

// One guest per foreground transfer. No credentials or login profile pass
// through this bridge. The host checks each page against its own short-lived
// receipt from the public chapter request before and after reading the sheet.
function guest({ site, surface, signal }: Inputs) {
  const compress = pageCompressor();
  const session = freshId().slice(7);
  let lastVisit = 0;
  let opened = false;
  let observer: ResizeObserver | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let frame = 0;
  const call = async (action: string, opts: Record<string, unknown> = {}) => {
    const { invoke } = await import('@tauri-apps/api/core');
    if (action !== 'close') {
      signal.throwIfAborted();
      if (closed) throw new Error('已关闭原站阅读区');
    }
    try {
      return await invoke<string | null>('book_reader_panel', {
        request: { source: site.id, slot: 1, session, action, archive: true, ...opts },
      });
    } catch (e) {
      if (typeof e === 'string') throw new Error(e);
      throw e;
    }
  };
  const bounds = () => {
    const r = surface?.()?.getBoundingClientRect();
    if (!r || r.width < 160 || r.height < 100 || document.hidden) return null;
    return [r.left, r.top, r.width, r.height].map((v) => Math.max(0, Math.round(v * devicePixelRatio)));
  };
  function resize() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const rect = bounds();
      if (rect && opened && !closed) void call('resize', { bounds: rect }).catch(() => {});
    });
  }
  function close() {
    if (closing) return closing;
    closed = true;
    observer?.disconnect();
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', resize);
    window.removeEventListener('pagehide', unload);
    document.removeEventListener('visibilitychange', hide);
    signal.removeEventListener('abort', unload);
    closing = opened
      ? call('close')
          .then(() => undefined)
          .catch((error) => {
            closing = undefined;
            throw error;
          })
      : Promise.resolve();
    return closing;
  }
  function unload() {
    void close().catch(() => {});
  }
  function hide() {
    if (document.hidden) unload();
  }
  async function render(article: ArticleRequest, expected: PublicArticle, progress: (msg: string) => void) {
    if (!surface)
      throw new Error('这章需要原站字体。请在 Windows 或 Mac 桌面书架保存图文 EPUB，再导入此设备。');
    progress('正在核对原站排版');
    const deadline = performance.now() + 3500;
    while (!bounds() && performance.now() < deadline) await sleep(50, signal);
    if (!bounds()) throw new Error('请保持阅读区域可见，并留出足够的窗口空间。');
    const gap = 1200 - (performance.now() - lastVisit);
    if (lastVisit && gap > 0) await sleep(gap, signal);
    if (!opened) {
      observer = new ResizeObserver(resize);
      observer.observe(surface()!);
      window.addEventListener('resize', resize);
      window.addEventListener('pagehide', unload);
      document.addEventListener('visibilitychange', hide);
      signal.addEventListener('abort', unload, { once: true });
      opened = true;
    }
    lastVisit = performance.now();
    const args = { article, address: article.address };
    await call('prepare', { ...args, bounds: bounds() });
    const result: PrintSheet[] = [];
    let pages = 0,
      bytes = 0;
    // Wait for this navigation only. A missing first sheet commonly means the
    // site typeface is still loading; every later sheet shares the deadline.
    const until = performance.now() + 45000;
    let interval = 250;
    async function fetchSheet(index: number) {
      let raw: string | null = null;
      while (!raw) {
        signal.throwIfAborted();
        if (!bounds()) throw new Error('阅读区域已隐藏，请保持窗口可见后继续保存。');
        raw = await call('sheet', { ...args, sheet: index });
        if (!raw) {
          const left = until - performance.now();
          if (left <= 0) throw new Error('原站正文或字体未完整载入，已停止在本章。');
          await sleep(Math.min(interval, left), signal);
          interval = Math.min(1200, Math.ceil(interval * 1.5));
        }
      }
      signal.throwIfAborted();
      const page = decodeSheet(raw, index, expected);
      if (pages && pages !== page.pages) throw new Error('保存时版面发生了变化，未写入此章。');
      pages = page.pages;
      return page.sheet;
    }
    let sheet = await fetchSheet(0);
    for (let index = 0; index < pages; index++) {
      // Pipeline one browser render with one compression, with a hard bound
      // of two transient sheets even when a chapter has hundreds of screens.
      const [packed, next] = await Promise.all([
        compress(sheet),
        index + 1 < pages ? fetchSheet(index + 1) : undefined,
      ]);
      signal.throwIfAborted();
      if (next) sheet = next;
      bytes += packed.data.size;
      if (bytes > MAX_CHAPTER_BYTES) throw new Error('当前章超过 24 MiB，已停止保存。');
      result.push(packed);
      if (index === 0 || index + 1 === pages || (index + 1) % 8 === 0)
        progress('正在保存图文 · 第 ' + (index + 1) + ' / ' + pages + ' 页');
    }
    return result;
  }
  return { close, render };
}

async function transfer(options: Inputs) {
  const { site, book, catalog, plan, signal, onProgress } = options;
  const library = await deviceStore.list();
  const saved = library.find((c) => savedSelection(c, site, book, plan));
  signal.throwIfAborted();
  if (
    !saved &&
    library.some((c) => {
      const e = c.edition;
      return (
        !c.complete &&
        e?.siteId === site.id &&
        e.workUrl === book.url &&
        c.privateCopy === site.capabilities.private &&
        e.scope === plan.mode &&
        (plan.mode !== 'range' ||
          (e.originalNumber === plan.chapters[0].number && e.lastNumber === plan.chapters.at(-1)?.number))
      );
    })
  )
    throw new Error('上次保存后目录或规则已变化。原有章节仍可阅读，请在本机副本中移除旧任务或另选范围。');
  if (saved?.privateCopy) unlockPrivate(saved.id);
  if (saved?.complete) return saved;
  const copy: DeviceCopy = saved ?? createEdition(freshId(), site, book, plan);
  const seen = saved ? await deviceStore.fingerprints(saved, signal) : new Map<string, number>();
  const panel = guest(options);
  const notice = createCommitNotice(() => {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(changeEvent));
  });
  void installOfflineReader().catch(() => false);
  try {
    return await runSiteTransfer({
      site,
      book,
      catalog,
      plan,
      signal,
      copy,
      create: !saved,
      seen,
      source: {
        menu: (stop) => sourceApi.menu(site.id, stop),
        preview: (entry, stop) =>
          sourceApi.preview(site.id, { ...entry, startUrl: undefined }, stop),
        catalog: (key, page, stop) => sourceApi.catalog(site.id, key, page, stop),
        publicArticle: (request, stop) => sourceApi.publicArticle(site.id, request, stop),
      },
      store: {
        append: async (target, items, stop, first) => {
          const next = await deviceStore.append(target, items, stop, first, false);
          notice.commit();
          return next;
        },
      },
      panel,
      onProgress,
    });
  } finally {
    notice.flush();
  }
}
export async function saveSiteEdition(options: Inputs) {
  const { site, book, plan } = options;
  if (!site.enabled || !site.capabilities.publicArticle || !plan.chapters.length)
    throw new Error('无法保存该书源的正文');
  // A single foreground site renderer belongs to this desktop window.
  // The cross-tab key never exposes a private work title or URL.
  const key = 'meridian-book-' + site.id;
  if (active.has(key)) throw new Error('这本书正在保存中');
  active.add(key);
  try {
    if (navigator.locks) {
      return await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('另一个页面正在保存这本书');
        return transfer(options);
      });
    }
    return await transfer(options);
  } finally {
    active.delete(key);
  }
}
