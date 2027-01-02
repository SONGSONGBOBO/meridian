// A small, streaming STORE-only ZIP32 subset for the offline EPUB. Images
// are already compressed. The reader accepts only our fixed entry names,
// never unpacks paths or inflates data supplied by a third party.
import { crcBytes } from './siteEdition.ts';
const marker = 'Meridian-Edition-1';
const encoder = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });
export const utf8 = (s: string) => encoder.encode(s);
export interface Entry {
  name: string;
  body: Uint8Array<ArrayBuffer>;
}
type Item = { pos: number; length: number; crc: number; nameLength: number };
function safeName(name: string) {
  return /^(?:mimetype|META-INF\/(?:container\.xml|meridian\.json)|EPUB\/(?:package\.opf|nav\.xhtml|c\d{1,5}\.xhtml|p\d{1,5}_\d{1,3}\.png))$/.test(
    name,
  );
}
function header(size: number, magic: number) {
  const h = new DataView(new ArrayBuffer(size));
  h.setUint32(0, magic, true);
  return h;
}
function validate(ok: unknown): asserts ok {
  if (!ok) throw new Error('EPUB 结构不完整或文件校验失败');
}

export async function* zip(entries: AsyncIterable<Entry>) {
  const directory: Uint8Array<ArrayBuffer>[] = [];
  const names = new Set<string>();
  let position = 0;
  let tableSize = 0;
  for await (const { name, body } of entries) {
    const label = utf8(name),
      crc = crcBytes(body);
    validate(
      safeName(name) && !names.has(name) && names.size < 65534 && position + body.length + 128 < 0xffffffff,
    );
    names.add(name);
    const local = header(30 + label.length, 0x04034b50);
    local.setUint16(4, 20, true);
    local.setUint16(12, 33, true); // 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, body.length, true);
    local.setUint16(26, label.length, true);
    const bytes = new Uint8Array(local.buffer);
    bytes.set(label, 30);
    const central = header(46 + label.length, 0x02014b50);
    central.setUint16(4, 20, true);
    central.setUint32(42, position, true);
    const record = new Uint8Array(central.buffer);
    record.set(bytes.subarray(4, 30), 6);
    record.set(label, 46);
    tableSize += record.length;
    directory.push(record);
    position += bytes.length + body.length;
    yield bytes;
    yield body;
  }
  validate(position + tableSize + 64 < 0xffffffff);
  const footer = header(22 + marker.length, 0x06054b50);
  footer.setUint16(8, names.size, true);
  footer.setUint16(10, names.size, true);
  footer.setUint32(12, tableSize, true);
  footer.setUint32(16, position, true);
  footer.setUint16(20, marker.length, true);
  const end = new Uint8Array(footer.buffer);
  end.set(utf8(marker), 22);
  // Coalesce the directory to avoid tens of thousands of tiny sink writes.
  let at = 0;
  const tail = new Uint8Array(tableSize + end.length);
  for (const record of directory) {
    tail.set(record, at);
    at += record.length;
  }
  tail.set(end, at);
  yield tail;
}

export async function openZip(file: Blob, signal: AbortSignal) {
  if (file.size < 22 + marker.length) return null;
  const footer = await file.slice(-22 - marker.length).arrayBuffer();
  const end = new DataView(footer);
  if (
    end.getUint32(0, true) !== 0x06054b50 ||
    end.getUint16(20, true) !== marker.length ||
    !new Uint8Array(footer, 22).every((val, i) => val === marker.charCodeAt(i))
  )
    return null;
  const start = end.getUint32(16, true),
    size = end.getUint32(12, true),
    count = end.getUint16(10, true);
  validate(
    end.getUint32(4, true) === 0 &&
      count > 0 &&
      count < 65535 &&
      end.getUint16(8, true) === count &&
      size < 8 * 1024 * 1024 &&
      start + size + footer.byteLength === file.size,
  );
  const data = await file.slice(start, start + size).arrayBuffer(),
    table = new DataView(data);
  const index = new Map<string, Item>();
  let cursor = 0,
    offset = 0;
  for (let i = 0; i < count; i++) {
    if (i > 0 && i % 2048 === 0) await new Promise((r) => setTimeout(r, 0));
    signal.throwIfAborted();
    validate(
      cursor + 46 <= size &&
        table.getUint32(cursor, true) === 0x02014b50 &&
        table.getUint16(cursor + 8, true) === 0 &&
        table.getUint16(cursor + 10, true) === 0,
    );
    const length = table.getUint32(cursor + 20, true),
      n = table.getUint16(cursor + 28, true),
      pos = table.getUint32(cursor + 42, true);
    validate(
      n < 100 &&
        cursor + 46 + n <= size &&
        table.getUint32(cursor + 24, true) === length &&
        pos === offset &&
        length <= 32 * 1024 * 1024,
    );
    const name = decode.decode(new Uint8Array(data, cursor + 46, n));
    validate((i > 0 || name === 'mimetype') && safeName(name) && !index.has(name));
    index.set(name, { pos, length, crc: table.getUint32(cursor + 16, true), nameLength: n });
    offset += 30 + n + length;
    cursor += 46 + n;
  }
  validate(
    offset === start &&
      cursor === size &&
      [
        'mimetype',
        'META-INF/meridian.json',
        'META-INF/container.xml',
        'EPUB/nav.xhtml',
        'EPUB/package.opf',
      ].every((f) => index.has(f)),
  );
  const read = async (name: string, max: number) => {
    signal.throwIfAborted();
    const entry = index.get(name);
    validate(entry && entry.length <= max);
    const { pos, length, crc, nameLength } = entry;
    const b = await file.slice(pos, pos + 30 + nameLength + length).arrayBuffer();
    const h = new DataView(b),
      body = new Uint8Array(b, 30 + nameLength);
    validate(
      h.getUint32(0, true) === 0x04034b50 &&
        h.getUint16(6, true) === 0 &&
        h.getUint16(8, true) === 0 &&
        h.getUint32(14, true) === crc &&
        h.getUint32(18, true) === length &&
        h.getUint32(22, true) === length &&
        h.getUint16(26, true) === nameLength &&
        h.getUint16(28, true) === 0 &&
        decode.decode(new Uint8Array(b, 30, nameLength)) === name &&
        crcBytes(body) === crc,
    );
    return body;
  };
  return Object.assign(read, { count });
}
