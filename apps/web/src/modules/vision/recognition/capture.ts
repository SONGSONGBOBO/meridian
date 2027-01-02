import {
  MAX_SOURCE_DIMENSION,
  displayCaptureSupport,
  fitFrameSize,
  type CaptureSupport,
} from './logic.ts';

export interface CapturedFrame {
  nativeFrame?: number;
  blob: Blob;
  width: number;
  height: number;
}

export interface AnalyzedFrame extends CapturedFrame {
  frameId: number;
  capturedAt?: number;
}

export function browserDisplayCaptureSupport(): CaptureSupport {
  const hasGetDisplayMedia =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const isSecureContext =
    typeof window !== 'undefined' && typeof window.isSecureContext === 'boolean'
      ? window.isSecureContext
      : undefined;
  return displayCaptureSupport({ hasGetDisplayMedia, isSecureContext });
}

export function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // The browser may already have ended the track.
    }
  }
}

export function resizeCaptureCanvas(
  canvas: Pick<HTMLCanvasElement, 'width' | 'height'>,
  width: number,
  height: number,
): void {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

/** Keep one presentation buffer separate from the canvas reused for capture.
 * Copy the accepted pixels, never a later frame from the playing video. */
export function presentFrame(
  source: HTMLCanvasElement,
  output: HTMLCanvasElement,
  frameId: number,
): void {
  resizeCaptureCanvas(output, source.width, source.height);
  const context = output.getContext('2d', { alpha: false });
  if (!context) throw new Error('无法创建同帧预览画布');
  context.drawImage(source, 0, 0);
  output.dataset.frame = String(frameId);
}

export function canvasToJpegBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('无法编码当前画面帧'));
      },
      'image/jpeg',
      0.85,
    );
  });
}

export async function captureVideoFrame(
  video: HTMLVideoElement,
  reusableCanvas?: HTMLCanvasElement | null,
  maxDimension = MAX_SOURCE_DIMENSION,
): Promise<CapturedFrame> {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    throw new Error('视频画面尚未就绪');
  }
  const size = fitFrameSize(video.videoWidth, video.videoHeight, maxDimension);
  if (size.width <= 0 || size.height <= 0) {
    throw new Error('无法读取视频尺寸');
  }
  const canvas = reusableCanvas ?? document.createElement('canvas');
  resizeCaptureCanvas(canvas, size.width, size.height);
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('浏览器无法创建画面取帧画布');
  context.drawImage(video, 0, 0, size.width, size.height);
  const blob = await canvasToJpegBlob(canvas);
  return { blob, width: size.width, height: size.height };
}

export async function readFrameBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

export function sameFrameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export async function waitForVideoReady(
  video: HTMLVideoElement,
  timeoutMs = 4000,
): Promise<{ width: number; height: number }> {
  if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) {
    return { width: video.videoWidth, height: video.videoHeight };
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', check);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('resize', check);
      video.removeEventListener('error', fail);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        resolve({ width: video.videoWidth, height: video.videoHeight });
      } else {
        reject(new Error('无法读取共享画面尺寸'));
      }
    };
    const check = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) finish();
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('共享画面加载失败'));
    };
    const timer = window.setTimeout(fail, timeoutMs);
    video.addEventListener('loadedmetadata', check);
    video.addEventListener('loadeddata', check);
    video.addEventListener('resize', check);
    video.addEventListener('error', fail);
    check();
  });
}
