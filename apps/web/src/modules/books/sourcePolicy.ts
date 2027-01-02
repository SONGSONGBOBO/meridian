import type { Choice, Site, Hit } from './sources';
import type { Book } from './api';

export const searchBatch = 10;

export function linkTerm(q: string) {
  return /^https?:\/\//i.test(q.trim());
}

export function sourceGroups(s: Site) {
  return s.group
    .split(/[,，;；\n]/u)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function eligible(sites: Site[], selected: string, term: string, group = '') {
  const direct = linkTerm(term);
  let origin = '';
  if (direct) {
    try {
      origin = new URL(term.trim()).origin;
    } catch {
      return [];
    }
  }
  return sites
    .filter((s) => {
      if (!s.enabled || (selected ? s.id !== selected : s.capabilities?.private)) return false;
      if (!selected && group && !sourceGroups(s).includes(group)) return false;
      if (direct) {
        const home = s.address || s.capabilities?.home;
        if (!home) return !!selected;
        try {
          return new URL(home).origin === origin;
        } catch {
          return false;
        }
      }
      return s.searchable && (!!selected || s.capabilities?.aggregate !== false);
    })
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.errors || 0) - (b.errors || 0));
}
export function targetsFor(sites: Site[], selected: string, term: string) {
  return eligible(sites, selected, term).slice(0, searchBatch);
}

export function normalize(value: string) {
  return value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/^[《「](.+)[》」]$/u, '$1')
    .replace(/\s+/gu, ' ');
}
export function workKey(site: Site, hit: Hit) {
  const name = normalize(hit.title),
    writer = normalize(hit.author.replace(/^\s*作者\s*[:：]\s*/, ''));
  return !name || !writer || /^(佚名|无名氏|不详|未知|匿名|unknown)$/u.test(writer)
    ? JSON.stringify([site.id, hit.url])
    : JSON.stringify([name, writer]);
}
export type SearchMode = 'all' | 'title' | 'author';
export type SearchResult = { site: Site; hits: Hit[]; error?: string; local?: boolean; brought?: boolean };
export type Work = { key: string; copies: Choice[]; score: number };
export function combine(results: SearchResult[], term: string, mode: SearchMode, split: boolean): Work[] {
  const query = normalize(term),
    direct = linkTerm(term);
  const groups = new Map<string, Work>();
  const known = new Set<string>();
  // Stable sorting makes the preferred source independent of response order.
  const ordered = [...results].sort(
    (a, b) =>
      (b.site.priority || 0) - (a.site.priority || 0) ||
      Number(!!b.site.capabilities?.reader) - Number(!!a.site.capabilities?.reader) ||
      (a.site.errors || 0) - (b.site.errors || 0) ||
      a.site.id.localeCompare(b.site.id),
  );
  for (const { site, hits } of ordered)
    for (const hit of hits) {
      const name = normalize(hit.title),
        author = normalize(hit.author);
      if (!direct && ((mode === 'title' && name !== query) || (mode === 'author' && !author.includes(query))))
        continue;
      const exact = JSON.stringify([site.id, hit.url]);
      if (known.has(exact)) continue;
      known.add(exact);
      let key = split ? exact : workKey(site, hit);
      // Distinct editions on the same site stay visible even for identical metadata.
      if (groups.get(key)?.copies.some((c) => c.site.id === site.id)) key = exact;
      const score =
        (name === query
          ? 1000
          : name.startsWith(query)
            ? 600
            : name.includes(query)
              ? 380
              : author === query
                ? 320
                : author.includes(query)
                  ? 200
                  : 0) +
        (site.priority || 0) +
        (site.capabilities?.reader ? 40 : 0) +
        (site.capabilities?.download ? 10 : 0) -
        Math.min(30, site.errors || 0);
      const existing = groups.get(key);
      if (existing) {
        existing.copies.push({ site, hit });
        existing.score = Math.max(existing.score, score);
      } else groups.set(key, { key, copies: [{ site, hit }], score });
    }
  const out = Array.from(groups.values());
  return split ? out : out.sort((a, b) => b.score - a.score || b.copies.length - a.copies.length);
}

export function safeSiteUrl(site: Site, raw: string | undefined | null) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const origin = new URL(site.capabilities?.home || site.address);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && url.origin === origin.origin
      ? url.href
      : '';
  } catch {
    return '';
  }
}
export function websiteSearch(site: Site, term: string) {
  const page = safeSiteUrl(site, site.capabilities?.searchPage);
  if (!page || linkTerm(term)) return '';
  const url = new URL(page);
  if (url.hostname === 'fanqienovel.com' && term.trim()) {
    if (/^[.]{1,2}$/.test(term.trim())) return '';
    url.pathname = '/search/' + encodeURIComponent(term.trim());
  }
  if (url.hostname === 'chun18.com' && term.trim()) url.searchParams.set('keyword', term.trim());
  if (url.hostname === 'openlibrary.org' && term.trim()) url.searchParams.set('q', term.trim());
  return url.href;
}

export function updateHistory(history: string[], term: string) {
  const key = term.trim();
  if (!key || key.length > 64 || linkTerm(key)) return history;
  return [key, ...history.filter((v) => normalize(v) !== normalize(key))].slice(0, 12);
}

export function downloadLabel(book: Book, workspace: string) {
  const state = book.online;
  if (!state) return '';
  if (state.locked && state.locked >= book.sections) return '原站验证';
  if (state.saved >= book.sections - (state.locked || 0)) return state.locked ? '公开章已下载' : '已下载';
  if (state.downloadStatus === 'retry') return '等待重试';
  if (state.job && state.owner === workspace) return '下载中 ' + state.saved + '/' + book.sections;
  if (state.failure || state.job) return '已暂停 ' + state.saved + '/' + book.sections;
  if (state.additions) return '更新 ' + state.additions + ' 章';
  return state.saved ? '已保存 ' + state.saved + '/' + book.sections : state.source;
}

// Results from a single visible recommendation page, not a second web search.
export function matchesInLists(sections: readonly { books: Hit[] }[], query: string): Hit[] {
  const term = normalize(query);
  const unique = new Map<string, Hit>();
  if (!term) return [];
  for (const group of sections)
    for (const item of group.books) {
      if (normalize(item.title + ' ' + item.author + ' ' + (item.category || '')).includes(term))
        unique.set(item.url, item);
      if (unique.size >= 80) return Array.from(unique.values());
    }
  return Array.from(unique.values());
}

export function localPicks(
  items: Choice[],
  saved: readonly { siteId: string; url: string; title: string; author: string; category?: string }[],
  recent: Pick<Book, 'author' | 'title'>[],
) {
  const read = new Set([...saved, ...recent].map((v) => normalize(v.title)));
  const authors = new Set([...saved, ...recent].map((v) => normalize(v.author)).filter(Boolean));
  const categories = new Set(saved.map((v) => normalize(v.category || '')).filter(Boolean));
  const choices = new Map<string, { item: Choice; score: number }>();
  for (const item of items) {
    const { site, hit } = item;
    if (site.capabilities.private || read.has(normalize(hit.title))) continue;
    const score =
      Number(authors.has(normalize(hit.author))) * 4 +
      Number(categories.has(normalize(hit.category || ''))) * 2;
    if (!score) continue;
    const key = workKey(site, hit);
    const same = choices.get(key);
    if (!same || same.score < score) choices.set(key, { item, score });
  }
  return [...choices.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((e) => e.item);
}

export function adultSite(site: Site) {
  try {
    const domain = new URL(site.capabilities.home).hostname.replace(/\.$/, '');
    return domain === 'chun18.com' || domain === 'www.chun18.com';
  } catch {
    return false;
  }
}
export function reusableFeed(
  previous: { data: import('./sources').Feed; page: number; at: number } | undefined,
  channel: number,
  page: number,
  now: number,
) {
  return (
    !!previous &&
    previous.page === page &&
    now >= previous.at &&
    now - previous.at < 60000 &&
    previous.data.sections.some((s) => s.channel.id === channel)
  );
}
