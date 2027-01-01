import type { FileEntry } from '../../lib/types';
import { getRuntime, hasMail } from '../../lib/runtime';
import type { Upload } from './model';

let pending: Upload | undefined;

export function pickedFile() { return pending; }
export function forgetFile() { pending = undefined; }

export function encode(file: File) {
  return new Promise<Upload>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] });
    reader.onerror = () => reject('无法读取所选附件');
    reader.readAsDataURL(file);
  });
}

export async function attachFile(entry: FileEntry) {
  const max = 10 * 1024 * 1024;
  if (!hasMail() || entry.isDir || entry.size > max) throw new Error('单次附件上限 10 MiB');
  const { apiBase, token } = getRuntime();
  const res = await fetch(apiBase + '/api/files/raw?' + new URLSearchParams({ path: entry.path }), {
    headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', redirect: 'error',
  });
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > max) {
    await res.body?.cancel();
    throw new Error('无法读取文件，或文件超过 10 MiB');
  }
  const stream = res.body.getReader();
  const parts: ArrayBuffer[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await stream.cancel(); throw new Error('附件超过 10 MiB'); }
    parts.push(value.slice().buffer);
  }
  if (size !== entry.size) throw new Error('文件已变化，请刷新后重试');
  pending = await encode(new File(parts, entry.name));
}
