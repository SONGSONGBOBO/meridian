import type { Book } from './api';
import { apiUrl, getPinnedWorkspace, readResponse } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';

export function bookHeaders() {
  const headers = new Headers();
  const token = getRuntime().token;
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const ws = getPinnedWorkspace();
  if (ws) headers.set('X-Meridian-Workspace', ws);
  return headers;
}
export function saveBlob(file: Blob, name: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(file);
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export function safeName(title: string, ext: string) {
  return (
    (title
      .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
      .slice(0, 112)
      .trim() || '小说') +
    '.' +
    ext
  );
}
type Picker = (options: {
  suggestedName: string;
}) => Promise<{ createWritable: () => Promise<WritableStream<Uint8Array>> }>;
export async function saveStream(
  name: string,
  stream: () => Promise<ReadableStream<Uint8Array>>,
  mime: string,
) {
  const picker = (window as unknown as { showSaveFilePicker?: Picker }).showSaveFilePicker;
  try {
    const handle = picker && !getRuntime().desktop ? await picker.call(window, { suggestedName: name }) : null;
    const source = await stream();
    if (handle) {
      let sink: WritableStream<Uint8Array>;
      try {
        sink = await handle.createWritable();
      } catch (e) {
        await source.cancel();
        throw e;
      }
      await source.pipeTo(sink);
    } else {
      // Let the platform spool the byte stream instead of retaining all
      // chapter strings and concatenating them into one giant JS string.
      saveBlob(await new Response(source, { headers: { 'content-type': mime } }).blob(), name);
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return;
    throw e;
  }
}
export function exportBook(book: Book, format: 'txt' | 'epub') {
  return saveStream(
    safeName(book.title, format),
    async () => {
      const res = await fetch(apiUrl('/api/books/' + encodeURIComponent(book.id) + '/export/' + format), {
        headers: bookHeaders(),
        cache: 'no-store',
      });
      if (!res.ok) await readResponse<void>(res);
      if (!res.body) throw new Error('没有可导出的内容');
      return res.body;
    },
    format === 'txt' ? 'text/plain;charset=utf-8' : 'application/epub+zip',
  );
}
export function canExport(book: Book, format: 'txt' | 'epub') {
  const state = book.online;
  if (!state) return book.format !== 'pdf';
  return (
    state.downloadAllowed &&
    !state.locked &&
    state.saved === book.sections &&
    (format === 'txt' ? state.exportTxt : state.exportEpub)
  );
}
