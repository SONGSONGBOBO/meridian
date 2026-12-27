import { ApiError, request } from '../../../lib/api';
import { transfer, type Checkpoint } from './transfer';

export type Phase = '读取校验' | '上传中' | '等待重连' | '正在保存';
const digests = new WeakMap<File, string>();
const base = '/api/files/uploads';

function digestOf(file: File, signal: AbortSignal, progress: (percent: number) => void) {
  const cached = digests.get(file);
  if (cached) return Promise.resolve(cached);
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' });
    const stop = () => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => { stop(); reject(signal.reason); };
    const failed = () => { stop(); reject(new Error('无法读取文件，请重新选择原文件')); };
    worker.onerror = failed;
    worker.onmessage = ({ data }) => {
      if (data.error) return failed();
      if (!data.digest) return progress(data.percent);
      stop();
      digests.set(file, data.digest);
      resolve(data.digest);
    };
    signal.addEventListener('abort', abort, { once: true });
    try { worker.postMessage(file); } catch { failed(); }
  });
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export const discardUpload = (id: string) => request(base + '/' + id, { method: 'DELETE' });

export async function uploadLarge(path: string, file: File, signal: AbortSignal,
  report: (percent: number, phase: Phase, id?: string) => void) {
  report(0, '读取校验');
  const sha256 = await digestOf(file, signal, percent => report(percent, '读取校验'));
  let percent = 0;
  const send = async (url: string, rawBody?: Blob) => {
    const timeout = new AbortController();
    const stop = () => timeout.abort();
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 120_000);
    try {
      return await request<Checkpoint>(url, rawBody
        ? { method: 'PUT', rawBody, signal: timeout.signal }
        : { method: 'POST', body: { path, name: file.name, size: file.size, sha256 }, signal: timeout.signal });
    } catch (e) {
      if (timeout.signal.aborted && !signal.aborted) throw new ApiError('上传超时', 0);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
  await transfer(file, {
    open: () => send(base),
    put: (id, offset, bytes) => send(base + '/' + id + '?offset=' + offset, bytes),
    finish: id => request(base + '/' + id + '/complete', { method: 'POST', signal }),
    progress: session => {
      percent = Math.floor(session.offset * 100 / file.size);
      const phase = session.offset === file.size ? '正在保存' : '上传中';
      report(percent, phase, session.id);
    },
    async reconnect(error, attempt) {
      if (!(error instanceof ApiError) || (error.status !== 0 && error.status !== 408 &&
        error.status !== 429 && error.status < 500)) throw error;
      report(percent, '等待重连');
      await delay(1000 * 2 ** (attempt - 1), signal);
    },
  }, signal);
}
