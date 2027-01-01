export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_DIMENSION = 4096;
export const DEFAULT_MAX_PIXELS = 24_000_000;

export interface NormalizedImage {
  blob: Blob;
  name: string;
  width: number;
  height: number;
  extension: 'jpg' | 'png';
}

export interface CapturedVideoFrame {
  blob: Blob;
  width: number;
  height: number;
  signature: Uint8Array;
}

export interface VideoSamplingOptions {
  url: string;
  interval: number;
  maxFrames: number;
  dedupeThreshold: number;
  signal: AbortSignal;
  onFrame: (frame: CapturedVideoFrame & { time: number; index: number }) => Promise<void>;
  onProgress?: (progress: VideoSamplingProgress) => void;
}

export interface VideoSamplingProgress {
  phase: 'seeking' | 'capturing' | 'uploading' | 'skipped';
  time: number;
  duration: number;
  attempted: number;
  accepted: number;
  skipped: number;
  totalPlanned: number;
}

export interface VideoSamplingResult {
  cancelled: boolean;
  duration: number;
  attempted: number;
  accepted: number;
  skipped: number;
}

function abortError(): DOMException {
  return new DOMException('已取消', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

export function frameDifference(current: ArrayLike<number>, previous: ArrayLike<number>): number {
  if (current.length !== previous.length) return 1;
  if (!current.length) return 0;
  let total = 0;
  for (let index = 0; index < current.length; index += 1) {
    total += Math.abs(current[index] - previous[index]);
  }
  return total / (current.length * 255);
}

export function isNearDuplicate(
  current: ArrayLike<number> | null | undefined,
  previous: ArrayLike<number> | null | undefined,
  threshold: number,
): boolean {
  if (!current || !previous || current.length !== previous.length || !current.length) return false;
  return frameDifference(current, previous) <= Math.max(0, Math.min(1, threshold));
}

export function sampleTimes(duration: number, interval: number, maxAttempts: number): number[] {
  if (
    !Number.isFinite(duration) ||
    !Number.isFinite(interval) ||
    duration <= 0 ||
    interval <= 0 ||
    maxAttempts <= 0
  ) {
    return [];
  }
  const usableDuration = Math.max(0, duration - 0.001);
  const count = Math.min(Math.floor(usableDuration / interval) + 1, Math.floor(maxAttempts));
  const times: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const time = index * interval;
    if (time <= usableDuration + 1e-9) times.push(Math.min(time, usableDuration));
  }
  return times;
}

export function downscaleSize(width: number, height: number, maxDimension: number) {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    maxDimension <= 0
  ) {
    return { width: 1, height: 1 };
  }
  const longest = Math.max(width, height);
  if (longest <= maxDimension) return { width: Math.round(width), height: Math.round(height) };
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function signatureFromRgba(data: ArrayLike<number>, width: number, height: number): Uint8Array {
  const signature = new Uint8Array(Math.max(0, width * height));
  for (let index = 0; index < signature.length; index += 1) {
    const offset = index * 4;
    const red = data[offset] ?? 0;
    const green = data[offset + 1] ?? 0;
    const blue = data[offset + 2] ?? 0;
    signature[index] = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
  }
  return signature;
}

export function replaceExtension(name: string, extension: string): string {
  const trimmed = name.trim() || 'image';
  const dot = trimmed.lastIndexOf('.');
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return `${base}.${extension}`;
}

export function videoBaseName(name: string): string {
  const trimmed = name.trim() || 'video';
  const dot = trimmed.lastIndexOf('.');
  return dot > 0 ? trimmed.slice(0, dot) : trimmed;
}

function loadImageElement(blob: Blob, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal?.removeEventListener('abort', onAbort);
      URL.revokeObjectURL(url);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    image.onload = () => {
      cleanup();
      resolve(image);
    };
    image.onerror = () => {
      cleanup();
      reject(new Error('浏览器无法解码这张图片'));
    };
    if (signal?.aborted) {
      cleanup();
      reject(abortError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    image.src = url;
  });
}

async function decodeImage(blob: Blob, signal?: AbortSignal) {
  throwIfAborted(signal);
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      throwIfAborted(signal);
      return {
        source: bitmap as CanvasImageSource,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      try {
        const bitmap = await createImageBitmap(blob);
        throwIfAborted(signal);
        return {
          source: bitmap as CanvasImageSource,
          width: bitmap.width,
          height: bitmap.height,
          close: () => bitmap.close(),
        };
      } catch {
        // Fall through to the HTMLImageElement decoder.
      }
    }
  }
  const image = await loadImageElement(blob, signal);
  return {
    source: image as CanvasImageSource,
    width: image.naturalWidth,
    height: image.naturalHeight,
    close: () => undefined,
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('浏览器无法编码图片'));
      },
      type,
      quality,
    );
  });
}

function drawToCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d', { alpha: true });
  if (!context) throw new Error('无法创建图像画布');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function hasTransparency(source: CanvasImageSource): boolean {
  const canvas = drawToCanvas(source, 64, 64);
  const context = canvas.getContext('2d');
  if (!context) return false;
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] < 250) return true;
  }
  return false;
}

export async function normalizeImage(
  file: Blob,
  options: {
    name?: string;
    maxBytes?: number;
    maxDimension?: number;
    maxPixels?: number;
    signal?: AbortSignal;
  } = {},
): Promise<NormalizedImage> {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
  const decoded = await decodeImage(file, options.signal);
  try {
    throwIfAborted(options.signal);
    let size = downscaleSize(decoded.width, decoded.height, maxDimension);
    const pixelCount = size.width * size.height;
    if (pixelCount > maxPixels) {
      const factor = Math.sqrt(maxPixels / pixelCount);
      size = {
        width: Math.max(1, Math.floor(size.width * factor)),
        height: Math.max(1, Math.floor(size.height * factor)),
      };
    }
    const alpha = hasTransparency(decoded.source);
    const extension = alpha ? 'png' : 'jpg';
    const mime = alpha ? 'image/png' : 'image/jpeg';
    let currentWidth = size.width;
    let currentHeight = size.height;
    let encoded: Blob | null = null;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      throwIfAborted(options.signal);
      const canvas = drawToCanvas(decoded.source, currentWidth, currentHeight);
      if (alpha) {
        encoded = await canvasToBlob(canvas, mime);
      } else {
        const qualities = attempt === 0 ? [0.9, 0.82, 0.74, 0.66] : [0.82, 0.72, 0.62];
        for (const quality of qualities) {
          const candidate = await canvasToBlob(canvas, mime, quality);
          encoded = candidate;
          if (candidate.size <= maxBytes) break;
        }
      }
      if (encoded && encoded.size <= maxBytes) break;
      const factor = 0.8;
      const nextWidth = Math.max(1, Math.floor(currentWidth * factor));
      const nextHeight = Math.max(1, Math.floor(currentHeight * factor));
      if (nextWidth === currentWidth && nextHeight === currentHeight) break;
      currentWidth = nextWidth;
      currentHeight = nextHeight;
    }

    if (!encoded || encoded.size > maxBytes) {
      throw new Error('图片压缩后仍超过 8 MiB，请先裁剪或降低分辨率');
    }
    const originalName = options.name ?? (file instanceof File ? file.name : 'image');
    return {
      blob: encoded,
      name: replaceExtension(originalName, extension),
      width: currentWidth,
      height: currentHeight,
      extension,
    };
  } finally {
    decoded.close();
  }
}

function nextAnimationFrame(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = window.requestAnimationFrame(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    const onAbort = () => {
      window.cancelAnimationFrame(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForMediaEvent(
  target: HTMLVideoElement,
  eventName: 'loadedmetadata' | 'loadeddata' | 'seeked',
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      target.removeEventListener(eventName, onReady);
      target.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onReady = () => finish(resolve);
    const onError = () => finish(() => reject(new Error('无法读取视频画面')));
    const onAbort = () => finish(() => reject(abortError()));
    const timer = window.setTimeout(
      () => finish(() => reject(new Error('读取视频超时，请尝试较短的视频或较小间隔'))),
      timeoutMs,
    );
    target.addEventListener(eventName, onReady, { once: true });
    target.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function loadVideo(url: string, signal: AbortSignal): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('aria-hidden', 'true');
    video.style.position = 'fixed';
    video.style.width = '1px';
    video.style.height = '1px';
    video.style.opacity = '0';
    video.style.pointerEvents = 'none';
    video.style.left = '-9999px';
    let settled = false;
    const cleanup = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
      window.clearTimeout(timer);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      video.remove();
      reject(error);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(video);
    };
    const onError = () => fail(new Error('浏览器无法解码这个视频'));
    const onAbort = () => fail(abortError());
    const timer = window.setTimeout(() => fail(new Error('视频加载超时')), 30_000);
    video.addEventListener('loadeddata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
    document.body.appendChild(video);
    video.src = url;
    video.load();
  });
}

async function seekVideo(video: HTMLVideoElement, time: number, signal: AbortSignal) {
  throwIfAborted(signal);
  if (video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.0005) {
    await nextAnimationFrame(signal);
    return;
  }
  video.currentTime = Math.min(time, Math.max(0, (video.duration || 0) - 0.001));
  await waitForMediaEvent(video, 'seeked', signal, 15_000);
  if (video.readyState < 2) {
    await waitForMediaEvent(video, 'loadeddata', signal, 10_000);
  }
  await nextAnimationFrame(signal);
}

async function encodeJpegWithinLimit(canvas: HTMLCanvasElement): Promise<Blob> {
  for (const quality of [0.88, 0.8, 0.7, 0.6]) {
    const blob = await canvasToBlob(canvas, 'image/jpeg', quality);
    if (blob.size <= MAX_IMAGE_BYTES) return blob;
  }
  const small = drawToCanvas(canvas, canvas.width * 0.8, canvas.height * 0.8);
  for (const quality of [0.8, 0.68]) {
    const blob = await canvasToBlob(small, 'image/jpeg', quality);
    if (blob.size <= MAX_IMAGE_BYTES) return blob;
  }
  throw new Error('视频帧压缩后仍超过 8 MiB');
}

export async function captureVideoFrame(
  video: HTMLVideoElement,
  maxDimension = 1920,
): Promise<CapturedVideoFrame> {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    throw new Error('视频尚未准备好画面');
  }
  const size = downscaleSize(video.videoWidth, video.videoHeight, maxDimension);
  const canvas = drawToCanvas(video, size.width, size.height);
  const signatureCanvas = drawToCanvas(video, 16, 16);
  const context = signatureCanvas.getContext('2d');
  if (!context) throw new Error('无法分析视频帧');
  const pixels = context.getImageData(0, 0, 16, 16).data;
  const signature = signatureFromRgba(pixels, 16, 16);
  const blob = await encodeJpegWithinLimit(canvas);
  return { blob, width: size.width, height: size.height, signature };
}

export async function sampleVideoToJpeg(
  options: VideoSamplingOptions,
): Promise<VideoSamplingResult> {
  const interval = Math.max(0.05, options.interval);
  const maxFrames = Math.max(0, Math.floor(options.maxFrames));
  if (options.signal.aborted || maxFrames === 0) {
    return { cancelled: options.signal.aborted, duration: 0, attempted: 0, accepted: 0, skipped: 0 };
  }
  let video: HTMLVideoElement | null = null;
  let attempted = 0;
  let accepted = 0;
  let skipped = 0;
  let duration = 0;
  try {
    video = await loadVideo(options.url, options.signal);
    duration = Number.isFinite(video.duration) ? video.duration : 0;
    if (duration <= 0) throw new Error('视频时长无效');
    const totalPossible = Math.max(1, Math.ceil(duration / interval));
    const attemptLimit = Math.min(
      totalPossible,
      Math.max(maxFrames * 30, 120),
      3000,
    );
    const times = sampleTimes(duration, interval, attemptLimit);
    let previousSignature: Uint8Array | null = null;

    for (const time of times) {
      throwIfAborted(options.signal);
      if (accepted >= maxFrames) break;
      options.onProgress?.({
        phase: 'seeking',
        time,
        duration,
        attempted,
        accepted,
        skipped,
        totalPlanned: times.length,
      });
      await seekVideo(video, time, options.signal);
      throwIfAborted(options.signal);
      options.onProgress?.({
        phase: 'capturing',
        time,
        duration,
        attempted,
        accepted,
        skipped,
        totalPlanned: times.length,
      });
      const frame = await captureVideoFrame(video);
      attempted += 1;
      if (
        previousSignature &&
        isNearDuplicate(frame.signature, previousSignature, options.dedupeThreshold)
      ) {
        skipped += 1;
        options.onProgress?.({
          phase: 'skipped',
          time,
          duration,
          attempted,
          accepted,
          skipped,
          totalPlanned: times.length,
        });
        continue;
      }
      accepted += 1;
      options.onProgress?.({
        phase: 'uploading',
        time,
        duration,
        attempted,
        accepted,
        skipped,
        totalPlanned: times.length,
      });
      await options.onFrame({ ...frame, time, index: accepted });
      previousSignature = frame.signature;
    }
    return {
      cancelled: options.signal.aborted,
      duration,
      attempted,
      accepted,
      skipped,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return { cancelled: true, duration, attempted, accepted, skipped };
    }
    throw error;
  } finally {
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
    }
  }
}
