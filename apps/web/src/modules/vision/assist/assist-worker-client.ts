import { matchRgbTemplate } from './assist-pixels.ts';
import { parseYoloLabel } from './assist-yolo.ts';
import type {
  ParsedYoloLabel,
  RgbPatch,
  TemplateMatch,
} from './assist-types.ts';
import { abortError } from './assist-utils.ts';
import type {
  AssistWorkerRequest,
  AssistWorkerResponse,
} from './assist-worker-protocol.ts';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
  kind: 'match' | 'parse';
}

export class AssistWorkerClient {
  private worker: Worker | null = null;
  private nextId = 0;
  private pending = new Map<number, PendingRequest>();

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    try {
      const worker = new Worker(new URL('./assist-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<AssistWorkerResponse>) => {
        const message = event.data;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        pending.cleanup();
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error));
      };
      worker.onerror = () => {
        const pending = [...this.pending.values()];
        this.pending.clear();
        for (const request of pending) {
          request.cleanup();
          request.reject(new Error('本地 Worker 异常，请重试当前操作'));
        }
        worker.terminate();
        if (this.worker === worker) this.worker = null;
      };
      this.worker = worker;
      return worker;
    } catch {
      return null;
    }
  }

  private request<T>(
    kind: 'match' | 'parse',
    signal: AbortSignal,
    buildMessage: (id: number) => AssistWorkerRequest,
    fallback: () => T,
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError());
    const worker = this.ensureWorker();
    if (!worker) {
      return Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        return fallback();
      });
    }
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      const onAbort = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.cleanup();
        reject(abortError());
      };
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      this.pending.set(id, {
        kind,
        resolve: (value) => resolve(value as T),
        reject,
        cleanup,
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        worker.postMessage(buildMessage(id));
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  match(
    template: RgbPatch,
    search: RgbPatch,
    padX: number,
    padY: number,
    threshold: number,
    signal: AbortSignal,
  ): Promise<TemplateMatch> {
    return this.request(
      'match',
      signal,
      (id) => ({
        id,
        kind: 'match',
        template,
        search,
        padX,
        padY,
        threshold,
      }),
      () => matchRgbTemplate(template, search, padX, padY, threshold),
    );
  }

  parseYolo(text: string, classCount: number, signal: AbortSignal): Promise<ParsedYoloLabel> {
    return this.request(
      'parse',
      signal,
      (id) => ({ id, kind: 'parse', text, classCount }),
      () => parseYoloLabel(text, classCount),
    );
  }

  terminate(): void {
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(abortError());
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }
}
