import type { Channel, Mode, PlayRequest, Program, Ticket } from './types';

export const modes: Record<Mode, string> = {
  auto: '自动', proxy: '原流代理', remux: '重新封装', audio: '转换音频',
  hardware: '硬件转码', software: '软件转码', timeshift: '时移',
};

export function modeName(mode?: string) {
  if (mode === 'recording') return '录像回放';
  return mode && Object.hasOwn(modes, mode) ? modes[mode as Mode] : '主机处理';
}

// Some Chromium runtimes accept HLS but reject a new one-fragment fMP4
// window, or expose no seekable ranges. MSE keeps the system video decoder.
export function preferMediaSource(ticket: Ticket, nativeHls: boolean, mse: boolean, appleMedia: boolean) {
  if (ticket.format !== 'hls') return false;
  return !nativeHls || (mse && !appleMedia && ticket.mode !== 'proxy');
}

// The access token is for the protected logo endpoint only. Media paths are
// opaque, short-lived tickets from the paired server, never playlist URLs.
const identifier = /^[\w-]+$/;
export function logoPath(path?: string) {
  return path && /^\/api\/live\/logo\/[\w-]+$/.test(path) ? path : null;
}

export function ticketPath(ticket: Ticket) {
  if (typeof ticket.sessionId !== 'string' || !identifier.test(ticket.sessionId) || typeof ticket.path !== 'string') return null;
  const prefix = '/api/live/stream/' + ticket.sessionId + '/';
  if (ticket.format === 'hls' && ticket.path === prefix + 'index.m3u8') return ticket.path;
  if (ticket.format === 'mp4' && ticket.path === prefix + 'recording.mp4') return ticket.path;
  return null;
}

export function sameTicketResource(resource: string, manifest: string, origin: string) {
  try {
    const base = new URL(manifest, origin);
    const part = new URL(resource, base);
    const prefix = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
    return part.origin === base.origin && !part.username && !part.password &&
      !part.search && !part.hash && part.pathname.startsWith(prefix) &&
      /^[\w~-]+\.[\w]+$/.test(part.pathname.slice(prefix.length));
  } catch { return false; }
}

export function channelNumber(channel: Channel) {
  return String(channel.number).padStart(2, '0');
}

export interface StationPrefs {
  favorites: string[];
  recent: string[];
}

export function watchable(channels: Channel[]) {
  return channels.flatMap(channel => {
    const lines = channel.lines.filter(line => line.enabled !== false);
    return lines.length ? [{ ...channel, lines }] : [];
  });
}

export function cleanPrefs(data: StationPrefs): StationPrefs {
  const ids = (value: unknown) => Array.isArray(value)
    ? [...new Set(value.filter(id => typeof id === 'string' && identifier.test(id)))] : [];
  return { favorites: ids(data.favorites), recent: ids(data.recent).slice(0, 30) };
}

export function parsePrefs(text: string | null): StationPrefs {
  try {
    return cleanPrefs(JSON.parse(text ?? '{}'));
  } catch {
    return { favorites: [], recent: [] };
  }
}

export type Filter = 'all' | 'favorites' | 'recent';
export function stations(channels: Channel[], prefs: StationPrefs, filter: Filter, group: string, text: string) {
  const query = text.trim().toLocaleLowerCase();
  const membership = filter === 'all' ? null : new Map(prefs[filter].map((id, index) => [id, index]));
  const result = channels.filter(c =>
    (!membership || membership.has(c.id)) &&
    (!group || group === c.group) &&
    (!query || (channelNumber(c) + ' ' + c.name + ' ' + c.group).toLocaleLowerCase().includes(query))
  );
  if (membership && filter === 'recent') result.sort((a, b) => membership.get(a.id)! - membership.get(b.id)!);
  return result;
}

export function stepStation(list: Channel[], current: string | undefined, step: 1 | -1) {
  if (!list.length) return undefined;
  const index = list.findIndex(c => c.id === current);
  const start = index < 0 && step === -1 ? 0 : index;
  return list[(start + step + list.length) % list.length];
}

export function epoch() {
  return Math.floor(Date.now() / 1000);
}

const pad = (n: number) => String(n).padStart(2, '0');
export function time(seconds: number) {
  const date = new Date(seconds * 1000);
  return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export function shortDate(seconds: number) {
  const date = new Date(seconds * 1000);
  return (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

export function localInput(seconds: number) {
  const d = new Date(seconds * 1000);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + time(seconds);
}

export function duration(seconds: number) {
  const n = Math.max(0, Math.floor(seconds));
  return (n >= 3600 ? Math.floor(n / 3600) + ':' : '') + pad(Math.floor(n / 60) % 60) + ':' + pad(n % 60);
}

export function guideAt(programs: Program[], now: number) {
  const current = programs.find(p => p.start <= now && now < p.end);
  const upcoming = programs.find(p => p.start >= (current?.end ?? now + 1));
  const progress = current ? (now - current.start) / (current.end - current.start) : 0;
  return { current, upcoming, progress };
}

export interface Selection {
  channelId: string;
  lineId: string;
  mode: Mode;
  program?: Program;
  recordingId?: string;
}

export function tune(channel: Channel, line?: string, mode: Mode = 'auto', program?: Program): Selection {
  return { channelId: channel.id, lineId: line ?? channel.lines[0]?.id ?? '', mode, program };
}

// Retries are bounded independently of the number of imported lines. Explicit
// playback modes stay explicit. Replays never silently turn into live TV.
export function attempts(
  choice: Selection, channel: Channel | undefined, ffmpeg: boolean, software: boolean,
): PlayRequest[] {
  if (choice.recordingId) return [{ recordingId: choice.recordingId }];
  if (!channel || choice.channelId !== channel.id) return [];
  const { channelId, lineId, mode, program } = choice;
  if (!channel.lines.some(line => line.id === lineId && line.enabled !== false)) return [];
  if (mode === 'software' && (!ffmpeg || !software)) return [];
  const range = program ? { start: program.start, end: program.end } : {};
  const initial = { channelId, lineId, mode, ...range };
  if (mode !== 'auto') return [initial];
  // A viewer knows whether the programme is replayable, but never receives
  // catch-up templates. Keep the original time range for every backup.
  const backup = channel.lines.filter(l =>
    l.enabled !== false && l.id !== lineId && (!program || l.catchup !== '')).slice(0, 3);
  const fallbacks: Mode[] = ffmpeg ? ['remux', 'audio', 'hardware'] : [];
  if (ffmpeg && software) fallbacks.push('software');
  return [
    initial, ...backup.map(l => ({ ...initial, lineId: l.id })),
    ...fallbacks.map(next => ({ ...initial, mode: next })),
  ];
}
