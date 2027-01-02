import { fileTrack, type Track, trackKey } from './model.ts';

/** Import only reads bounded tag prefixes. Keep sidecar handles until lyrics are opened. */
const audioPattern = /\.(mp3|flac|ogg|oga|opus|m4a|aac|aif|aiff|wav|wma|webm)$/i;
const basename = (file: File) => (file.webkitRelativePath || file.name).replace(/\.[^.]+$/u, '').toLowerCase();
const syncSize = (v: Uint8Array, n: number) =>
  ((v[n] & 127) << 21) + ((v[n + 1] & 127) << 14) + ((v[n + 2] & 127) << 7) + (v[n + 3] & 127);
function decode(data: Uint8Array, enc: number) {
  return new TextDecoder(['windows-1252', 'utf-16', 'utf-16be', 'utf-8'][enc] || 'utf-8')
    .decode(data)
    .replace(/\0+$/gu, '')
    .replaceAll('\0', ' / ')
    .trim();
}
function endString(data: Uint8Array, offset: number, enc: number) {
  const width = enc === 1 || enc === 2 ? 2 : 1;
  for (let i = offset; i + width <= data.length; i += width)
    if (data[i] === 0 && (width === 1 || data[i + 1] === 0)) return i + width;
  return data.length;
}

export async function localTags(file: File, withArt: boolean): Promise<Partial<Track>> {
  if (!/\.mp3$/i.test(file.name)) return {};
  const header = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (
    header.length < 10 ||
    header[0] !== 73 ||
    header[1] !== 68 ||
    header[2] !== 51 ||
    ![3, 4].includes(header[3])
  )
    return {};
  const end = Math.min(10 + syncSize(header, 6), withArt ? 4 * 1024 ** 2 : 96 * 1024);
  const data = new Uint8Array(await file.slice(0, end).arrayBuffer());
  const result: Partial<Track> = {};
  const fields: Record<string, 'title' | 'album' | 'artist' | 'albumArtist' | 'recording'> = {
    TIT2: 'title',
    TALB: 'album',
    TPE1: 'artist',
    TPE2: 'albumArtist',
    TSRC: 'recording',
  };
  let n = 10;
  if (header[5] & 64 && data.length > 14)
    n += header[3] === 4 ? syncSize(data, n) : new DataView(data.buffer).getUint32(n) + 4;
  while (n + 10 <= data.length) {
    const id = String.fromCharCode(...data.subarray(n, n + 4));
    const size = header[3] === 4 ? syncSize(data, n + 4) : new DataView(data.buffer).getUint32(n + 4);
    n += 10;
    if (!size || n + size > data.length || !/^[A-Z0-9]{4}$/.test(id)) break;
    const body = data.subarray(n, n + size);
    n += size;
    if (Object.hasOwn(fields, id)) result[fields[id]] = decode(body.subarray(1, 1024), body[0]).slice(0, 200);
    else if (id === 'USLT' && withArt)
      result.lyric = decode(body.subarray(endString(body, 4, body[0]), 512 * 1024), body[0]);
    else if (id === 'APIC' && withArt && !result.picture) {
      const mimeEnd = endString(body, 1, 0),
        mime = decode(body.subarray(1, mimeEnd), 0).toLowerCase();
      const start = endString(body, mimeEnd + 1, body[0]);
      if (['image/jpeg', 'image/png', 'image/webp'].includes(mime) && body.length > start)
        result.picture = URL.createObjectURL(new Blob([body.slice(start)], { type: mime }));
    }
  }
  return result;
}
export function selectedFiles(files: File[]) {
  const lyrics = new Map(
    files.filter((f) => /\.lrc$/i.test(f.name) && f.size <= 512 * 1024).map((f) => [basename(f), f]),
  );
  const selected = new Map<string, Track>();
  for (const file of files) {
    if (file.size && audioPattern.test(file.name)) {
      const track = fileTrack(file.webkitRelativePath || file.name, file.size, file.lastModified, file);
      const stem = basename(file);
      track.lyricFile = lyrics.get(stem);
      track.translationFile =
        lyrics.get(stem + '.tr') || lyrics.get(stem + '.zh') || lyrics.get(stem + '.translated');
      selected.set(trackKey(track), track);
    }
    if (selected.size >= 3000) break;
  }
  return [...selected.values()];
}

export async function enrich(tracks: Track[], signal: AbortSignal, update: (tracks: Track[]) => void) {
  const todo = tracks.filter((t) => t.file && /\.mp3$/i.test(t.file.name));
  // Read sequentially in small bursts. Selecting a directory should not create thousands of file reads at once.
  for (let i = 0; i < todo.length && !signal.aborted; i += 12) {
    const changed: Track[] = [];
    for (const t of todo.slice(i, i + 12)) {
      if (signal.aborted || !t.file) break;
      const fields = await localTags(t.file, false).catch(() => ({}));
      if (Object.keys(fields).length) changed.push({ ...t, ...fields });
    }
    if (!signal.aborted && changed.length) update(changed);
    if (i + 12 < todo.length) await new Promise((resolve) => setTimeout(resolve, 24));
  }
}
