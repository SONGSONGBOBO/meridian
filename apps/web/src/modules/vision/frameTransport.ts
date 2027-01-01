import type { InferInput } from './types';

type Options = Omit<InferInput, 'frame' | 'imageId'>;

/** Only the small public settings are permitted in the query string. */
export function frameOptions(settings: Options): Options {
  const options: Options = { ocr: settings.ocr, confidence: settings.confidence };
  if (settings.backend) options.backend = settings.backend;
  const id = settings.modelId?.trim();
  if (id) options.modelId = id;
  if (settings.ocr && settings.roi) {
    const { x, y, w, h } = settings.roi;
    options.roi = { x, y, w, h };
  }
  return options;
}

/** Older servers only accept JPEG base64 inside POST /infer. */
export function legacyFrame(frame: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onloadend = () => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const url = reader.result;
      const prefix = 'data:image/jpeg;base64,';
      if (typeof url !== 'string' || !url.startsWith(prefix) || url.length <= prefix.length) {
        reject(reader.error ?? new Error('无法读取 JPEG 帧'));
        return;
      }
      resolve(url.slice(prefix.length));
    };
    reader.readAsDataURL(frame);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
