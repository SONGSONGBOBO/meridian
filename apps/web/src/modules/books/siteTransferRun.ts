import type { Chapter } from './api.ts';
import type { DeviceCopy } from './deviceStore.ts';
import {
  articleText,
  chapterFingerprint,
  renewedTicket,
  type ArticleRequest,
  type PrintSheet,
  type PublicArticle,
  type Selection,
} from './siteEdition.ts';
import type { Hit, OriginCatalog, OriginChapter, Preview, Site } from './sources.ts';

export interface TransferProgress {
  visual?: boolean;
  committed: number;
  total: number;
  bytes: number;
  title: string;
  originalNumber: number;
  stage: string;
}

export interface TransferSource {
  menu(signal: AbortSignal): Promise<{ revision: number }>;
  preview(book: Hit, signal: AbortSignal): Promise<Preview>;
  catalog(
    ticket: string,
    page: number,
    signal: AbortSignal,
  ): Promise<{ page: number; chapters: OriginChapter[] }>;
  publicArticle(request: ArticleRequest, signal: AbortSignal): Promise<PublicArticle>;
}

export interface TransferStore {
  append(
    copy: DeviceCopy,
    items: Chapter[],
    signal: AbortSignal,
    create: boolean,
  ): Promise<DeviceCopy>;
}

export interface TransferPanel {
  render(
    article: ArticleRequest,
    expected: PublicArticle,
    progress: (message: string) => void,
  ): Promise<PrintSheet[]>;
  close(): Promise<void>;
}

export interface TransferRun {
  site: Site;
  book: Hit;
  catalog: OriginCatalog;
  plan: Selection;
  signal: AbortSignal;
  copy: DeviceCopy;
  create: boolean;
  seen: Map<string, number>;
  source: TransferSource;
  store: TransferStore;
  panel: TransferPanel;
  onProgress: (progress: TransferProgress) => void;
  now?: () => number;
}

export class TransferCleanupError extends Error {
  readonly copy: DeviceCopy;
  constructor(copy: DeviceCopy, cause: unknown) {
    super(
      cause instanceof Error
        ? cause.message
        : typeof cause === 'string'
          ? cause
          : '未知错误',
    );
    this.name = 'TransferCleanupError';
    this.copy = copy;
  }
}

const CATALOG_RENEW_AFTER = 24 * 60 * 1000;

export function createCommitNotice(dispatch: () => void, now = Date.now, every = 15000) {
  let at = now();
  let pending = false;
  return {
    commit() {
      const current = now();
      if (current - at < every) {
        pending = true;
        return;
      }
      pending = false;
      at = current;
      dispatch();
    },
    flush() {
      if (!pending) return;
      pending = false;
      at = now();
      dispatch();
    },
  };
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener('abort', stop);
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else reject(error);
      },
    );
  });
}

function catalogueExpired(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const detail = error as { status?: unknown; message?: unknown };
  return (
    detail.status === 409 &&
    typeof detail.message === 'string' &&
    detail.message.includes('目录已过期') &&
    !detail.message.includes('验证')
  );
}

export async function runSiteTransfer(options: TransferRun): Promise<DeviceCopy> {
  const {
    site,
    book,
    catalog,
    plan,
    signal,
    create,
    seen,
    source,
    store,
    panel,
    onProgress,
  } = options;
  const now = options.now ?? Date.now;
  let copy = options.copy;
  let ticket = catalog.ticket;
  let renewAt = now() + CATALOG_RENEW_AFTER;
  let failed = false;

  const report = (link: OriginChapter & { number: number }, stage: string, visual = false) =>
    onProgress({
      title: link.title,
      originalNumber: link.number,
      visual,
      stage,
      committed: copy.received,
      total: copy.sections,
      bytes: copy.size,
    });

  const verifySource = async () => {
    signal.throwIfAborted();
    const current = await untilAborted(source.menu(signal), signal);
    if (current.revision !== site.revision)
      throw new Error('书源版本已变化，已保留下载进度。请刷新目录后重新核对。');
  };

  const refresh = async () => {
    await verifySource();
    const next = await source.preview(book, signal);
    signal.throwIfAborted();
    const fresh = await renewedTicket(site, book, catalog, plan, next, signal, (key, page, stop) =>
      source.catalog(key, page, stop),
    );
    await verifySource();
    ticket = fresh;
    renewAt = now() + CATALOG_RENEW_AFTER;
  };

  try {
    signal.throwIfAborted();
    if (!site.enabled || !site.capabilities.publicArticle || !plan.chapters.length)
      throw new Error('无法保存该书源的正文');
    for (let index = copy.received; index < plan.chapters.length; index++) {
      signal.throwIfAborted();
      const link = plan.chapters[index];
      report(link, '核对公开正文');
      let renewed = false;
      if (now() >= renewAt) {
        report(link, '重新核对目录');
        await refresh();
        renewed = true;
      }
      const request: ArticleRequest = {
        ticket,
        revision: site.revision,
        address: link.url,
        number: link.number,
        confirmed: true,
      };
      let article: PublicArticle;
      try {
        article = await source.publicArticle(request, signal);
      } catch (error) {
        if (renewed || !catalogueExpired(error)) throw error;
        report(link, '重新核对目录');
        await refresh();
        renewed = true;
        request.ticket = ticket;
        article = await source.publicArticle(request, signal);
      }
      signal.throwIfAborted();
      const text = articleText(article, link);
      const sheets =
        text === null ? await panel.render(request, article, (message) => report(link, message, true)) : undefined;
      const fingerprint = chapterFingerprint(article.characters, text, sheets);
      if (fingerprint) {
        const previous = seen.get(fingerprint);
        if (previous !== undefined)
          throw new Error('与第 ' + plan.chapters[previous].number + ' 章的正文重复，已停止保存');
      }
      signal.throwIfAborted();
      copy = await store.append(
        copy,
        [{ section: index, originalNumber: link.number, title: link.title, text: text ?? '', sheets, fingerprint }],
        signal,
        create && copy.received === 0,
      );
      if (fingerprint) seen.set(fingerprint, index);
      if (signal.aborted) report(link, copy.complete ? '保存完成' : '已写入本机');
    }
    if (!copy.complete) throw new Error('未完整保存所选章节');
    report(plan.chapters.at(-1)!, '保存完成');
    return copy;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await panel.close();
    } catch (error) {
      if (!failed && !signal.aborted) {
        if (copy.complete) throw new TransferCleanupError(copy, error);
        throw error;
      }
    }
  }
}
