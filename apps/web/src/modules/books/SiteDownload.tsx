import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownToLine, BookOpen, CheckCircle2, HardDrive, Pause, ShieldCheck } from 'lucide-react';
import { Dialog, DialogTitle, DialogContent, DialogDescription } from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import { errorMessage } from '../../lib/http';
import { formatBytes as amount } from '../../lib/utils';
import { localShelf, useDeviceCopies } from './DeviceLibrary';
import { type DeviceCopy, unlockPrivate } from './deviceStore';
import { exportEdition } from './deviceTransfer';
import {
  chooseChapters,
  copyLabel,
  verifiedComplete,
  wholeSelection,
  type EditionScope,
} from './siteEdition';
import { TransferCleanupError, saveSiteEdition, type Progress } from './siteTransfer';
import type { OriginDirectory, Section } from './originDirectory';
import type { Hit, OriginCatalog, Site } from './sources';

type Props = {
  resumeId?: string;
  book: Hit;
  site: Site;
  catalog: OriginCatalog;
  directory: OriginDirectory;
  current?: Section;
  isolated: boolean;
  blocked: boolean;
  loadAll: (range?: [number, number]) => void;
};
export function SiteDownload({
  resumeId,
  book,
  site,
  catalog,
  directory,
  current,
  isolated,
  blocked,
  loadAll,
}: Props) {
  const [checked, confirm] = useState(false);
  const [mode, setMode] = useState<EditionScope>('whole');
  const [first, from] = useState('1');
  const [last, to] = useState(String(Math.min(catalog.total, 50)));
  const [failed, error] = useState('');
  const [info, notify] = useState('');
  const [result, saved] = useState<DeviceCopy>();
  const [currentComplete, setCurrentComplete] = useState<DeviceCopy>();
  const [busy, working] = useState(false);
  const [progress, report] = useState<Progress>();
  const [visual, showVisual] = useState(false);
  const [exporting, setExporting] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  const { data } = useDeviceCopies();
  const complete = directory.complete;
  const rows = useMemo(() => (complete ? directory.all() : []), [directory, complete]);
  const start = Number(first),
    end = Number(last);
  const available = useMemo(() => rows.filter((c) => !c.locked).length, [rows]);
  const blockedCount = rows.length - available;
  const selected = useMemo(
    () =>
      mode === 'range'
        ? (directory.range(start, end) ?? [])
        : mode === 'single'
          ? current
            ? [current]
            : []
          : rows,
    [mode, rows, directory, directory.size, start, end, current],
  );
  const invalidRange =
    mode === 'range' &&
    (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > catalog.total);
  const requiresFull = mode === 'range' ? !invalidRange && !selected.length : mode !== 'single' && !complete;
  const hasLock = useMemo(
    () => (mode === 'whole' ? !!blockedCount : mode !== 'public' && selected.some((c) => c.locked)),
    [mode, blockedCount, selected],
  );
  const count = mode === 'public' ? available : selected.length;
  const same = (c: DeviceCopy) =>
    c.edition?.siteId === site.id &&
    c.edition.workUrl === book.url &&
    c.privateCopy === site.capabilities.private;
  const copies = useMemo(() => data?.filter(same) ?? [], [data, site.id, site.capabilities.private, book.url]);
  // Progress updates only touch incomplete copies and must not re-hash the catalogue.
  const completedKey = useMemo(
    () =>
      copies
        .filter((copy) => copy.complete)
        .map((copy) =>
          JSON.stringify([
            copy.id,
            copy.version,
            copy.sections,
            copy.edition?.scope,
            copy.edition?.total,
            copy.edition?.signature,
            copy.edition?.originalNumber,
            copy.edition?.lastNumber,
          ]),
        )
        .sort()
        .join('|'),
    [copies],
  );
  const paused = useMemo(
    () =>
      copies.filter((c) => !c.complete).sort((a, b) => Number(b.id === resumeId) - Number(a.id === resumeId)),
    [copies, resumeId],
  );
  useEffect(() => {
    if (result?.complete) return;
    setCurrentComplete(undefined);
    if (!selected.length || invalidRange || hasLock) return;
    const expected =
      mode === 'public' ? selected.filter((chapter) => !chapter.locked).length : selected.length;
    const candidates = copies.filter((copy) => {
      const edition = copy.edition;
      return (
        copy.complete &&
        edition?.scope === mode &&
        edition.total === catalog.total &&
        copy.sections === expected &&
        copy.version === site.revision &&
        copy.privateCopy === site.capabilities.private &&
        (mode !== 'range' ||
          (edition.originalNumber === selected[0].number &&
            edition.lastNumber === selected.at(-1)?.number)) &&
        (mode !== 'single' || edition.originalNumber === selected[0].number)
      );
    });
    if (!candidates.length) return;
    const controller = new AbortController();
    let live = true;
    const selection =
      mode === 'whole'
        ? wholeSelection(selected, catalog)
        : chooseChapters(selected, catalog, mode, controller.signal);
    void selection.then(
      (plan) => {
        if (live)
          setCurrentComplete(verifiedComplete(candidates, site, book, plan));
      },
      () => {
        if (live) setCurrentComplete(undefined);
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [
    result,
    selected,
    catalog.total,
    catalog.pageSize,
    catalog.pages,
    completedKey,
    mode,
    hasLock,
    invalidRange,
    site.id,
    site.revision,
    site.capabilities.private,
    book.url,
  ]);
  const finished = result ?? currentComplete;
  const hasWhole = finished?.edition?.scope === 'whole' && finished.complete;
  const historical = useMemo(
    () => copies.filter((copy) => copy.complete && copy.id !== finished?.id),
    [copies, finished?.id],
  );
  const valid = !invalidRange && !requiresFull && !hasLock && count > 0;
  const stop = () => controller.current?.abort();
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) stop();
    };
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', stop);
      document.removeEventListener('visibilitychange', hidden);
      stop();
    };
  }, []);
  // Opening a specific interrupted job restores the exact range, never the
  // previous consent or a new network transfer. No work URL in the router.
  const restored = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!resumeId || restored.current === resumeId || busy || !data) return;
    const task = paused.find((c) => c.id === resumeId);
    if (!task) return;
    restored.current = resumeId;
    resume(task, false);
    requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'start' }));
  }, [resumeId, data, busy]);
  function choose(next: EditionScope) {
    setMode(next);
    setCurrentComplete(undefined);
    confirm(false);
    saved(undefined);
    error('');
    notify('');
  }
  function resume(c: DeviceCopy, load = true) {
    if (!c.edition) return;
    choose(c.edition.scope);
    if (c.edition.scope === 'range') {
      from(String(c.edition.originalNumber));
      to(String(c.edition.lastNumber));
    }
    if (load && !complete)
      loadAll(c.edition.scope === 'range' ? [c.edition.originalNumber!, c.edition.lastNumber!] : undefined);
    const next =
      c.edition.scope === 'range'
        ? (c.edition.originalNumber || 1) + c.received
        : c.edition.scope === 'whole'
          ? c.received + 1
          : c.edition.scope === 'single'
            ? c.edition.originalNumber
            : undefined;
    notify(
      next
        ? '已选上次范围，核对后将从原书第 ' + next + ' 章继续。'
        : '已选上次范围，核对后将从已保存的 ' + c.received + ' 章之后继续。',
    );
  }
  async function run() {
    if (!checked || blocked || controller.current || !valid) return;
    const ctrl = new AbortController();
    controller.current = ctrl;
    const signal = ctrl.signal;
    working(true);
    notify('');
    error('');
    report(undefined);
    showVisual(false);
    let status: Progress | undefined;
    try {
      const plan = await chooseChapters(selected, catalog, mode, signal);
      const copy = await saveSiteEdition({
        site,
        book,
        catalog,
        plan,
        signal,
        onProgress: (p) => {
          if (controller.current !== ctrl) return;
          status = p;
          report(p);
          if (p.visual) showVisual(true);
        },
        surface: isolated ? () => surface.current : undefined,
      });
      saved(copy);
      confirm(false);
      notify('');
    } catch (e) {
      if (e instanceof TransferCleanupError) {
        saved(e.copy);
        confirm(false);
        notify('副本已完整保存。');
        error('关闭访客阅读区失败：' + errorMessage(e));
      } else {
        const where = status ? '「' + status.title + '」 · ' : '';
        const kept = status?.committed ? ' 已保留 ' + status.committed + ' 章。' : '';
        if (signal.aborted) notify('已暂停。' + kept);
        else error(where + errorMessage(e) + kept);
      }
    } finally {
      working(false);
      controller.current = null;
      showVisual(false);
      requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'nearest' }));
    }
  }
  async function exportCopy(copy: DeviceCopy) {
    if (copy.privateCopy) unlockPrivate(copy.id);
    setExporting(true);
    error('');
    try {
      await exportEdition(copy);
    } catch (e) {
      error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  }
  const title =
    mode === 'whole'
      ? '保存整本到本机'
      : mode === 'single'
        ? '保存当前章'
        : mode === 'public'
          ? '保存公开章节'
          : '保存所选章节';
  return (
    <div ref={section} className="book-original" tabIndex={-1}>
      <h4>
        <HardDrive size={17} />
        保存原站正文 <small>{catalog.total} 章</small>
      </h4>
      <p>
        {isolated
          ? '普通文字可以调整字号。使用站点字体的章节将按原字形保存为图文版。'
          : '可直接保存普通文字。依赖站点字体的章节请在桌面版保存，再用 EPUB 导入本机。'}{' '}
        逐章写入本机，可暂停后继续。
      </p>
      {finished && (
        <div className="origin-copy-result">
          <span>
            <CheckCircle2 size={15} />
            {copyLabel(finished)} · {finished.edition?.sheets ? '图文版' : '文字版'} · {amount(finished.size)}
          </span>
          <div className="origin-actions">
            <Link
              to={'/books/' + finished.id}
              className="device-read"
              onClick={() => {
                if (finished.privateCopy) unlockPrivate(finished.id);
              }}
              state={{ shelf: localShelf }}
            >
              <BookOpen size={15} />
              离线阅读
            </Link>
            <Button size="sm" loading={exporting} onClick={() => void exportCopy(finished)}>
              导出 EPUB
            </Button>
          </div>
        </div>
      )}
      {paused.slice(0, 4).map((c) => (
        <div className="origin-copy-result" key={c.id}>
          <span>
            上次任务 · 已保存 {c.received} / {c.sections} 章 ·{' '}
            {c.edition?.scope === 'whole' ? '整本' : c.edition?.scope === 'public' ? '公开部分' : copyLabel(c)}
          </span>
          <Button size="sm" variant="ghost" disabled={blocked || busy} onClick={() => resume(c)}>
            恢复上次范围
          </Button>
        </div>
      ))}
      {historical.slice(0, 4).map((c) => (
        <div className="origin-copy-result" key={c.id}>
          <span>旧版或不同范围 · {copyLabel(c)} · 保留可读</span>
          <Link
            to={'/books/' + c.id}
            className="device-read"
            onClick={() => {
              if (c.privateCopy) unlockPrivate(c.id);
            }}
            state={{ shelf: localShelf }}
          >
            <BookOpen size={15} />
            离线阅读
          </Link>
        </div>
      ))}
      <div className="original-options" role="group" aria-label="保存范围">
        {(
          [
            ['whole', '整本'],
            ['public', '仅公开章'],
            ['range', '指定范围'],
            ['single', '当前章'],
          ] as const
        ).map(([m, name]) => (
          <button
            type="button"
            key={m}
            aria-pressed={m === mode}
            disabled={
              busy || blocked || (m === 'single' && !current) || (m === 'public' && complete && !blockedCount)
            }
            onClick={() => choose(m)}
          >
            {name}
          </button>
        ))}
      </div>
      {mode === 'range' && (
        <div className="original-range">
          第
          <input
            aria-label="起始章节"
            type="number"
            min={1}
            max={catalog.total}
            value={first}
            onChange={(e) => {
              from(e.target.value);
              confirm(false);
            }}
          />
          至
          <input
            aria-label="结束章节"
            type="number"
            min={1}
            max={catalog.total}
            value={last}
            onChange={(e) => {
              to(e.target.value);
              confirm(false);
            }}
          />
          章
        </div>
      )}
      {mode === 'single' && current && <p>{current.title}</p>}
      {requiresFull ? (
        <div className="origin-actions">
          <Button
            size="sm"
            disabled={blocked || busy}
            onClick={() => loadAll(mode === 'range' ? [start, end] : undefined)}
          >
            {mode === 'range' ? '加载所选目录' : '加载全目录'}
          </Button>
          <p>
            {mode === 'range'
              ? '只载入所选范围涉及的目录页。'
              : '已载入 ' + directory.size + ' / ' + catalog.total + ' 章，先核对目录和权限。'}
          </p>
        </div>
      ) : hasWhole && mode === 'whole' ? (
        <p role="status">本机已保存当前目录的完整副本。可直接离线阅读或另存文件。</p>
      ) : invalidRange ? (
        <p role="alert">请选择 1 至 {catalog.total} 内的连续章节。</p>
      ) : hasLock ? (
        <p className="original-warning" role="status">
          {mode === 'whole' ? '目录有 ' + blockedCount + ' 章标记受限，无法保存整本。' : '所选范围含受限章。'}
          {available > 0 ? '可选择“仅公开章”或缩小范围。' : '请在原站确认权限。'}
        </p>
      ) : count === 0 ? (
        <p>没有可保存的公开章。</p>
      ) : (
        <>
          {mode === 'public' && blockedCount > 0 && (
            <p>
              将保存 {available} 章，跳过 {blockedCount} 章。副本标记为「公开部分」。
            </p>
          )}
          <label>
            <input
              type="checkbox"
              checked={checked}
              disabled={busy}
              onChange={(e) => confirm(e.target.checked)}
            />
            我有权将所选的 {count} 章公开正文保存在本机
          </label>
          <div className="origin-actions">
            <Button size="sm" disabled={busy || blocked || !checked} onClick={() => void run()}>
              <ArrowDownToLine size={15} />
              {title}
            </Button>
            <small>仅访问公开页，遇到验证或缺章即停止。</small>
          </div>
        </>
      )}
      {failed && (
        <p role="alert" className="original-warning">
          {failed}
        </p>
      )}
      {info && <p role="status">{info}</p>}
      {busy && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v) stop();
          }}
        >
          <DialogContent
            size={visual ? 'full' : 'sm'}
            showClose={false}
            className={visual ? 'book-native-panel' : 'original-transfer'}
          >
            <header>
              <DialogTitle>{book.title} · 保存到本机</DialogTitle>
              <Button size="sm" onClick={stop}>
                <Pause size={14} />
                暂停
              </Button>
            </header>
            {visual ? (
              <div ref={surface} className="book-native-surface">
                <span>正在载入可见正文…</span>
              </div>
            ) : (
              <p>{progress?.title || '正在核对章节目录…'}</p>
            )}
            <footer>
              <DialogDescription>
                <ShieldCheck size={14} /> {visual ? '独立访客 · ' + (progress?.title || '') : site.name}　
                {progress?.stage || '准备中'}
              </DialogDescription>
              <progress
                aria-label="章节保存进度"
                max={progress?.total || count}
                value={progress?.committed || 0}
              />
              <span>
                {progress?.originalNumber ? '原书第 ' + progress.originalNumber + ' 章 · ' : ''}
                {progress?.committed || 0} / {progress?.total || count} 章　{amount(progress?.bytes || 0)}
              </span>
            </footer>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
