import type { OriginCatalog, OriginChapter, Site } from './sources';
import { chaptersOf, pageForChapter } from './originPolicy.ts';
import { normalize } from './sourcePolicy.ts';

export type Section = OriginChapter & { page: number; number: number; searchKey: string };

// One index per open work. Every network page is validated and indexed once.
// Loading page N does not flatten or re-index pages 1..N-1. A stopped request
// can continue at the first missing range, even after out-of-order jumps.
export class OriginDirectory {
  private pages = new Map<number, Section[]>();
  private addresses = new Map<string, Section>();
  private ordered?: Section[];
  private site: Site;
  private book: string;
  private catalog: OriginCatalog;
  constructor(site: Site, book: string, catalog: OriginCatalog, first: OriginChapter[]) {
    this.site = site;
    this.book = book;
    this.catalog = catalog;
    this.add(1, first);
  }
  get size() {
    return this.addresses.size;
  }
  get complete() {
    return this.pages.size === this.catalog.pages && this.size === this.catalog.total;
  }
  page(n: number) {
    return this.pages.get(n);
  }
  find(address: string) {
    return this.addresses.get(address);
  }
  at(number: number) {
    const target = pageForChapter(number, this.catalog.total, this.catalog.pageSize);
    return target ? this.page(target.page)?.[target.offset] : undefined;
  }
  add(n: number, links: readonly OriginChapter[]) {
    const cached = this.page(n);
    if (cached) return cached;
    const { pageSize, pages, total } = this.catalog;
    if (!Number.isInteger(n) || n < 1 || n > pages) throw new Error('目录页码超出范围');
    const offset = (n - 1) * pageSize;
    const rows = chaptersOf(this.site, this.book, links);
    if (
      n !== 1 &&
      (rows.length !== Math.min(pageSize, total - offset) ||
        !rows.length ||
        rows.some((r) => this.addresses.has(r.url)))
    ) {
      throw new Error('目录条数或顺序已变化，请刷新目录后再试');
    }
    const items = rows.map((c, i) => ({
      ...c,
      page: n,
      number: offset + i + 1,
      searchKey: normalize(c.title),
    }));
    for (const row of items) this.addresses.set(row.url, row);
    this.pages.set(n, items);
    this.ordered = undefined;
    return items;
  }
  // Extract only the chosen positions, even when unrelated pages between
  // the start of the book and the chosen range have never been requested.
  range(first: number, last: number): Section[] | undefined {
    const { total, pageSize } = this.catalog;
    const start = pageForChapter(first, total, pageSize);
    const end = pageForChapter(last, total, pageSize);
    if (!start || !end || last < first) return;
    const selected: Section[] = [];
    for (let n = start.page; n <= end.page; n++) {
      const page = this.page(n);
      if (!page) return;
      const begin = n === start.page ? start.offset : 0;
      const stop = n === end.page ? end.offset + 1 : page.length;
      for (let i = begin; i < stop; i++) {
        const item = page[i];
        if (!item || item.number !== first + selected.length) return;
        selected.push(item);
      }
    }
    return selected.length === last - first + 1 ? selected : undefined;
  }
  all() {
    if (!this.ordered) {
      const output: Section[] = [];
      for (let n = 1; n <= this.catalog.pages; n++) {
        const page = this.page(n);
        if (page) output.push(...page);
      }
      this.ordered = output;
    }
    return this.ordered;
  }
}
