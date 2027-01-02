import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle, BookOpen, CalendarDays, CheckCircle2, ChevronLeft, ChevronRight, Film, FolderOpen,
  Layers3, ListMusic, ListTree, Music2, Search, Tags, Tv, type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../../../components/ui/dialog';
import { Spinner } from '../../../components/ui/spinner';
import { command, problem, queryScope } from './api';
import { kindLabels, safeText, type Command, type Kind, type Result } from './model';

export const kindIcons: Record<Kind, LucideIcon> = {
  live: Tv, guide: CalendarDays, vod: Film, book: BookOpen, music: Music2,
  collection: Layers3, playlist: ListMusic, list: ListTree, tag: Tags,
};

export function KindIcon({ kind }: { kind: Kind }) {
  const Icon = kindIcons[kind] ?? FolderOpen;
  return <span aria-hidden className="gs-kind"><Icon size={17} /></span>;
}

export function SearchBox({ value, set, label }: { value: string; set: (v: string) => void; label: string }) {
  return (
    <div className="gs-search">
      <Search size={15} aria-hidden />
      <Input type="search" autoComplete="off" aria-label={label} placeholder={label}
        value={value} onChange={e => set(e.target.value)} className="pl-9" />
    </div>
  );
}

export function PageControls({ page, set, size, total }: {
  page: number; set: (page: number) => void; size: number; total: number;
}) {
  const count = Math.ceil(total / size);
  return count > 1 && (
    <div className="gs-pages" role="group" aria-label="翻页">
      <Button size="sm" disabled={!page} onClick={() => set(page - 1)} aria-label="上一页" title="上一页">
        <ChevronLeft size={15} />
      </Button>
      <select value={page} aria-label="跳到指定页" onChange={e => set(Number(e.target.value))}>
        {Array.from({ length: count }, (_, index) => <option key={index} value={index}>{index + 1} / {count}</option>)}
      </select>
      <Button size="sm" disabled={page >= count - 1} onClick={() => set(page + 1)} aria-label="下一页" title="下一页">
        <ChevronRight size={15} />
      </Button>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="gs-empty">
      <FolderOpen size={25} aria-hidden />
      <h3>{title}</h3>
      {children}
    </div>
  );
}

export function Notice({ children, tone = 'warning' }: {
  children: ReactNode; tone?: 'warning' | 'danger' | 'info' | 'success';
}) {
  const Icon = tone === 'success' ? CheckCircle2 : AlertCircle;
  return (
    <div className={'gs-notice gs-' + tone} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon size={16} aria-hidden /><div>{children}</div>
    </div>
  );
}

export function Loading({ children = '正在读取同步信息…' }: { children?: ReactNode }) {
  return <div className="gs-loading" role="status"><Spinner />{children}</div>;
}

export function Modal({ title, description, close, busy = false, error, children, footer, wide }: {
  title: string; description: ReactNode; close: () => void; busy?: boolean; error?: string; children?: ReactNode;
  footer?: ReactNode; wide?: boolean;
}) {
  const opener = useRef(document.activeElement);
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent className="gs-modal" size={wide ? 'lg' : 'md'} showClose={!busy}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const node = opener.current;
          const target = node instanceof HTMLElement && node.isConnected && !node.matches(':disabled')
            ? node : document.querySelector<HTMLElement>('.gs-header h1');
          target?.focus({ preventScroll: true });
        }}>
        <DialogHeader>
          <div className="min-w-0 space-y-1">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody aria-busy={busy} className="space-y-4">
          {children}
        </DialogBody>
        {error && <div className="gs-modal-error"><Notice tone="danger">{error}</Notice></div>}
        <DialogFooter>
          <Button disabled={busy} onClick={close}>{footer ? '取消' : '关闭'}</Button>
          {footer}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SourceTitle({ kind, name, children }: { kind: Kind; name: string; children: ReactNode }) {
  const label = safeText(name, '未命名来源');
  return (
    <div className="gs-title">
      <KindIcon kind={kind} />
      <div>
        <strong title={label}>{label}</strong>
        <div className="gs-meta"><span>{kindLabels[kind] ?? '其他来源'}</span>{children}</div>
      </div>
    </div>
  );
}

// Pairing codes and list drafts are deliberately kept out of mutation caches.
export function useWriter(workspace: string) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => { running.current?.abort(); }, [workspace]);
  async function send(body: Command, done?: (result: Result) => void) {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await command(workspace, body, controller.signal);
      if (controller.signal.aborted) return;
      if (body.action !== 'issue' && body.action !== 'accept') {
        toast.success(safeText(result.message, '操作已完成'));
      }
      if (body.action === 'accept') toast.success('已完成同步配对');
      // Include inactive module queries so a return to a cached catalogue
      // cannot revive an older configuration.
      if (['subscribe', 'pull', 'sync', 'resolve', 'rollback', 'decide', 'unsubscribe'].includes(body.action)) {
        for (const key of ['live-catalog', 'live-guide', 'online-films', 'music', 'music-station',
          'book-sources', 'book-menu', 'book-feed', 'books']) {
          void client.invalidateQueries({ queryKey: [key] });
        }
      }
      done?.(result);
    } catch (cause) {
      if (!controller.signal.aborted) setError(body.action === 'accept'
        ? '配对未完成，请核对配对码、有效期和组主机连接。' : problem(cause));
    } finally {
      if (!controller.signal.aborted) {
        running.current = null;
        setBusy(false);
      }
      // A stale revision, revoked privilege, or aborted response may still
      // have changed server state. Reconcile even when a write failed.
      void client.invalidateQueries({ queryKey: queryScope(workspace) });
    }
  }
  return { busy, error, setError, send };
}
