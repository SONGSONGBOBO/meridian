import { localInput } from './policy.ts';
import type { Program, Schedule } from './types';

interface ScheduleInput {
  channelId: string;
  lineId?: string;
  title: string;
  immediate: boolean;
  start: string;
  end: string;
}

function localSeconds(value: string, original?: number) {
  if (original && value === localInput(original)) return original;
  const seconds = new Date(value).getTime() / 1000;
  return Number.isFinite(seconds) && localInput(seconds) === value ? seconds : NaN;
}

export function recordingPlan(input: ScheduleInput, now: number, program?: Program): Schedule | string {
  const { channelId, lineId } = input;
  const title = input.title.trim();
  const start = input.immediate ? now : localSeconds(input.start, program?.start);
  const end = localSeconds(input.end, program?.end);
  if (!channelId || !title) return '请选择频道并填写录像名称。';
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '请填写有效的本地日期和时间。';
  if (start < now) return '预约时间已过，请选稍后的时间或改为立即录制。';
  if (start - now > 366 * 86400) return '请在未来一年内安排录制。';
  if (end <= start) return '结束时间应晚于开始时间。';
  if (end - start > 12 * 3600) return '单次录制最多 12 小时，请缩短录制时段。';
  return { channelId, lineId: lineId || undefined, title, start, end };
}
