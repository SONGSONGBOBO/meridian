import type { Book, Heading } from './api';
import type { Hit, Site } from './sources';
import { normalize } from './sourcePolicy.ts';
const titleKey = (title: string) => normalize(title).replace(/[\s《》「」『』]/gu, '');
function writer(author: string) {
  const key = titleKey(author || '').replace(/^作者:/u, '');
  return /^(?:佚名|未知|匿名|无名氏|unknown)$/u.test(key) ? '' : key;
}
export function sameWork(a: Pick<Hit, 'title' | 'author'>, b: Pick<Hit, 'title' | 'author'>) {
  const title = titleKey(a.title);
  const left = writer(a.author),
    right = writer(b.author);
  return !!title && title === titleKey(b.title) && (!left || !right || left === right);
}
export function alternativeSites(origin: Site, sites: readonly Site[]) {
  if (origin.capabilities.private) return [];
  return sites
    .filter(
      (s) =>
        s.enabled &&
        s.id !== origin.id &&
        s.searchable &&
        !s.capabilities.private &&
        s.capabilities.aggregate &&
        (s.capabilities.reader || s.kind === 3),
    )
    .sort((a, b) => b.priority - a.priority || a.errors - b.errors)
    .slice(0, 10);
}
// A sequence number cannot identify the same chapter across editions.
export function uniqueHeading(items: Heading[], title: string) {
  if (!title.trim() || items.length > 100) return;
  const found = items.filter((h) => titleKey(h.title) === titleKey(title));
  if (found.length === 1 && !found[0].locked) return found[0].section;
}
export function describeEdition(b: Book) {
  return [
    b.online?.source || b.format.toUpperCase(),
    b.author || '作者未标明',
    b.sections ? b.sections + (b.format === 'pdf' ? ' 页' : ' 章') : '',
  ]
    .filter(Boolean)
    .join('　');
}
