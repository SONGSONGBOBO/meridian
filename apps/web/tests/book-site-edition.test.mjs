import test from 'node:test';
import { writeLocalEpub } from '../src/modules/books/editionSink.ts';
import assert from 'node:assert/strict';
import { packGrayscale } from '../src/modules/books/editionRaster.ts';
import { deflateSync, inflateSync } from 'node:zlib';
import { OriginDirectory } from '../src/modules/books/originDirectory.ts';
import { freshId } from '../src/modules/books/deviceStore.ts';
import {
  articleText,
  chooseChapters,
  copyLabel,
  crcBytes,
  createEdition,
  decodeSheet,
  pngInfo,
  renewedTicket,
  savedSelection,
  toSheet,
  verifiedComplete,
} from '../src/modules/books/siteEdition.ts';
import { editionStream, readEdition } from '../src/modules/books/editionEpub.ts';
import { openZip, zip, utf8 } from '../src/modules/books/editionZip.ts';

const signal = new AbortController().signal;
const fan = {
  name: '番茄小说',
  id: 'test-source-id',
  revision: 3,
  capabilities: { home: 'https://fanqienovel.com/', publicArticle: true, articleTxt: true, private: false },
};
const red = {
  name: '红袖招',
  id: 'test-private-id',
  revision: 7,
  capabilities: { home: 'https://chun18.com/', publicArticle: true, articleTxt: false, private: true },
};
const work = { title: '纸上 <山川> & 一封信', author: '李 & 王', url: 'https://fanqienovel.com/page/23233' };
const privateBook = { ...work, url: 'https://chun18.com/book/abc/cloud' };
function directory(total, closed = [], pageSize = 500, site = fan) {
  const book = site === fan ? work : privateBook;
  const catalog = {
    total,
    pageSize,
    pages: Math.ceil(total / pageSize),
    ticket: 'private-ticket',
    startPage: 1,
  };
  const links = Array.from({ length: total }, (_, i) => ({
    url: site === fan ? 'https://fanqienovel.com/reader/' + (i + 1) : book.url + '/c' + (i + 1),
    title: '第 ' + (i + 1) + ' 章 <甲 & 乙>',
    locked: closed.includes(i + 1),
  }));
  const dir = new OriginDirectory(site, book.url, catalog, links.slice(0, pageSize));
  for (let i = 2; i <= catalog.pages; i++) dir.add(i, links.slice((i - 1) * pageSize, i * pageSize));
  assert.equal(dir.complete, true);
  return { catalog, chapters: dir.all(), book };
}
async function saved(total, site = fan, locked = []) {
  const { catalog, chapters, book } = directory(total, locked, 2, site);
  const plan = await chooseChapters(chapters, catalog, locked.length ? 'public' : 'whole', signal);
  const d = createEdition(freshId(), site, book, plan);
  return { ...d, complete: true, received: d.sections };
}
function rawText(i) {
  return {
    section: i,
    originalNumber: i + 1,
    title: '第 ' + (i + 1) + ' 章 <甲 & 乙>',
    text: '山间小雨 & 〈一〉\n<script>不会执行</script> ' + i + '\n',
  };
}
async function output(copy, get = rawText) {
  const data = await new Response(editionStream(copy, async (i) => get(i))).arrayBuffer();
  return new File([data], 'book.epub');
}
async function unpack(file, makePrivate = false) {
  const parsed = await readEdition(file, signal, makePrivate);
  const chapters = [];
  for await (const c of parsed.chapters()) chapters.push(c);
  return { copy: parsed.copy, chapters };
}

test('original-site selections certify the complete ordered catalogue, with explicit locked and range modes', async () => {
  const { catalog, chapters } = directory(11, [3, 7], 3, red);
  await assert.rejects(chooseChapters(chapters, catalog, 'whole', signal), /受限/);
  const choice = await chooseChapters(chapters, catalog, 'public', signal);
  assert.deepEqual(
    choice.chapters.map((x) => x.number),
    [1, 2, 4, 5, 6, 8, 9, 10, 11],
  );
  assert.equal(choice.total, 11);
  assert.equal(choice.mode, 'public');
  const partial = createEdition(freshId(), red, privateBook, choice);
  assert.ok(partial.privateCopy && !partial.allowTextExport && !partial.originKey);
  assert.match(copyLabel(partial), /公开部分/);
  assert.equal(copyLabel(partial), '公开部分 · 0 / 9 章');
  assert.equal(partial.sections, 9);
  const section = await chooseChapters(chapters.slice(3, 6), catalog, 'range', signal);
  assert.equal(section.mode, 'range');
  assert.equal(section.chapters[0].number, 4);
  assert.match(copyLabel(createEdition(freshId(), red, privateBook, section)), /第 4 至 6 章/);
  const current = await chooseChapters(chapters.slice(5, 6), catalog, 'single', signal);
  assert.equal(current.chapters.length, 1);
  await assert.rejects(chooseChapters(chapters.slice(2, 3), catalog, 'single', signal), /受限/);
  await assert.rejects(chooseChapters(chapters.slice(2), catalog, 'public', signal), /完整/);
  for (const change of [
    { url: chapters[0].url },
    { title: '' },
    { number: 9 },
    { page: 1 },
    { locked: undefined },
  ]) {
    const a = chapters.slice();
    a[7] = { ...a[7], ...change };
    await assert.rejects(chooseChapters(a, catalog, 'public', signal), /目录/);
  }
  await assert.rejects(chooseChapters(chapters, { ...catalog, pages: 1 }, 'public', signal), /目录/);
  await assert.rejects(chooseChapters(chapters, catalog, 'other', signal), /目录/);
});

test('resuming is scoped to the same ordered links, locks, source revision, work and visibility', async () => {
  const { catalog, chapters } = directory(30, [2, 4, 21]);
  const initial = await chooseChapters(chapters, catalog, 'public', signal);
  const copy = createEdition(freshId(), fan, work, initial);
  copy.received = 2;
  assert.ok(savedSelection(copy, fan, work, initial));
  assert.ok(!savedSelection(copy, { ...fan, revision: fan.revision + 1 }, work, initial));
  assert.ok(!savedSelection(copy, { ...fan, id: 'other' }, work, initial));
  assert.ok(!savedSelection(copy, fan, { ...work, url: work.url + '1' }, initial));
  assert.ok(!savedSelection({ ...copy, privateCopy: true }, fan, work, initial));
  for (const patch of [{ locked: true }, { title: '更正' }, { url: 'https://fanqienovel.com/reader/984' }]) {
    const next = chapters.slice();
    next[11] = { ...next[11], ...patch };
    const newer = await chooseChapters(next, catalog, 'public', signal);
    assert.ok(!savedSelection(copy, fan, work, newer));
  }
});

test('completed whole copies only match the current catalogue, revision and permissions', async () => {
  const initial = directory(30);
  const plan = await chooseChapters(initial.chapters, initial.catalog, 'whole', signal);
  const copy = {
    ...createEdition(freshId(), fan, initial.book, plan),
    complete: true,
    received: plan.chapters.length,
  };
  assert.equal(verifiedComplete([copy], fan, initial.book, plan), copy);
  const grown = directory(31);
  const grownPlan = await chooseChapters(grown.chapters, grown.catalog, 'whole', signal);
  assert.equal(verifiedComplete([copy], fan, initial.book, grownPlan), undefined);
  const replaced = initial.chapters.slice();
  replaced[8] = { ...replaced[8], title: '同长度目录已替换' };
  const replacedPlan = await chooseChapters(replaced, initial.catalog, 'whole', signal);
  assert.equal(verifiedComplete([copy], fan, initial.book, replacedPlan), undefined);
  const revised = { ...fan, revision: fan.revision + 1 };
  assert.equal(verifiedComplete([copy], revised, initial.book, plan), undefined);
  assert.equal(verifiedComplete([{ ...copy, privateCopy: true }], fan, initial.book, plan), undefined);
  assert.equal(verifiedComplete([{ ...copy, complete: false }], fan, initial.book, plan), undefined);
  assert.equal(verifiedComplete([{ ...copy, received: 29 }], fan, initial.book, plan), undefined);
});

test('30,000 chapter plan yields for cancellation and hashes only directory fields', async () => {
  const { catalog, chapters } = directory(30000);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 0);
  await assert.rejects(chooseChapters(chapters, catalog, 'whole', cancel.signal), { name: 'AbortError' });
  const output = await chooseChapters(chapters, catalog, 'whole', signal);
  assert.equal(output.chapters.length, 30000);
  assert.equal(output.chapters[29999].number, 30000);
  assert.equal(output.chapters[29876], chapters[29876]);
  assert.equal(output.signature.length, 64);
  assert.ok(!JSON.stringify(output).includes(catalog.ticket));
});

test('text reading rejects wrong identity, unexpected private characters and partial responses', () => {
  const link = { title: '甲', locked: false };
  const response = { title: '甲', paragraphs: 2, characters: 4, requiresLayout: false, text: '清 风\n明月\n' };
  assert.equal(articleText(response, link), response.text);
  assert.equal(articleText({ ...response, requiresLayout: true, text: undefined }, link), null);
  for (const patch of [
    { title: '乙' },
    { characters: 5 },
    { paragraphs: 0 },
    { text: '   ' },
    { text: '\uE000风明月' },
    { text: '\u{F0100}风明月' },
    { requiresLayout: 'false' },
  ]) {
    assert.throws(() => articleText({ ...response, ...patch }, link));
  }
  assert.throws(() => articleText(response, { ...link, locked: true }));
});

// Minimal valid 960 × 108 grayscale PNG, synthetic pixels only.
function picture(width = 960, height = 108) {
  const n32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const chunk = (tag, bytes) => {
    const stream = Buffer.concat([Buffer.from(tag), bytes]);
    return Buffer.concat([n32(bytes.length), stream, n32(crcBytes(stream))]);
  };
  const raw = Buffer.alloc((width + 1) * height, 242);
  for (let row = 0; row < height; row++) {
    raw[row * (width + 1)] = 0;
    raw[row * (width + 1) + 1] = 13;
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([n32(width), n32(height), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('raster pages require matching title, counters, order, geometry, complete PNG and checksum', () => {
  const png = picture();
  const ref = { title: '第三章', paragraphs: 12, characters: 85, requiresLayout: true };
  const page = {
    ...ref,
    state: 'page',
    pages: 3,
    index: 0,
    width: 960,
    height: 108,
    image: 'data:image/png;base64,' + png.toString('base64'),
  };
  const decoded = decodeSheet(JSON.stringify(page), 0, ref);
  assert.equal(decoded.sheet.crc, crcBytes(png));
  assert.equal(decoded.sheet.data.size, png.length);
  for (const patch of [
    { title: '第四章' },
    { pages: 0 },
    { index: 1 },
    { pages: 161 },
    { state: 'blocked' },
    { characters: 89 },
    { paragraphs: 10 },
    { image: 'blob:1234' },
    { height: 168 },
  ]) {
    assert.throws(() => decodeSheet(JSON.stringify({ ...page, ...patch }), 0, ref));
  }
  const damaged = Buffer.from(png);
  damaged[damaged.length - 25] ^= 3;
  for (const b of [
    png.subarray(0, png.length - 4),
    damaged,
    picture(961),
    picture(960, 500),
    Buffer.concat([png, png]),
  ])
    assert.throws(() => pngInfo(b));
  assert.equal(crcBytes(utf8('123456789')), 0xcbf43926);
});

test('mixed EPUB round-trips text and page numbers, no account state, tickets, source identity or host references', async () => {
  const original = await saved(3, red, [2]);
  const sheet = toSheet(picture());
  const file = await output({ ...original, allowTextExport: true }, (i) =>
    i === 0
      ? rawText(i)
      : { section: 1, title: '终 · 章', text: '', sheets: [sheet, sheet], originalNumber: 3 },
  );
  const reader = await openZip(file, signal);
  const decode = async (part) => new TextDecoder().decode(await reader(part, 16384));
  assert.equal(await decode('mimetype'), 'application/epub+zip');
  const metadata = await decode('META-INF/meridian.json');
  assert.doesNotMatch(metadata, /chun18|sourceId|siteId|ticket|workUrl|private-id|cookie|hostId/i);
  assert.equal(JSON.parse(metadata).txt, false);
  assert.match(await decode('EPUB/c0.xhtml'), /&lt;script&gt;/);
  assert.doesNotMatch(await decode('EPUB/c0.xhtml'), /<script>/);
  assert.match(await decode('EPUB/c1.xhtml'), /src="p1_1.png"/);
  assert.match(await decode('EPUB/package.opf'), /image\/png/);
  const { copy, chapters } = await unpack(file);
  assert.equal(copy.privateCopy, true);
  assert.equal(copy.edition.scope, 'public');
  assert.equal(copy.title, original.title);
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.received, 0);
  assert.equal(copy.originKey, undefined);
  assert.equal(copy.allowTextExport, false);
  assert.equal(chapters[0].text, rawText(0).text);
  assert.equal(chapters[1].originalNumber, 3);
  assert.equal(chapters[1].sheets.length, 2);
  assert.equal(chapters[1].sheets[0].crc, sheet.crc);
  await assert.rejects(
    output(original, (i) =>
      i === 0 ? { ...rawText(i), sheets: [sheet], text: '残留文字' } : rawText(i),
    ),
    /同时包含/,
  );
});

test('incomplete, corrupt, unsafe or out of order packages never become full copies', async () => {
  const copy = await saved(4);
  const file = await output(copy);
  assert.equal((await unpack(file, true)).copy.privateCopy, true);
  await assert.rejects(output({ ...copy, complete: false }));
  await assert.rejects(output({ ...copy, received: 1 }));
  await assert.rejects(output(copy, (i) => rawText(i + 1)));
  await assert.rejects(output(copy, (i) => ({ ...rawText(i), text: ' ' })));
  const bytes = Buffer.from(await file.arrayBuffer());
  const idx = bytes.indexOf(Buffer.from('山间小雨'));
  assert.ok(idx > 0);
  bytes[idx] ^= 1;
  await assert.rejects(unpack(new File([bytes], 'bad.epub')), /校验/);
  assert.equal(await readEdition(new File(['not our edition'], 'other.epub'), signal, false), null);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(readEdition(file, ctrl.signal, false), { name: 'AbortError' });
  for (const names of [['mimetype', 'mimetype'], ['../mimetype'], ['EPUB/c0.xhtml/../x'], ['file:///x']]) {
    async function* records() {
      for (const name of names) yield { name, body: utf8('bad') };
    }
    await assert.rejects(async () => {
      for await (const _ of zip(records())) {
        /* drain */
      }
    }, /结构/);
  }
});

test('streaming an edition can stop before fetching the rest of a novel', async () => {
  const copy = await saved(800);
  const seen = [];
  const reader = editionStream(copy, async (i) => {
    seen.push(i);
    return rawText(i);
  }).getReader();
  const first = await reader.read();
  assert.equal(first.value[0], 0x50);
  for (let i = 0; i < 6; i++) await reader.read();
  await reader.cancel();
  assert.ok(seen.length > 0 && seen.length < 4);
});

test('desktop spool writes bounded blocks in order, acknowledges every offset and cancels incomplete work', async () => {
  const payload = new Uint8Array(2 * 1024 * 1024 + 21);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  let opens = 0;
  const open = () => {
    opens++;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(payload.subarray(0, 19));
        controller.enqueue(payload.subarray(19));
        controller.close();
      },
    });
  };
  await writeLocalEpub('取消', open, async () => null);
  assert.equal(opens, 0);
  let offset = 0,
    complete = false;
  await writeLocalEpub('导出', open, async (cmd, args, options) => {
    if (cmd === 'begin_book_epub') return 'id';
    if (cmd === 'finish_book_epub') {
      assert.equal(args.length, payload.length);
      complete = true;
      return;
    }
    assert.equal(cmd, 'write_book_epub');
    assert.ok(args.length <= 512 * 1024);
    assert.equal(+options.headers['x-meridian-offset'], offset);
    assert.equal(options.headers['x-meridian-export'], 'id');
    assert.deepEqual(args, payload.subarray(offset, offset + args.length));
    return (offset += args.length);
  });
  assert.ok(complete);
  for (const fail of ['wrong offset', 'disk full']) {
    let aborted = false;
    await assert.rejects(
      writeLocalEpub('中断', open, async (cmd, args) => {
        if (cmd === 'begin_book_epub') return 'id';
        if (cmd === 'finish_book_epub') {
          aborted = !args.length;
          return;
        }
        if (fail === 'disk full') throw '磁盘已满';
        return 2;
      }),
      /磁盘已满|不一致/,
    );
    assert.ok(aborted);
  }
});

test('4-bit sheet compression preserves every grayscale sample and refuses unexpected colours', async () => {
  const w = 960,
    h = 108;
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const gray = ((i / 4) % 16) * 17;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = gray;
    pixels[i + 3] = 255;
  }
  const bytes = await packGrayscale(w, h, pixels);
  assert.deepEqual(pngInfo(bytes), { width: w, height: h });
  assert.equal(bytes[24], 4);
  assert.equal(bytes[25], 0);
  const raw = inflateSync(bytes.subarray(41, bytes.length - 16));
  for (let row = 0; row < h; row++) {
    const start = (w / 2 + 1) * row;
    assert.equal(raw[start], 0);
    for (let x = 0; x < w; x++) {
      const pair = raw[start + 1 + (x >> 1)];
      assert.equal((x % 2 === 0 ? pair >> 4 : pair & 15) * 17, pixels[(row * w + x) * 4]);
    }
  }
  pixels[1] = 55;
  assert.equal(await packGrayscale(w, h, pixels), null);
});

test('partial directory fetch and long-download renewal verify exactly the selected pages', async () => {
  const { catalog, chapters, book } = directory(1675, [], 200, red);
  const preview = { book, siteCatalog: { ...catalog, ticket: 'renewed' }, siteLinks: chapters.slice(0, 200) };
  const dir = new OriginDirectory(red, book.url, catalog, preview.siteLinks);
  assert.equal(dir.range(1601, 1675), undefined);
  dir.add(9, chapters.slice(1600));
  assert.equal(dir.size, 275);
  assert.equal(dir.range(1601, 1675).length, 75);
  assert.equal(dir.range(1599, 1601), undefined);
  assert.equal(dir.range(0, 2), undefined);
  assert.equal(dir.range(1676, 1676), undefined);
  assert.equal(dir.range(9, 8), undefined);
  const range = await chooseChapters(dir.range(1603, 1611), catalog, 'range', signal);
  let pages = [];
  const more = async (ticket, n) => {
    assert.equal(ticket, 'renewed');
    pages.push(n);
    return { page: n, chapters: chapters.slice((n - 1) * 200, n * 200) };
  };
  assert.equal(await renewedTicket(red, book, catalog, range, preview, signal, more), 'renewed');
  assert.deepEqual(pages, [9]);
  const whole = await chooseChapters(chapters, catalog, 'whole', signal);
  pages = [];
  await renewedTicket(red, book, catalog, whole, preview, signal, more);
  assert.deepEqual(pages, [2, 3, 4, 5, 6, 7, 8, 9]);
  const replacement = structuredClone(preview);
  replacement.siteLinks[0].title = '首章已替换';
  await assert.rejects(renewedTicket(red, book, catalog, whole, replacement, signal, more), /目录/);
  await assert.rejects(
    renewedTicket(red, book, catalog, range, preview, signal, async (t, n) => {
      const data = await more(t, n);
      data.chapters[3] = { ...data.chapters[3], locked: true };
      return data;
    }),
    /受限/,
  );
  const abort = new AbortController();
  await assert.rejects(
    renewedTicket(red, book, catalog, whole, preview, abort.signal, async (t, n) => {
      abort.abort();
      return more(t, n);
    }),
    { name: 'AbortError' },
  );
});
