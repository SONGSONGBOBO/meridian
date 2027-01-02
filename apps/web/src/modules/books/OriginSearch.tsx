import { useEffect, useRef, useState } from 'react';
import { BookPanel } from './BookPanel';
import type { SiteAlternative } from './sitePageState';
import { ArrowDownToLine, BookOpen, ClipboardPaste } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { toast } from 'sonner';
import { bringSiteResults, canIsolate, currentSiteUrl, openSite, selectSiteWork } from './SiteAccess';
import { lookupAddress, manualHits, originalSite, pastedAddresses, publicAddress } from './originPolicy';
import { resolveSiteHit, type Hit, type Site } from './sources';
import { errorMessage } from '../../lib/http';

// Search and Discover share a single, explicitly armed selection per view.
// Changing sites, editing the query, unmounting or pressing Stop releases both
// the native event subscription and any in-flight public metadata request.
export function useSitePicker(scope: string) {
  const pending = useRef<AbortController | null>(null);
  const [panel, setPanel] = useState<{
    site: Site;
    url: string;
    choose: (raw: string) => void;
    results?: (raw: [string, string][]) => void;
  }>();
  const [waiting, setWaiting] = useState('');
  const [resolving, setResolving] = useState(false);
  useEffect(() => {
    setPanel(undefined);
    setWaiting('');
    setResolving(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [scope]);
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setPanel(undefined);
    setWaiting('');
    setResolving(false);
  }
  function begin(site: Site, url: string, chosen: (hit: Hit) => void, fromList?: (items: Hit[]) => void) {
    cancel();
    if (!canIsolate(site)) {
      void openSite(site, url).catch((e) => toast.error(String(e)));
      return;
    }
    const attempt = new AbortController();
    const { signal } = attempt;
    pending.current = attempt;
    setWaiting(site.id);
    const accept = (raw: string) => {
      if (signal.aborted) return;
      const target = publicAddress(site, raw);
      if (!target || target.chapter) {
        cancel();
        return;
      }
      setResolving(true);
      void resolveSiteHit(site, target.url, signal)
        .then((hit) => {
          if (!signal.aborted) chosen(hit);
        })
        .catch((e) => {
          if (!signal.aborted) toast.error(errorMessage(e));
        })
        .finally(() => {
          if (!signal.aborted) cancel();
        });
    };
    if (site.capabilities.embeddedReader) {
      setPanel({
        site,
        url,
        results: fromList
          ? (rows) => {
              if (signal.aborted) return;
              const items = manualHits(site, rows);
              if (!items.length) return;
              cancel();
              fromList(items);
            }
          : undefined,
        choose: (raw) => {
          if (publicAddress(site, raw)?.chapter !== false) return;
          setPanel(undefined);
          accept(raw);
        },
      });
      return;
    }
    void selectSiteWork(site, url, signal, accept, cancel).catch((e) => {
      if (!signal.aborted) {
        cancel();
        toast.error(String(e));
      }
    });
  }
  return { waiting, resolving, cancel, begin, panel };
}

export function PickerStatus({
  picker,
  alternative,
}: {
  picker: ReturnType<typeof useSitePicker>;
  alternative?: SiteAlternative;
}) {
  if (!picker.waiting) return null;
  if (picker.panel)
    return (
      <BookPanel
        site={picker.panel.site}
        url={picker.panel.url}
        close={picker.cancel}
        changed={picker.panel.choose}
        useResults={picker.panel.results}
        alternative={alternative}
      />
    );
  return (
    <div role="status" className="origin-progress">
      <span>
        {picker.resolving
          ? '正在读取选中的作品与目录…'
          : '在原站点选书名，书架会自动带回这一本。原站显示 0 项时，可在该页再次提交搜索。'}
      </span>
      <Button size="sm" variant="ghost" onClick={picker.cancel}>
        取消自动带回
      </Button>
    </div>
  );
}

type Props = {
  site: Site;
  busy: boolean;
  bring: (hits: Hit[]) => void;
  lookup: (address: string) => void;
};

// Parse the user's selection in an inert template. Do not attach clipboard HTML
// to the document, navigate to its links or allow it to determine an origin.
export function readBookSelection(site: Site, clipboard: DataTransfer) {
  const html = clipboard.getData('text/html');
  if (!originalSite(site) || !html || html.length > 512 * 1024) return [];
  const tree = document.createElement('template');
  tree.innerHTML = html;
  const links = tree.content.querySelectorAll('a[href]');
  const rows: [string, string][] = [];
  for (let i = 0; i < Math.min(links.length, 500) && rows.length < 180; i++) {
    const a = links[i];
    const address = a.getAttribute('href') || '';
    if (!address.startsWith('https://') && (!address.startsWith('/') || address.startsWith('//'))) continue;
    try {
      const raw = new URL(address, site.capabilities.home);
      const safe = publicAddress(site, raw.href);
      if (safe && !safe.chapter) rows.push([safe.url, a.getAttribute('title') || a.textContent || '']);
    } catch {
      /* unrelated selection */
    }
  }
  return manualHits(site, rows);
}

export function OriginSearch({ site, busy, bring, lookup }: Props) {
  const [working, setWorking] = useState(false);
  const [show, setShow] = useState(false);
  const [manual, setManual] = useState('');
  async function bringBack(list: boolean) {
    setWorking(true);
    try {
      if (list) {
        const hits = manualHits(site, await bringSiteResults(site));
        if (!hits.length) throw new Error('尚无可带回的作品。请等待原站显示搜索结果，或在原站打开一本书。');
        bring(hits);
      } else {
        const address = publicAddress(site, await currentSiteUrl(site));
        if (!address) throw new Error('请在原站打开作品详情或章节。');
        lookup(address.url);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }
  function accept(input: string) {
    const links = pastedAddresses([site], input);
    if (!links.length) {
      toast.error('请粘贴此站的作品详情或章节链接');
      return;
    }
    if (links.length === 1) {
      lookup(lookupAddress(links[0]));
    } else {
      const hits = manualHits(
        site,
        links.map((x) => [x.url, '']),
      );
      if (!hits.length) {
        toast.error('章节链接请逐条打开');
        return;
      }
      bring(hits);
    }
    setManual('');
    setShow(false);
  }
  const disabled = busy || working;
  return (
    <div className="site-result-import">
      <div className="origin-actions">
        {canIsolate(site) && (
          <>
            <Button size="sm" disabled={disabled} onClick={() => bringBack(true)}>
              <ArrowDownToLine size={14} />
              带回本页结果
            </Button>
            <Button size="sm" disabled={disabled} onClick={() => bringBack(false)}>
              <BookOpen size={14} />
              带回当前作品
            </Button>
          </>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() => setShow(!show)}
          aria-expanded={show}
        >
          <ClipboardPaste size={14} />
          粘贴作品链接
        </Button>
      </div>
      {show && (
        <div className="my-2 space-y-2">
          <textarea
            className="w-full rounded-md border bg-background p-2 text-sm"
            rows={3}
            value={manual}
            maxLength={50000}
            onChange={(e) => setManual(e.target.value)}
            placeholder="粘贴分享文字、作品或章节链接。也可以从原站复制多条作品链接。"
            aria-label="从原站带回作品"
            onPaste={(event) => {
              const hits = readBookSelection(site, event.clipboardData);
              if (hits.length > 1) {
                event.preventDefault();
                bring(hits);
                setManual('');
                setShow(false);
              } else if (hits.length === 1) {
                event.preventDefault();
                setManual(hits[0].url);
              }
            }}
          />
          <Button size="sm" onClick={() => accept(manual)} disabled={!manual.trim() || disabled}>
            解析链接
          </Button>
        </div>
      )}
      <p className="source-note">
        {working
          ? '正在核对当前原站窗口…'
          : canIsolate(site)
            ? '可带回当前页的作品链接。卡片没有链接时，在原站点击书名即可选书。'
            : '站内搜索会在新页面打开。选好作品后，可把分享文字或链接粘贴回书架。'}
      </p>
    </div>
  );
}
