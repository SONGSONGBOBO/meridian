//! Import unencrypted reader-owned text without uploading the file. Only
//! a decoder buffer, one chapter and one batch are live, even for long lines.
import type { Chapter } from './api';
const blockSize = 65536;
const lineLimit = 8192;
const heading =
  /^(?:第\s*[〇零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾\d]+\s*[章回节卷部篇集幕话]|卷[一二三四五六七八九十百\d]+|序章|序言|楔子|前言|后记|尾声|番外|终章|chapter\s+[\divxlcdm]+\b|part\s+[\divxlcdm]+\b|#{1,6}\s+)/iu;
async function* decode(file: Blob, encoding: string, signal: AbortSignal) {
  const decoder = new TextDecoder(encoding, { fatal: true });
  for (let offset = 0; offset < file.size; offset += blockSize) {
    signal.throwIfAborted();
    const buf = await file.slice(offset, offset + blockSize).arrayBuffer();
    signal.throwIfAborted();
    yield decoder.decode(buf, { stream: true });
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}
export async function textEncoding(file: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const [a, b, c] = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  if (a === 0xff && b === 0xfe) return 'utf-16le';
  if (a === 0xfe && b === 0xff) return 'utf-16be';
  if (a === 0xef && b === 0xbb && c === 0xbf) return 'utf-8';
  // An ASCII first page alone cannot distinguish UTF-8 from GBK.
  try {
    for await (const _part of decode(file, 'utf-8', signal)) {
      /* validate without retaining bytes */
    }
    return 'utf-8';
  } catch (e) {
    if (e instanceof TypeError && !signal.aborted) return 'gb18030';
    throw e;
  }
}

export async function* textBatches(file: Blob, encoding: string, signal: AbortSignal) {
  let pending = '',
    title = '',
    part = 1,
    section = 0,
    text = '',
    lines = 0,
    continuation = false;
  let batch: Chapter[] = [];
  function flush() {
    if (!text && (!title || part > 1)) return;
    if (section >= 50000) throw new Error('文件分节过多，请分卷导入');
    const name = (title || '正文') + (part > 1 ? '（续 ' + part + '）' : '');
    batch.push({ section: section++, title: name, text });
    text = '';
    lines = 0;
    part++;
  }
  function add(raw: string, mayHead: boolean) {
    const line = raw.trim();
    if (!line) return;
    if (line.includes('\0')) throw new Error('文件含有二进制数据，请检查格式');
    if (mayHead && line.length <= 120 && heading.test(line)) {
      flush();
      title = line.replace(/^#+/, '').trim();
      part = 1;
    } else {
      if (lines >= 384 || text.length + line.length > lineLimit) flush();
      text += line + '\n';
      lines++;
    }
  }
  for await (const chunk of decode(file, encoding, signal)) {
    pending += chunk;
    let cursor = 0;
    while (cursor < pending.length) {
      const end = pending.indexOf('\n', cursor);
      if (end < 0 && pending.length - cursor <= lineLimit) break;
      const split = end < 0 || end - cursor > lineLimit;
      let to = split ? cursor + lineLimit : end;
      if (split && /[\uD800-\uDBFF]/.test(pending.charAt(to - 1))) to--;
      add(pending.slice(cursor, to), !continuation && !split);
      continuation = split;
      cursor = split ? to : to + 1;
      if (batch.length >= 24) {
        signal.throwIfAborted();
        yield batch;
        batch = [];
      }
    }
    pending = pending.slice(cursor);
  }
  add(pending, !continuation);
  flush();
  if (!section) throw new Error('文件中没有可读文字');
  signal.throwIfAborted();
  if (batch.length) yield batch;
}
