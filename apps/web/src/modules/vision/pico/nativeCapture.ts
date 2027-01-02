import { invoke } from '@tauri-apps/api/core';
import type { Target } from '../capture/source';
import { canvasToJpegBlob, resizeCaptureCanvas, type CapturedFrame } from '../recognition/capture';
import { fitFrameSize, frameGateTick, finishFrameGate, nextFrameDelay } from '../recognition/logic';
import type { CaptureTick, VideoScheduler } from '../recognition/videoScheduler';

export function beginCapture(target: Target) {
  return invoke<string>('vision_capture_start', { options: {
    source: { kind: 'window', target }, videoFps: 0, previewHz: 12, localPico: true,
  } });
}

export function closeCapture(id: string | null) {
  if (id) void invoke('vision_capture_stop', { id }).catch(() => undefined);
}

export async function readCapture(id: string, canvas: HTMLCanvasElement, maxDimension: number) {
  const requested = Date.now();
  const packet = await invoke<ArrayBuffer>('vision_pico_frame', { id });
  if (!packet.byteLength) return null;
  if (packet.byteLength <= 12) throw Error('窗口图像数据不完整');
  const view = new DataView(packet);
  const nativeFrame = Number(view.getBigUint64(0, true));
  const age = view.getUint32(8, true);
  if (!Number.isSafeInteger(nativeFrame) || nativeFrame < 1 || age > 1500) throw Error('窗口画面已过期');
  const capturedAt = requested - age;
  const blob = new Blob([new Uint8Array(packet, 12)], { type: 'image/jpeg' });
  const bitmap = await createImageBitmap(blob);
  try {
    const { width, height } = fitFrameSize(bitmap.width, bitmap.height, maxDimension);
    if (width <= 0 || height <= 0) throw Error('目标窗口尺寸无效');
    resizeCaptureCanvas(canvas, width, height);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw Error('无法绘制本机窗口');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const frame: CapturedFrame = { width, height, nativeFrame,
      blob: width === bitmap.width && height === bitmap.height ? blob : await canvasToJpegBlob(canvas) };
    return { frame, capturedAt, dims: { width: bitmap.width, height: bitmap.height } };
  } finally { bitmap.close(); }
}

// Single-flight pull. Only receipt-bearing native JPEGs count as observations.
export function createNativeScheduler(options: {
  video: HTMLVideoElement; gate: CaptureTick['gate']; active: () => boolean; onFrame: (tick: CaptureTick) => Promise<void>;
}): VideoScheduler {
  const { gate, video } = options;
  let disposed = false;
  let timer: number | undefined;
  function schedule() {
    window.clearTimeout(timer);
    if (disposed || !options.active() || gate.inFlight) return;
    const delay = nextFrameDelay(gate, performance.now());
    if (delay === null) return;
    timer = window.setTimeout(() => {
      if (disposed || !options.active()) return;
      const at = performance.now();
      if (frameGateTick(gate, at) !== 'capture') { schedule(); return; }
      void options.onFrame({ gate, video, checkContent: true, captureStartedAt: at, capturedAt: Date.now() })
        .finally(() => { finishFrameGate(gate); schedule(); });
    }, Math.max(1, Math.ceil(delay)));
  }
  schedule();
  return { reschedule: schedule, dispose() { disposed = true; window.clearTimeout(timer); } };
}
