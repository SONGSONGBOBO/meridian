import { invoke } from '@tauri-apps/api/core';

export interface Target { hwnd: string; pid: number; birth: string; title: string; path: string }
export type Source = { kind: 'window'; target: Target } | { kind: 'program'; path: string } | { kind: 'browser' };
export interface Options { source: Source; videoFps: number; previewHz: number }
export interface Output { files: string[]; error?: string; video?: Blob }
export interface Status extends Output {
  phase: 'waiting' | 'recording' | 'ended'; pid?: number; frames: number; previews: number; skipped: number;
}
export interface Feed {
  poll(paused: boolean): Promise<Status>;
  draw(canvas: HTMLCanvasElement): Promise<Blob | boolean>;
  close(): Promise<Output>;
}

export const windowsList = () => invoke<Target[]>('vision_windows');
export const chooseProgram = () => invoke<string | null>('vision_choose_program');

function draw(canvas: HTMLCanvasElement, source: ImageBitmap | HTMLVideoElement, w: number, h: number) {
  if (!w || !h || w * h > 4096 * 2160) throw Error('窗口尺寸无效或过大');
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.getContext('2d')!.drawImage(source, 0, 0);
}

export async function openFeed(options: Options, ended: (message?: string) => void, signal: AbortSignal): Promise<Feed> {
  if (options.source.kind !== 'browser') {
    const id = await invoke<string>('vision_capture_start', { options });
    return {
      poll: (paused) => invoke<Status>('vision_capture_poll', { id, paused }),
      async draw(canvas) {
        const bytes = await invoke<ArrayBuffer>('vision_capture_frame', { id });
        if (!bytes.byteLength) return false;
        const blob = new Blob([bytes], { type: 'image/jpeg' });
        const bitmap = await createImageBitmap(blob);
        try { draw(canvas, bitmap, bitmap.width, bitmap.height); } finally { bitmap.close(); }
        return blob;
      },
      close: () => invoke<Output>('vision_capture_stop', { id }),
    };
  }
  if (!navigator.mediaDevices?.getDisplayMedia) throw Error('当前环境不支持窗口共享，请使用本机桌面版或安全浏览器环境');
  const media = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { max: options.videoFps || options.previewHz }, displaySurface: 'window' }, audio: false,
  });
  const video = document.createElement('video');
  const chunks: Blob[] = [];
  let recorder: MediaRecorder | undefined;
  let stopped: Promise<void> | undefined;
  let bytes = 0;
  function release() {
    for (const track of media.getTracks()) { track.onended = null; track.stop(); }
    video.srcObject = null;
  }
  try {
    signal.throwIfAborted();
    const track = media.getVideoTracks()[0];
    if (track.getSettings().displaySurface === 'monitor') throw Error('请选择单个窗口或应用标签页');
    track.onended = () => ended();
    video.muted = true;
    video.srcObject = media;
    signal.addEventListener('abort', release, { once: true });
    try { await video.play(); } finally { signal.removeEventListener('abort', release); }
    signal.throwIfAborted();
    if (options.videoFps) {
      if (!window.MediaRecorder) throw Error('此浏览器不支持录像');
      recorder = new MediaRecorder(media, { videoBitsPerSecond: 4_000_000 });
      stopped = new Promise<void>((resolve) => { recorder!.onstop = () => resolve(); });
      recorder.onerror = () => ended('浏览器录像失败');
      recorder.ondataavailable = ({ data }) => {
        if (data.size) { bytes += data.size; chunks.push(data); }
        if (bytes >= 256 * 1024 * 1024) ended('已到浏览器录像大小上限');
      };
      recorder.start(1000);
    }
  } catch (e) { release(); throw e; }
  return {
    async poll(paused) {
      if (paused && recorder?.state === 'recording') recorder.pause();
      if (!paused && recorder?.state === 'paused') recorder.resume();
      return { phase: 'recording', frames: 0, previews: 0, skipped: 0, files: [] };
    },
    async draw(canvas) {
      if (video.readyState < 2) return false;
      draw(canvas, video, video.videoWidth, video.videoHeight);
      return true;
    },
    async close() {
      try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } finally { release(); }
      await stopped;
      return { files: [], video: chunks.length ? new Blob(chunks, { type: recorder?.mimeType }) : undefined };
    },
  };
}
