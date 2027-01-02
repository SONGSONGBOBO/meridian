import { useCallback, useSyncExternalStore } from 'react';
import { safeSiteUrl } from './sourcePolicy';
import type { Choice, Site, Hit } from './sources';
import { toast } from 'sonner';

const storageKey = 'meridian.books.web-links.v1';
const eventName = 'meridian-book-links';
export type SavedLink = {
  siteId: string;
  title: string;
  url: string;
  author: string;
  group: string;
  category?: string;
  chapter?: { title: string; url: string; page?: number };
  time: number;
};
let lastJson: string | null | undefined;
let links: SavedLink[] = [];
function read() {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw !== lastJson) {
      const data: SavedLink[] = JSON.parse(raw || '[]');
      links = Array.isArray(data)
        ? data.filter(
            (x) =>
              x &&
              typeof x.siteId === 'string' &&
              typeof x.url === 'string' &&
              typeof x.title === 'string' &&
              typeof x.group === 'string' &&
              typeof x.author === 'string' &&
              (x.category === undefined || typeof x.category === 'string') &&
              (!x.chapter || (typeof x.chapter.title === 'string' && typeof x.chapter.url === 'string')),
          )
        : [];
      lastJson = raw;
    }
    return links;
  } catch {
    return links;
  }
}
function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(eventName, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(eventName, listener);
  };
}
export function useSiteLinks() {
  return useSyncExternalStore(subscribe, read);
}
export function saveSiteLink(
  site: Site,
  hit: Hit,
  group: string | null,
  chapter?: { title: string; url: string; page?: number },
) {
  const url = safeSiteUrl(site, hit.url);
  if (!url || (chapter && !safeSiteUrl(site, chapter.url))) return false;
  const before = read();
  const result =
    group === null
      ? null
      : {
          siteId: site.id,
          title: hit.title || site.name,
          url,
          author: hit.author || '',
          group: group.trim().slice(0, 36),
          category: hit.category?.slice(0, 48),
          chapter: chapter && { title: chapter.title.slice(0, 220), url: chapter.url, page: chapter.page },
          time: Date.now(),
        };
  const next = before.filter((x) => x.siteId !== site.id || x.url !== url);
  if (result) next.unshift(result);
  if (next.length > 1000) {
    toast.error('本机收藏已达 1000 本，请先整理收藏');
    return false;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
    window.dispatchEvent(new Event(eventName));
    return true;
  } catch {
    toast.error('本机存储不可用，未保存收藏');
    return false;
  }
}

export function useSavedBook(choice: Choice) {
  const { site, hit } = choice;
  const saved = useSiteLinks().find((x) => x.siteId === site.id && x.url === hit.url);
  const record = useCallback(
    (chapter: { title: string; url: string; page?: number }) => {
      if (saved)
        saveSiteLink(
          site,
          { ...hit, title: saved.title, author: saved.author, category: saved.category },
          saved.group,
          chapter,
        );
    },
    [saved, site, hit],
  );
  return { saved, record };
}
