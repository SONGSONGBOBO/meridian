import { normalize } from './sourcePolicy.ts';
import type { Hit, OriginChapter, Site } from './sources';

export function originalSite(site: Site | undefined) {
  if (!site) return false;
  try {
    return ['https://fanqienovel.com', 'https://chun18.com'].includes(new URL(site.capabilities.home).origin);
  } catch {
    return false;
  }
}

// User-pasted share links often contain referral parameters and extra text.
// Accept just a canonical public link. Never use query data as a destination.
type Target = { url: string; chapter: boolean; catalogPage?: number };
export function lookupAddress(target: Target) {
  return target.catalogPage ? target.url + '/catalog/' + target.catalogPage : target.url;
}
export function publicAddress(site: Site, input: string): Target | null {
  if (!originalSite(site) || input.length > 4096) return null;
  try {
    const root = new URL(site.capabilities.home).origin;
    const url = new URL(input.trim());
    if (url.origin !== root || url.username || url.password) return null;
    const path = url.pathname.replace(/\/$/, '');
    if (url.hostname === 'fanqienovel.com') {
      const match = path.match(/^\/(page|reader)\/[0-9]{1,24}$/);
      return match ? { url: root + path, chapter: match[1] === 'reader' } : null;
    }
    const match = path.match(
      /^(\/book\/[\w-]{1,220}\/[\w-]{1,220})(?:\/(catalog(?:\/\d{1,3})?|[\w-]{1,220}))?$/,
    );
    if (!match) return null;
    if (match[2]?.startsWith('catalog/')) {
      const n = Number(match[2].slice(8));
      if (n < 1 || n > 150) return null;
      return { url: root + match[1], chapter: false, catalogPage: n };
    }
    const chapter = !!match[2] && !/^catalog(?:\/\d+)?$/.test(match[2]);
    return { url: root + (chapter ? path : match[1]), chapter };
  } catch {
    return null;
  }
}

export function pastedAddresses(sites: Site[], text: string) {
  if (text.length > 128 * 1024) return [];
  const out = new Map<string, Target & { site: Site }>();
  const sources = sites.filter(originalSite);
  for (const m of text.matchAll(
    /https:\/\/(?:fanqienovel\.com|chun18\.com)\/[A-Za-z0-9/_-]+(?=[\s?&#"'）)。，！、，》\]】,;；！]|$)/gi,
  )) {
    for (const site of sources) {
      const target = publicAddress(site, m[0]);
      if (target) {
        out.set(target.url, { site, ...target });
        break;
      }
    }
    if (out.size >= 60) break;
  }
  return Array.from(out.values());
}

export function manualHits(site: Site, raw: readonly [string, string][]): Hit[] {
  const found = new Map<string, Hit>();
  for (const [value, label] of raw.slice(0, 180)) {
    const target = publicAddress(site, value);
    if (!target || target.chapter) continue;
    const title = label
      .trim()
      .split('\n')[0]
      .replace(/[\u0000-\u001f\u007f]/gu, '')
      .slice(0, 120);
    if (!found.get(target.url)?.title)
      found.set(target.url, {
        title: /[\ue000-\uf8ff]/u.test(title) ? '' : title,
        author: '',
        intro: '',
        latest: '',
        url: target.url,
      });
    if (found.size >= 60) break;
  }
  return [...found.values()];
}

// Only an explicitly selected site can surface its private device bookmarks.
export function matchingSaved(
  sites: Site[],
  saved: readonly { siteId: string; url: string; title: string; author: string; category?: string }[],
  selected: string,
  query: string,
) {
  const allowed = new Map(
    sites
      .filter((s) => s.enabled && originalSite(s) && (selected ? s.id === selected : !s.capabilities.private))
      .map((s) => [s.id, s]),
  );
  const q = normalize(query);
  const results: { site: Site; hit: Hit }[] = [];
  if (!q) return results;
  for (const item of saved) {
    const site = allowed.get(item.siteId);
    if (!site || !normalize(item.title + ' ' + item.author + ' ' + (item.category || '')).includes(q)) continue;
    const address = publicAddress(site, item.url);
    if (!address || address.chapter) continue;
    results.push({
      site,
      hit: {
        title: item.title,
        author: item.author,
        category: item.category,
        url: address.url,
        intro: '',
        latest: '',
      },
    });
    if (results.length >= 80) break;
  }
  return results;
}

export function pageForChapter(index: number, total: number, pageSize: number) {
  if (!Number.isInteger(index) || index < 1 || index > total || !Number.isInteger(pageSize) || pageSize < 1)
    return null;
  return { page: Math.floor((index - 1) / pageSize) + 1, offset: (index - 1) % pageSize };
}
export function chaptersOf(site: Site, book: string, entries: readonly OriginChapter[]) {
  const links = new Map<string, OriginChapter>();
  for (const entry of entries) {
    const target = publicAddress(site, entry.url);
    if (!target?.chapter || !entry.title || links.has(target.url)) continue;
    if (target.url.startsWith('https://chun18.com/') && !target.url.startsWith(book + '/')) continue;
    links.set(target.url, { ...entry, url: target.url });
  }
  return [...links.values()];
}

function html(value: string) {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (c) => map[c]);
}
// Portable, inert reading list. No JavaScript, page ticket, search query, cookies
// or linked resources. Navigation and rights stay with the original site.
export async function catalogFile(
  site: Site,
  book: Hit,
  source: readonly OriginChapter[],
  signal?: AbortSignal,
) {
  const address = publicAddress(site, book.url);
  if (!address || address.chapter) throw new Error('无效的作品地址');
  const seen = new Set<string>();
  const chunks: BlobPart[] = [];
  // Limit transient memory to one page. Yield between pages on long works,
  // so a 30k-entry export remains cancellable on a mobile webview.
  for (let start = 0; start < source.length; start += 300) {
    if (start && source.length > 600) await new Promise((resolve) => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const rows = chaptersOf(site, address.url, source.slice(start, start + 300));
    let part = '';
    for (const c of rows) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      part +=
        '<li><a rel="noreferrer" href="' +
        html(c.url) +
        '">' +
        html(c.title) +
        '</a>' +
        (c.locked ? ' <small>原站验证</small>' : '') +
        '</li>';
    }
    chunks.push(part);
  }
  if (!seen.size) throw new Error('没有可保存的目录');
  const head =
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\';base-uri \'none\';form-action \'none\'"><title>' +
    html(book.title) +
    ' · 章节目录</title><style>body{max-width:44rem;margin:auto;padding:2rem 1.25rem;font:16px/1.75 system-ui;color:#243346}h1{font:700 26px/1.4 serif}li{border-bottom:1px solid #d9e0e7;padding:6px 0}a{color:#15628a;text-underline-offset:.2rem}small{color:#52697d}</style><body><h1>' +
    html(book.title) +
    '</h1><p>' +
    html(book.author) +
    ' · <a rel="noreferrer" href="' +
    html(address.url) +
    '">' +
    html(site.name) +
    '</a></p><p><small>本文件保存 ' +
    seen.size +
    ' 条章节链接，不含正文。点击章节需联网，阅读权限由原站核对。</small></p><ol>';
  return new Blob([head, ...chunks, '</ol></body></html>'], { type: 'text/html;charset=utf-8' });
}
