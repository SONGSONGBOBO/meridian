import type { Channel, Line, Probe } from './types';

export interface Target {
  channel: Channel;
  line: Line;
}

export function targets(channels: Channel[]) {
  return channels.flatMap(channel => channel.lines.filter(line => line.enabled !== false)
    .map(line => ({ channel, line })));
}

// Decode probes use host FFmpeg slots. Issue just one at a time, stopping on
// revocation or workspace change instead of hammering the remaining endpoints.
export async function probeAll(
  list: Target[], signal: AbortSignal, probe: (target: Target, signal: AbortSignal) => Promise<Probe>,
  report: (result: Probe) => void,
) {
  for (const target of list) {
    if (signal.aborted) return;
    let result: Probe;
    try {
      result = await probe(target, signal);
    } catch (error) {
      if (signal.aborted) return;
      const { code, status } = error as { code?: string; status?: number } ?? {};
      if ([401, 403, 409, 429].includes(status ?? 0) || code === 'workspace_changed' || error instanceof TypeError) throw error;
      result = { ok: false, elapsedMs: 0, message: '' };
    }
    if (!signal.aborted) report(result);
  }
}
