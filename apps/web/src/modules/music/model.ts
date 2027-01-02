/** Serializable identity is source + provider song ID. Signed stream URLs are never stored. */
export interface Track {
  source: string;
  id: string;
  version: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  quality: string;
  recording: string;
  disc: number;
  number: number;
  duration: number;
  playable: boolean;
  downloadable: boolean;
  cover: boolean;
  website?: string;
  count?: number;
  path?: string;
  // Only ephemeral device files can have these. Never send them to the host.
  file?: File;
  picture?: string;
  lyric?: string;
  lyricFile?: File;
  translationFile?: File;
}
export interface Source {
  id: string;
  name: string;
  kind: 'catalog' | 'subsonic' | 'jamendo';
  endpoint: string;
  enabled: boolean;
  shared: boolean;
  aggregate: boolean;
  downloads: boolean;
  priority: number;
  revision: string;
  needsKey: boolean;
}
export type SourceDraft = Omit<Source, 'revision' | 'needsKey'> & { key?: string };
export interface Folder {
  id: string;
  path: string;
  scanned: number | null;
  count: number;
  available: boolean;
}
export interface Library {
  admin: boolean;
  device: string | null;
  collection: { key: string; count: number; folders: Folder[] };
  sources: Source[];
  watch: { enabled: boolean; watching: number; issue?: string };
  scan: { running: boolean; scanned: number; skipped: number; updated: number; error: string | null };
  downloads: boolean;
}
export interface Page {
  items: Track[];
  more: boolean;
  channels?: string[];
}
export interface Job {
  id: string;
  source: string;
  providerId: string;
  revision: string;
  directory: string;
  title: string;
  artist: string;
  quality: string;
  state: 'queued' | 'running' | 'paused' | 'saving' | 'cancelled' | 'done' | 'error';
  done: number;
  total: number | null;
  path: string | null;
  error: string | null;
  changed: number;
}
export type Browse = {
  q?: string;
  offset?: number;
  limit?: number;
  group?: 'albums' | 'artists';
  artist?: string;
  album?: string;
  albumArtist?: string;
  folder?: string;
};
export const trackKey = (t: Pick<Track, 'source' | 'id'>) => JSON.stringify([t.source, t.id]);
export function normalize(s: string) {
  return s.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}
export function searchable(t: Track, q: string) {
  return !q || normalize([t.title, t.artist, t.album, t.albumArtist].join(' ')).includes(normalize(q));
}
export function sourceName(t: Track, sources: Source[]) {
  if (t.source === 'device') return '此设备';
  if (t.source === 'host') return '主机曲库';
  if (t.source === 'file') return '主机文件';
  return sources.find((s) => s.id === t.source)?.name || '来源不可用';
}
export function validWebsite(url?: string) {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return parsed.href;
  } catch {
    /* no external action */
  }
}
export function formatTime(value: number) {
  const s = Math.floor(Number.isFinite(value) ? Math.max(0, value) : 0);
  const sec = String(s % 60).padStart(2, '0');
  if (s >= 3600) return Math.floor(s / 3600) + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0') + ':' + sec;
  return Math.floor(s / 60) + ':' + sec;
}
export type Matches = { key: string; track: Track; copies: Track[] };
// Do not guess from a same-name song. Stable groups need a recording ID and
// agreement on artist, versioned title and length. Never re-order arriving rows.
export function sameRecording(a: Track, b: Track) {
  if (trackKey(a) === trackKey(b)) return a.version === b.version;
  return (
    !!a.recording.trim() &&
    normalize(a.recording) === normalize(b.recording) &&
    !!a.artist.trim() &&
    normalize(a.artist) === normalize(b.artist) &&
    normalize(a.title) === normalize(b.title) &&
    a.duration > 0 &&
    b.duration > 0 &&
    Math.abs(a.duration - b.duration) <= 2
  );
}
export function combine(rows: Track[]): Matches[] {
  const seen = new Set<string>(),
    groups: Matches[] = [];
  const recordings = new Map<string, Matches[]>();
  for (const t of rows) {
    const key = trackKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    const rec = normalize(t.recording);
    const variants = recordings.get(rec);
    const match = rec && variants?.find((m) => sameRecording(m.track, t));
    if (match) {
      match.copies.push(t);
      continue;
    }
    const group = { key, track: t, copies: [t] };
    if (rec) {
      if (variants) variants.push(group);
      else recordings.set(rec, [group]);
    }
    groups.push(group);
  }
  return groups;
}

export function aggregateSources(sources: Source[]) {
  return sources
    .filter((s) => s.enabled && s.aggregate && !s.needsKey)
    .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
}
export interface Line {
  time: number | null;
  text: string;
  translation?: string;
}

/** Align a user-supplied translation only when timestamps are close. For plain
 * text the two lists must have equal length, otherwise no alignment is inferred. */
export function alignLyrics(lines: Line[], translated: Line[]): Line[] {
  if (!lines.length) return translated;
  if (!translated.length) return lines;
  if (lines[0].time == null || translated[0].time == null) {
    return lines.length === translated.length
      ? lines.map((line, i) => ({ ...line, translation: translated[i].text }))
      : lines;
  }
  let next = 0;
  return lines.map((line, i) => {
    const time = line.time!;
    while (next < translated.length && translated[next].time! < time - 0.35) next++;
    if (next >= translated.length || translated[next].time! > time + 0.35) return line;
    while (
      next + 1 < translated.length &&
      Math.abs(translated[next + 1].time! - time) < Math.abs(translated[next].time! - time)
    )
      next++;
    const cue = translated[next].time!;
    if (i + 1 < lines.length && Math.abs(lines[i + 1].time! - cue) < Math.abs(time - cue)) return line;
    return { ...line, translation: translated[next++].text };
  });
}
export function parseLyrics(input: string): Line[] {
  const lines: Line[] = [],
    plain: Line[] = [];
  let offset = 0;
  for (const raw of input
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/u)
    .slice(0, 10000)) {
    const shift = raw.match(/^\[offset:([+-]?\d+)\]/i);
    if (shift) {
      offset = Number(shift[1]) / 1000;
      continue;
    }
    if (/^\[(ar|ti|al|au|length|by|re|ve):/i.test(raw)) continue;
    const stamp = /\[(\d{1,4}):([0-5]\d)(?:[.:](\d{1,3}))?\]/gu;
    const text = raw.replace(stamp, '').trim();
    if (!text) continue;
    const tags = [...raw.matchAll(stamp)];
    if (!tags.length) plain.push({ time: null, text });
    for (const tag of tags.slice(0, 40)) {
      lines.push({ time: Number(tag[1]) * 60 + Number(tag[2]) + Number('0.' + (tag[3] || 0)), text });
    }
    if (lines.length >= 12000) break;
  }
  if (!lines.length) return plain;
  lines.sort((a, b) => a.time! - b.time!);
  return lines.map((l) => ({ ...l, time: Math.max(0, l.time! + offset) }));
}
export function lyricIndex(lines: Line[], position: number) {
  if (!lines.length || lines[0].time === null) return -1;
  let start = 0,
    end = lines.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (lines[mid].time! <= position) start = mid + 1;
    else end = mid;
  }
  return start - 1;
}

// Shuffle draws without replacement and keeps a separate traversal history.
export function shuffled(count: number, skip: number, random = Math.random) {
  const list = Array.from({ length: count }, (_, i) => i).filter((i) => i !== skip);
  for (let i = list.length - 1; i > 0; i--) {
    const r = Math.floor(random() * (i + 1));
    [list[i], list[r]] = [list[r], list[i]];
  }
  return list;
}
export function moveInQueue<T>(items: readonly T[], index: number, from: number, to: number) {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length) return { items: [...items], index };
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  if (index === from) index = to;
  else if (from < index && to >= index) index--;
  else if (from > index && to <= index) index++;
  return { items: next, index };
}
export function parseName(name: string) {
  const plain = name.replace(/\.[^.]+$/u, '');
  const parts = plain.split(/\s+-\s+/u);
  return parts.length > 1
    ? { artist: parts[0], title: parts.slice(1).join(' - ') }
    : { title: plain || name, artist: '' };
}
export function fileTrack(path: string, size: number, modified: number, file?: File): Track {
  const name = path.replaceAll('\\', '/').split('/').pop() || path;
  const version = modified + '-' + size;
  return {
    source: file ? 'device' : 'file',
    id: file ? JSON.stringify([path, version]) : path,
    version,
    ...parseName(name),
    path,
    file,
    album: file?.webkitRelativePath?.split('/').at(-2) || '',
    albumArtist: '',
    recording: '',
    quality: name.split('.').at(-1)?.toUpperCase() || '音频',
    duration: 0,
    disc: 0,
    number: 0,
    cover: false,
    downloadable: !file,
    playable: true,
  };
}
export function isPersistent(t: Track) {
  return t.source !== 'device' && t.source !== 'file' && !t.file;
}
export function isTrack(v: unknown): v is Track {
  if (!v || typeof v !== 'object') return false;
  const t = v as Track;
  return (
    ['id', 'source', 'version', 'artist', 'title', 'album', 'albumArtist', 'recording', 'quality'].every(
      (k) => typeof (v as Record<string, unknown>)[k] === 'string',
    ) &&
    typeof t.playable === 'boolean' &&
    Number.isFinite(t.duration) &&
    (t.source === 'host' || /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(t.source))
  );
}
