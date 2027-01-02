import { useState, type ReactNode } from 'react';
import { Copy, ExternalLink, ShieldCheck, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { getRuntime } from '../../lib/runtime';
import { readStorage, writeStorage } from './reading';
import { safeSiteUrl } from './sourcePolicy';
import type { Site } from './sources';

export function canIsolate(site: Site) {
  const runtime = getRuntime();
  if (!runtime.desktop || !['windows', 'macos'].includes(runtime.platform || '')) return false;
  try {
    const address = new URL(site.capabilities.home);
    return (
      address.protocol === 'https:' &&
      ['fanqienovel.com', 'www.qimao.com', 'chun18.com', 'openlibrary.org'].includes(address.hostname)
    );
  } catch {
    return false;
  }
}
export function profile(site: Site) {
  const n = readStorage<number>('account.' + site.id, 1);
  return [1, 2, 3].includes(n) ? n : 1;
}
async function website(
  site: Site,
  slot: number,
  action: 'open' | 'close' | 'clear' | 'browser',
  address?: string,
) {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('book_website', { source: site.id, slot, action, address });
}
export async function openSite(site: Site, raw: string) {
  const address = safeSiteUrl(site, raw);
  if (!address) throw new Error('站点地址不匹配');
  if (canIsolate(site)) {
    await website(site, profile(site), 'open', address);
    return;
  }
  window.open(address, '_blank', 'noopener,noreferrer');
}
export async function systemBrowser(site: Site, raw: string) {
  const url = safeSiteUrl(site, raw);
  if (!canIsolate(site) || !url) throw new Error('请使用同一书源的有效网址');
  await website(site, profile(site), 'browser', url);
}
// Only a search explicitly started in the trusted UI arms this one-shot
// selection. The unprivileged website never gets an IPC bridge.
export async function selectSiteWork(
  site: Site,
  address: string,
  signal: AbortSignal,
  choose: (url: string) => void,
  expire: () => void,
) {
  const slot = profile(site);
  const label = 'book-website-' + site.id.replaceAll('-', '') + '-' + slot;
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  if (signal.aborted) return;
  let consumed = false;
  const unlisten = await getCurrentWebviewWindow().listen<string>('book-site-work', ({ payload }) => {
    if (consumed || signal.aborted || payload !== label || profile(site) !== slot) return;
    consumed = true;
    void currentSiteUrl(site, true)
      .then((url) => {
        if (!signal.aborted) choose(url);
      })
      .catch(() => {
        consumed = false;
      });
  });
  if (signal.aborted) {
    unlisten();
    return;
  }
  const timer = window.setTimeout(() => {
    if (!consumed) expire();
  }, 10 * 60_000);
  signal.addEventListener(
    'abort',
    () => {
      unlisten();
      clearTimeout(timer);
    },
    { once: true },
  );
  await openSite(site, address);
}
export async function currentSiteUrl(site: Site, selected = false) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<string>('site_location', { source: site.id, slot: profile(site), selected });
}
export async function bringSiteResults(site: Site) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<[string, string][]>('site_search_results', { source: site.id, slot: profile(site) });
}
export async function printSiteChapter(site: Site, ticket: string, page: number, chapter: string) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<'pdf' | 'dialog' | null>('save_book_chapter', {
    source: site.id,
    slot: profile(site),
    ticket,
    page,
    chapter,
  });
}
export async function closeSiteWindows(site: Site) {
  if (canIsolate(site)) for (const n of [1, 2, 3]) await website(site, n, 'close');
}
export function SiteLink({
  site,
  url,
  children,
  className,
  onOpen,
}: {
  site: Site;
  url: string;
  children: ReactNode;
  className?: string;
  onOpen?: () => void;
}) {
  const href = safeSiteUrl(site, url);
  if (!href) return null;
  return (
    <a
      className={className}
      href={href}
      rel="noopener noreferrer"
      target="_blank"
      onClick={(event) => {
        if (canIsolate(site)) {
          event.preventDefault();
          void website(site, profile(site), 'open', href)
            .then(() => onOpen?.())
            .catch((e) => toast.error(String(e)));
        } else onOpen?.();
      }}
    >
      {children}
    </a>
  );
}

export function AccountSettings({ site, close }: { site: Site; close: () => void }) {
  const isolated = canIsolate(site);
  const [active, setActive] = useState(() => profile(site));
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = safeSiteUrl(site, site.capabilities.loginUrl || site.capabilities.home);
  async function run(action: 'select' | 'clear', slot: number) {
    setBusy(true);
    try {
      if (action === 'select') {
        await website(site, active, 'close');
        writeStorage('account.' + site.id, slot);
        if (profile(site) !== slot) throw new Error('无法保存账号空间选择');
        setActive(slot);
        setClearing(false);
      } else {
        await website(site, active, 'clear');
        setClearing(false);
        toast.success('已清除当前账号空间的浏览数据');
      }
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent showClose={!busy}>
        <DialogHeader>
          <DialogTitle>{site.capabilities.loginUrl ? '原站账号' : '原站浏览空间'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="flex items-center gap-2">
            <ShieldCheck size={20} className="text-accent" />
            <strong>{site.name}</strong>
          </div>
          <DialogDescription>
            请在原站登录或退出，会员状态和可读章节以网站显示为准。书架不会读取密码、验证码或登录凭据。
          </DialogDescription>
          {isolated ? (
            <div className="space-y-3">
              <p className="text-sm">为该书源选择独立的账号空间</p>
              <div className="flex gap-2">
                {[1, 2, 3].map((n) => (
                  <Button
                    key={n}
                    disabled={busy}
                    variant={n === active ? 'soft' : 'secondary'}
                    aria-pressed={n === active}
                    onClick={() => void run('select', n)}
                  >
                    <UserRound size={14} />
                    空间 {n}
                  </Button>
                ))}
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                每个空间保留各自的登录状态。切换会关闭当前站点窗口。本机收藏不含会员正文。
              </p>
              {clearing ? (
                <div role="alert" className="text-sm">
                  <p>将关闭原站窗口，并清除「空间 {active}」内的登录状态和站点数据。</p>
                  <div className="mt-2 flex gap-2">
                    <Button size="sm" onClick={() => setClearing(false)}>
                      取消
                    </Button>
                    <Button size="sm" loading={busy} onClick={() => run('clear', active)}>
                      确认清除
                    </Button>
                  </div>
                </div>
              ) : (
                <button className="text-sm text-danger" onClick={() => setClearing(true)}>
                  清除当前空间数据
                </button>
              )}
            </div>
          ) : (
            <p className="text-sm leading-6 text-muted-foreground">
              将使用当前浏览器的登录状态。如需其他账号，请在原站切换账号或使用浏览器的独立个人资料。主机与手机不会同步登录状态。
            </p>
          )}
          <div className="flex min-w-0 items-center gap-2 border-t pt-3 text-xs text-muted-foreground">
            <span className="truncate">{url}</span>
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto shrink-0"
              onClick={() =>
                navigator.clipboard
                  ?.writeText(url)
                  .then(() => toast.success('已复制网址'))
                  .catch(() => toast.error('请手动复制网址'))
              }
            >
              <Copy size={13} />
              复制
            </Button>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            关闭
          </Button>
          {site.enabled && url && (
            <SiteLink site={site} url={url} className="website-primary">
              {site.capabilities.loginUrl ? '前往原站登录' : '打开原站'}
              <ExternalLink size={14} />
            </SiteLink>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
