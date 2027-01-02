import type { FrameSample } from '../videos/frameQuality';

export type Failure = 'source' | 'decode' | 'stall' | 'unsupported' | 'denied' | 'missing' | 'ticket' | 'processor' | 'busy';

export const diagnostics: Record<Failure, string> = {
  source: '没有收到可播放的信号，请检查频道来源或主机网络。',
  decode: '收到媒体数据，但没有正常解码出画面。可尝试硬件转码。',
  stall: '画面长时间没有更新，请尝试其他线路。',
  unsupported: '此浏览器不支持 HLS 播放，请在系统浏览器中打开。',
  denied: '当前设备无法访问此频道，请检查主机共享设置。',
  missing: '频道或录像已更改，请刷新列表。',
  ticket: '主机返回的播放地址无效，请重新连接主机。',
  processor: '主机无法生成可播放的视频，请检查 FFmpeg、编码器或换一条线路。',
  busy: '主机正在处理其他节目，请稍后重试。',
};

export const startupMs = 16_000;
export const stallMs = 10_000;
export const bufferingMs = 2_500;

export function frameProgress(previous: FrameSample | undefined, sample: FrameSample) {
  if (!sample.width || !sample.height || sample.readyState < 2) return false;
  if (sample.presented !== undefined) return sample.presented > (previous?.presented ?? 0);
  // Older WebViews expose no frame counter. Require a real video track,
  // decoded data and forward progress over two observations, never just play().
  return !!previous && sample.mediaTime > previous.mediaTime && previous.width > 0;
}

export function frameHealth(started: number) {
  let latest = started;
  let first: number | undefined;
  let previous: FrameSample | undefined;
  let resuming = false;
  return (sample: FrameSample, now: number, suspended: boolean) => {
    if (suspended) {
      latest = now;
      resuming = true;
      return { first, buffering: false };
    }
    // A hidden tab may have had all its timers frozen by the OS.
    if (resuming) {
      latest = now;
      resuming = false;
    }
    if (frameProgress(previous, sample)) {
      first ??= now;
      latest = now;
    }
    previous = sample;
    const idle = now - latest;
    let failure: Failure | undefined;
    if (first === undefined && idle >= startupMs) {
      failure = sample.mediaTime > 0 || sample.readyState >= 2 ? 'decode' : 'source';
    } else if (first !== undefined && idle >= stallMs) {
      failure = 'stall';
    }
    return { first, buffering: first !== undefined && idle >= bufferingMs, failure };
  };
}

export function apiFailure(error: unknown): Failure {
  const { status, code } = error as { status?: number; code?: string } ?? {};
  if (status === 401 || status === 403 || code === 'workspace_changed') return 'denied';
  if (status === 404) return 'missing';
  if (status === 409 || status === 429) return 'busy';
  if (code === 'tool_unavailable') return 'processor';
  return 'source';
}

export function retryable(failure: Failure) {
  return failure === 'source' || failure === 'decode' || failure === 'stall' || failure === 'processor';
}

export function videoFailure(code?: number): Failure {
  return code === 3 || code === 4 ? 'decode' : 'source';
}
