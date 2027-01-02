import type { OriginCatalog, OriginChapter, Hit, Site, Preview } from './sources';
import type { DeviceCopy } from './deviceStore';
import { OriginDirectory, type Section } from './originDirectory.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export type EditionScope = 'whole' | 'public' | 'single' | 'range';
export interface Edition {
  siteId?: string;
  workUrl?: string;
  source: string;
  scope: EditionScope;
  total: number;
  signature: string;
  sheets: number;
  originalNumber?: number;
  lastNumber?: number;
}
export interface PrintSheet {
  width: number;
  height: number;
  data: Blob;
  crc: number;
}
export type PublicArticle = {
  title: string;
  paragraphs: number;
  characters: number;
  requiresLayout: boolean;
  text?: string;
};
export type ArticleRequest = {
  ticket: string;
  revision: number;
  number: number;
  address: string;
  confirmed: boolean;
};
export type Selection = { mode: EditionScope; total: number; chapters: Section[]; signature: string };
export const MAX_PAGES = 160;
export const MAX_CHAPTER_BYTES = 24 * 1024 * 1024;
export const MAX_EDITION_BYTES = 3 * 1024 * 1024 * 1024;
export const MAX_ZIP_FILES = 65000;

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
export function crcBytes(bytes: Uint8Array) {
  let state = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) state = crcTable[(state ^ bytes[i]) & 255] ^ (state >>> 8);
  return (state ^ -1) >>> 0;
}
export function pngInfo(data: Uint8Array) {
  if (data.byteLength < 96 || data.byteLength > 1350000) throw new Error('版面大小无效');
  const src = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (
    src.getUint32(0) !== 0x89504e47 ||
    src.getUint32(4) !== 0x0d0a1a0a ||
    src.getUint32(12) !== 0x49484452 ||
    src.getUint32(data.byteLength - 8) !== 0x49454e44
  )
    throw new Error('版面图像不完整');
  const width = src.getUint32(16),
    height = src.getUint32(20);
  if (width !== 960 || height < 108 || height > 1368 || (height - 48) % 60 !== 0)
    throw new Error('版面尺寸异常');
  // Validate every bounded PNG chunk before accepting a guest or imported page.
  // APNG, extra images and trailing payloads are not valid sheets.
  let cursor = 8,
    chunks = 0,
    pixels = false,
    end = false;
  while (cursor + 12 <= data.length && ++chunks <= 1024) {
    const n = src.getUint32(cursor),
      tag = src.getUint32(cursor + 4);
    const stop = cursor + 8 + n;
    if (stop + 4 > data.length || src.getUint32(stop) !== crcBytes(data.subarray(cursor + 4, stop)))
      throw new Error('版面图像损坏');
    if (
      chunks === 1 &&
      (n !== 13 || !((data[24] === 8 && [0, 2, 4, 6].includes(data[25])) || (data[24] === 4 && data[25] === 0)))
    )
      throw new Error('版面图像格式异常');
    if ((chunks > 1 && tag === 0x49484452) || tag === 0x6163544c) throw new Error('版面图像异常');
    if (tag === 0x49444154 && n) pixels = true;
    cursor = stop + 4;
    if (tag === 0x49454e44) {
      end = n === 0;
      break;
    }
  }
  if (!pixels || !end || cursor !== data.length) throw new Error('版面图像未完整载入');
  return { width, height };
}
export function toSheet(data: Uint8Array<ArrayBuffer>): PrintSheet {
  return { ...pngInfo(data), data: new Blob([data], { type: 'image/png' }), crc: crcBytes(data) };
}
export function decodeSheet(raw: string, number: number, article: PublicArticle) {
  const page = JSON.parse(raw);
  if (
    !page ||
    !article.requiresLayout ||
    !Number.isSafeInteger(number) ||
    number < 0 ||
    page.state !== 'page' ||
    typeof page.title !== 'string' ||
    page.title.replace(/\s/gu, '') !== article.title.replace(/\s/gu, '') ||
    typeof page.image !== 'string' ||
    !page.image.startsWith('data:image/png;base64,') ||
    page.image.length > 1800000 ||
    page.index !== number ||
    !Number.isInteger(page.pages) ||
    page.pages <= number ||
    page.pages > MAX_PAGES ||
    page.characters !== article.characters ||
    page.paragraphs !== article.paragraphs
  )
    throw new Error('原站版面或正文校验失败');
  const base64 = page.image.slice(22);
  const decoder = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  let bytes: Uint8Array<ArrayBuffer>;
  if (decoder) bytes = decoder.call(Uint8Array, base64);
  else {
    const body = atob(base64);
    bytes = new Uint8Array(body.length);
    for (let i = 0; i < body.length; i++) bytes[i] = body.charCodeAt(i);
  }
  const sheet = toSheet(bytes);
  if (sheet.width !== page.width || sheet.height !== page.height) throw new Error('版面尺寸不符');
  return { sheet, pages: page.pages as number };
}

export async function chooseChapters(
  list: readonly Section[],
  catalog: OriginCatalog,
  mode: EditionScope,
  signal: AbortSignal,
): Promise<Selection> {
  if (
    !list.length ||
    list.length > 30000 ||
    !Number.isSafeInteger(catalog.total) ||
    catalog.total < 1 ||
    catalog.total > 30000 ||
    !Number.isInteger(catalog.pageSize) ||
    catalog.pageSize < 1 ||
    catalog.pageSize > 500 ||
    catalog.pages !== Math.ceil(catalog.total / catalog.pageSize) ||
    !['whole', 'range', 'single', 'public'].includes(mode) ||
    (mode === 'single' ? list.length !== 1 : mode !== 'range' && list.length !== catalog.total)
  )
    throw new Error('目录尚未完整载入，不能保存全书');
  const unique = new Set<string>();
  const chapters: Section[] = [];
  const hash = sha256.create();
  const enc = new TextEncoder();
  for (let i = 0; i < list.length; i++) {
    if (!(i % 512)) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    const c = list[i];
    if (
      !c.title?.trim() ||
      typeof c.locked !== 'boolean' ||
      !c.url ||
      unique.has(c.url) ||
      !Number.isSafeInteger(c.number) ||
      c.number < 1 ||
      c.number > catalog.total ||
      (mode !== 'single' && c.number !== i + (mode === 'range' ? list[0].number : 1)) ||
      c.page !== Math.ceil(c.number / catalog.pageSize)
    )
      throw new Error('目录有重复、缺失或顺序变化，请刷新后重试');
    unique.add(c.url);
    hash.update(enc.encode(JSON.stringify([c.number, c.url, c.title, c.locked])));
    if (c.locked) {
      if (mode !== 'public') throw new Error('所选目录含受限章，只能单独选择公开章节');
    } else chapters.push(c);
  }
  if (!chapters.length) throw new Error('没有可保存的公开章节');
  if (mode === 'public' && chapters.length === catalog.total) mode = 'whole';
  return {
    mode,
    total: catalog.total,
    chapters,
    signature: bytesToHex(hash.digest()),
  };
}
const wholeSelections = new WeakMap<readonly Section[], { key: string; value: Promise<Selection> }>();
export function wholeSelection(rows: readonly Section[], catalog: OriginCatalog) {
  const key = [catalog.total, catalog.pageSize, catalog.pages, catalog.startPage].join('|');
  const cached = wholeSelections.get(rows);
  if (cached?.key === key) return cached.value;
  const value = chooseChapters(rows, catalog, 'whole', new AbortController().signal);
  wholeSelections.set(rows, { key, value });
  return value;
}
// Confirm the exact same selection when a 30-minute directory permit
// expires during a long transfer. Counts alone cannot detect insertions,
// replacements, or a newly locked chapter inside a previously saved prefix.
export async function renewedTicket(
  site: Site,
  book: Hit,
  previous: OriginCatalog,
  plan: Selection,
  next: Preview,
  signal: AbortSignal,
  getPage: (
    ticket: string,
    page: number,
    signal: AbortSignal,
  ) => Promise<{ page: number; chapters: OriginChapter[] }>,
) {
  signal.throwIfAborted();
  const changed = '原站目录发生变化，已保留下载进度。请刷新目录重新核对。';
  const c = next.siteCatalog;
  if (
    !c?.ticket ||
    next.book.url !== book.url ||
    c.total !== previous.total ||
    c.pages !== previous.pages ||
    c.pageSize !== previous.pageSize
  )
    throw new Error(changed);
  const directory = new OriginDirectory(site, book.url, c, next.siteLinks);
  const full = plan.mode === 'whole' || plan.mode === 'public';
  const first = full ? 1 : plan.chapters[0].number;
  const last = full ? c.total : plan.chapters.at(-1)!.number;
  for (let n = Math.max(2, Math.ceil(first / c.pageSize)); n <= Math.ceil(last / c.pageSize); n++) {
    signal.throwIfAborted();
    const data = await getPage(c.ticket, n, signal);
    if (data.page !== n) throw new Error(changed);
    directory.add(n, data.chapters);
  }
  const selected = directory.range(first, last);
  if (!selected) throw new Error(changed);
  const check = await chooseChapters(selected, c, plan.mode, signal);
  if (check.signature !== plan.signature || check.mode !== plan.mode) throw new Error(changed);
  return c.ticket;
}
export function savedSelection(copy: DeviceCopy, site: Site, book: Hit, selected: Selection) {
  const ed = copy.edition;
  return (
    ed &&
    ed.siteId === site.id &&
    ed.workUrl === book.url &&
    ed.scope === selected.mode &&
    ed.signature === selected.signature &&
    copy.version === site.revision &&
    copy.sections === selected.chapters.length &&
    ed.total === selected.total &&
    copy.privateCopy === site.capabilities.private
  );
}
export function verifiedComplete(
  copies: readonly DeviceCopy[],
  site: Site,
  book: Hit,
  selected: Selection,
) {
  return copies.find(
    (copy) =>
      copy.complete &&
      copy.received === copy.sections &&
      savedSelection(copy, site, book, selected),
  );
}
export function copyLabel(copy: DeviceCopy) {
  const e = copy.edition;
  if (!e) return '';
  if (e.scope === 'range') return '选章 · 第 ' + e.originalNumber + ' 至 ' + e.lastNumber + ' 章';
  if (e.scope === 'single') return '单章 · 原书第 ' + (e.originalNumber || 1) + ' 章';
  return (e.scope === 'whole' ? '全书' : '公开部分') + ' · ' + copy.received + ' / ' + copy.sections + ' 章';
}
export function chapterFingerprint(characters: number, text: string | null, sheets: PrintSheet[] | undefined) {
  if (characters < 160) return undefined;
  const content = sheets
    ? 'pages:' + sheets.map((p) => p.crc.toString(16)).join('-')
    : 'text:' + text?.replace(/\s/gu, '');
  return bytesToHex(sha256(new TextEncoder().encode(content)));
}
export function articleText(article: PublicArticle, expected: OriginChapter) {
  if (
    expected.locked ||
    typeof article.requiresLayout !== 'boolean' ||
    article.title !== expected.title ||
    !Number.isSafeInteger(article.paragraphs) ||
    article.paragraphs < 1 ||
    article.paragraphs > 8192 ||
    !Number.isSafeInteger(article.characters) ||
    article.characters <= 0 ||
    article.characters > 524288
  )
    throw new Error('章节身份或字数不匹配');
  if (article.requiresLayout) return null;
  if (
    !article.text ||
    article.text.length > 524288 ||
    !article.text.trim() ||
    Array.from(article.text.replace(/\s/gu, '')).length !== article.characters ||
    /[\u0000\ufffd\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u.test(article.text)
  )
    throw new Error('正文校验失败，请重新核对');
  return article.text;
}
export function createEdition(id: string, site: Site, book: Hit, plan: Selection): DeviceCopy {
  const single = plan.mode === 'single';
  const title =
    book.title +
    (plan.mode === 'range'
      ? ' · 第 ' + plan.chapters[0].number + '–' + plan.chapters.at(-1)!.number + ' 章'
      : single
        ? ' · ' + plan.chapters[0].title
        : plan.mode === 'public'
          ? ' · 公开章节'
          : '');
  return {
    id,
    title,
    author: book.author || '',
    format: 'epub',
    originalName: title + '.epub',
    size: 0,
    online: null,
    groupId: null,
    encoding: 'UTF-8',
    addedAt: Date.now(),
    readAt: null,
    section: 0,
    fraction: 0,
    sections: plan.chapters.length,
    currentTitle: null,
    privateCopy: site.capabilities.private,
    version: site.revision,
    baseReadAt: null,
    dirty: false,
    received: 0,
    complete: false,
    allowTextExport: site.capabilities.articleTxt === true,
    edition: {
      siteId: site.id,
      workUrl: book.url,
      source: site.name,
      scope: plan.mode,
      total: plan.total,
      signature: plan.signature,
      sheets: 0,
      originalNumber: plan.chapters[0].number,
      lastNumber: plan.chapters.at(-1)!.number,
    },
  };
}
