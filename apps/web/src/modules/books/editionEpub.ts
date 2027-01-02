import { deviceStore, freshId, type DeviceCopy } from './deviceStore.ts';
import { zip, openZip, utf8, type Entry } from './editionZip.ts';
import { MAX_PAGES, MAX_CHAPTER_BYTES, toSheet, type PrintSheet } from './siteEdition.ts';
import type { Chapter } from './api';

function xml(s: string) {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
function text(s: string) {
  return s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}
const entry = (name: string, content: string) => ({ name, body: utf8(content) });
const xhtml = (title: string, content: string) =>
  '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh"><head><title>' +
  xml(title) +
  '</title></head><body><h1>' +
  xml(title) +
  '</h1>' +
  content +
  '</body></html>';
type Markup = { title: string; pages: number; ordinal: number };
async function* entries(copy: DeviceCopy, get: (index: number) => Promise<Chapter>): AsyncGenerator<Entry> {
  if (!copy.edition || !copy.complete || copy.received !== copy.sections)
    throw new Error('尚未完整保存所选章节');
  yield entry('mimetype', 'application/epub+zip');
  yield entry(
    'META-INF/container.xml',
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  );
  const records: Markup[] = [];
  let manifest = '',
    toc = '',
    spine = '';
  let lastOrdinal = 0,
    hasSheets = false;
  const edition = copy.edition;
  for (let n = 0; n < copy.sections; n++) {
    const ch = await get(n);
    if (ch.section !== n) throw new Error('章节顺序有误');
    const ordinal = ch.originalNumber ?? n + 1;
    if (
      !Number.isSafeInteger(ordinal) ||
      ordinal <= lastOrdinal ||
      ordinal > edition.total ||
      !ch.title.trim() ||
      ch.title.length > 500 ||
      (edition.scope === 'whole' && ordinal !== n + 1) ||
      (edition.scope === 'range' && ordinal !== (edition.originalNumber || 1) + n)
    )
      throw new Error('章节编号或标题与所选目录不一致');
    lastOrdinal = ordinal;
    const pages = ch.sheets?.length ?? 0;
    records.push({ title: ch.title, ordinal, pages });
    let main = '';
    if (ch.sheets?.length) {
      if (ch.text.trim()) throw new Error('章节不能同时包含文字和图文版面');
      hasSheets = true;
      for (const [i, sheet] of ch.sheets.entries()) {
        const path = 'p' + n + '_' + i + '.png';
        const bytes = new Uint8Array(await sheet.data.arrayBuffer());
        yield { name: 'EPUB/' + path, body: bytes };
        manifest += '<item id="p' + n + '_' + i + '" href="' + path + '" media-type="image/png"/>';
        main +=
          '<div style="break-inside:avoid;margin:0"><img src="' +
          path +
          '" style="display:block;width:100%;height:auto;max-width:960px;margin:auto" alt="正文第 ' +
          (i + 1) +
          ' 页"/></div>';
      }
    } else {
      if (!ch.text.trim()) throw new Error('正文缺失');
      main = ch.text
        .trimEnd()
        .split('\n')
        .map((p) => '<p>' + xml(p) + '</p>')
        .join('');
    }
    const file = 'c' + n + '.xhtml';
    yield entry('EPUB/' + file, xhtml(ch.title, main));
    manifest += '<item id="c' + n + '" href="' + file + '" media-type="application/xhtml+xml"/>';
    spine += '<itemref idref="c' + n + '"/>';
    toc += '<li><a href="' + file + '">' + xml(ch.title) + '</a></li>';
  }
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  yield entry('EPUB/nav.xhtml', xhtml('目录', '<nav epub:type="toc" id="toc"><ol>' + toc + '</ol></nav>'));
  yield entry(
    'EPUB/package.opf',
    '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">urn:meridian:' +
      xml(copy.id) +
      '</dc:identifier><dc:title>' +
      xml(copy.title) +
      '</dc:title><dc:language>zh</dc:language><dc:creator>' +
      xml(copy.author) +
      '</dc:creator><meta property="dcterms:modified">' +
      date +
      '</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
      manifest +
      '</manifest><spine>' +
      spine +
      '</spine></package>',
  );
  // Portable local import manifest. Do not include server IDs, profile,
  // browsing addresses, access stamps, progress or credentials.
  const ed = copy.edition;
  yield entry(
    'META-INF/meridian.json',
    JSON.stringify({
      v: 1,
      title: copy.title,
      author: copy.author,
      source: ed.source,
      scope: ed.scope,
      total: ed.total,
      private: copy.privateCopy,
      txt: copy.allowTextExport && !hasSheets,
      records,
    }),
  );
}
export function editionStream(copy: DeviceCopy, get = (i: number) => deviceStore.chapter(copy.id, i)) {
  const chunks = zip(entries(copy, get));
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}
const decoder = new TextDecoder('utf-8', { fatal: true });
function field(s: unknown, max = 300) {
  if (typeof s !== 'string' || s.length > max || /[\u0000-\u001f]/u.test(s))
    throw new Error('EPUB 书目信息无效');
  return s;
}
// The local reader never runs imported XHTML or dereferences its URLs.
// Read only the named text/PNG representation in a Meridian package.
export async function readEdition(file: File, signal: AbortSignal, makePrivate: boolean) {
  const zipReader = await openZip(file, signal);
  if (!zipReader) return null;
  const load = zipReader;
  if (decoder.decode(await load('mimetype', 48)) !== 'application/epub+zip') throw new Error('文件格式不正确');
  const meta = JSON.parse(decoder.decode(await load('META-INF/meridian.json', 28 * 1024 * 1024)));
  const count = meta?.records?.length;
  if (
    meta?.v !== 1 ||
    !Array.isArray(meta.records) ||
    !count ||
    count > 30000 ||
    !Number.isInteger(meta.total) ||
    meta.total < count ||
    meta.total > 30000 ||
    !['whole', 'single', 'public', 'range'].includes(meta.scope) ||
    (meta.scope === 'whole' && meta.total !== count) ||
    (meta.scope === 'single' && count !== 1)
  )
    throw new Error('EPUB 章节清单不完整');
  let last = 0,
    pages = 0;
  for (const item of meta.records) {
    if (
      !Number.isInteger(item.ordinal) ||
      item.ordinal <= last ||
      (meta.scope === 'range' && last !== 0 && item.ordinal !== last + 1) ||
      item.ordinal > meta.total ||
      !Number.isInteger(item.pages) ||
      item.pages < 0 ||
      item.pages > MAX_PAGES ||
      !field(item.title, 500).trim()
    )
      throw new Error('EPUB 章节信息有误');
    last = item.ordinal;
    pages += item.pages;
  }
  if (
    load.count !== count + pages + 5 ||
    count + pages > 65000 ||
    !field(meta.title, 700).trim() ||
    typeof meta.private !== 'boolean' ||
    typeof meta.txt !== 'boolean'
  )
    throw new Error('EPUB 书目或版面数不一致');
  // Read sequentially to validate the CRC and lengths of the other ZIP entries.
  // XHTML is never inserted into the DOM, even for a modified package.
  await load('META-INF/container.xml', 4096);
  await load('EPUB/package.opf', 16 * 1024 * 1024);
  await load('EPUB/nav.xhtml', 32 * 1024 * 1024);
  const copy: DeviceCopy = {
    id: freshId(),
    title: field(meta.title, 700),
    author: field(meta.author),
    format: 'epub',
    originalName: file.name,
    online: null,
    encoding: 'UTF-8',
    size: 0,
    groupId: null,
    addedAt: Date.now(),
    readAt: null,
    section: 0,
    fraction: 0,
    sections: count,
    currentTitle: null,
    privateCopy: makePrivate || meta.private === true,
    baseReadAt: null,
    dirty: false,
    received: 0,
    version: 0,
    complete: false,
    fileImport: true,
    allowTextExport: meta.txt === true && pages === 0,
    edition: {
      scope: meta.scope,
      total: meta.total,
      source: field(meta.source),
      signature: '',
      sheets: 0,
      originalNumber: meta.records[0].ordinal,
      lastNumber: last,
    },
  };
  async function* chapters() {
    for (let n = 0; n < count; n++) {
      const { title, pages, ordinal } = meta.records[n];
      const html = decoder.decode(await load('EPUB/c' + n + '.xhtml', 6 * 1024 * 1024));
      if (!html.includes('<h1>' + xml(title) + '</h1>')) throw new Error('章名与书目不符');
      let body = '';
      const sheets: PrintSheet[] = [];
      if (pages) {
        let size = 0;
        for (let p = 0; p < pages; p++) {
          const bytes = await load('EPUB/p' + n + '_' + p + '.png', 1350000);
          size += bytes.length;
          if (size > MAX_CHAPTER_BYTES) throw new Error('单章版面过大');
          sheets.push(toSheet(bytes));
        }
      } else {
        body = Array.from(html.matchAll(/<p>([^<]*)<\/p>/gu), (m) => text(m[1])).join('\n') + '\n';
        if (!body.trim() || body.length > 524288) throw new Error('文本章节损坏');
      }
      yield { section: n, title, text: body, sheets, originalNumber: ordinal };
    }
  }
  return { copy, chapters };
}
