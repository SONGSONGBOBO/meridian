export type Kind = 'demo' | 'hongguo' | 'bili' | 'standard';
export interface Entry {
  preferred?: number;
  number: number;
  title: string;
  state: 'missing' | 'listed' | 'candidate';
  lines: number;
  labels: string[];
}
export interface Catalog {
  id: string;
  provider: Kind;
  title: string;
  total: number | null;
  episodes: Entry[];
}
export interface Media {
  format: 'hls' | 'mp4' | 'webm';
  engine: string;
  title?: string;
  line: number;
  attempts: number;
  height?: number;
  heights?: number[];
  audioSegments?: number;
  videoSegments?: number;
  duration?: number;
  declaredDuration?: number;
  preview?: boolean;
  audio?: boolean;
  bytes?: number;
  range?: boolean;
}
export interface Ticket extends Media {
  ticket: string;
  url: string;
}
export interface Observation {
  width: number;
  height: number;
  duration: number;
  firstFrameMs: number;
  decodedAudio: boolean;
  seeked: boolean;
  finished: boolean;
}
export interface Result {
  media?: Media;
  observation?: Observation;
  error?: string;
}
export type Results = Record<number, Result>;
export interface Hit {
  title: string;
  source: string;
  edition: string;
  numbered: boolean;
  total: number | null;
  available: number;
}
export interface Matches {
  id: string;
  hits: Hit[];
  failed: number;
  ignored: number;
}
export function compatible(a: Hit, b: Hit) {
  return (
    a.numbered &&
    b.numbered &&
    a.total !== null &&
    a.total === b.total &&
    a.title === b.title &&
    a.edition === b.edition
  );
}
export type Phase = 'missing' | 'listed' | 'candidate' | 'read' | 'frame' | 'preview' | 'failed';
export const phases: Record<Phase, string> = {
  missing: '无公开入口',
  listed: '仅有目录',
  candidate: '待检测',
  read: '媒体可读',
  frame: '已出画',
  preview: '短于正片',
  failed: '未通过',
};
export function phase(e: Entry, r?: Result): Phase {
  if (!e.lines) return e.state;
  if (r?.error) return 'failed';
  if (r?.media?.preview) return 'preview';
  if (r?.observation) return 'frame';
  return r?.media ? 'read' : 'candidate';
}
export function samplePositions(size: number): number[] {
  return [
    ...new Set([0, 3, Math.floor((size - 1) / 2), size - 1].filter((n) => n >= 0 && n < size)),
  ].sort((a, b) => a - b);
}
export function describeTime(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return '待测';
  const total = Math.floor(seconds);
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}
export function adjacentRange(rows: Entry[], at: number) {
  let lo = at,
    hi = at;
  while (lo > 0 && rows[lo - 1].lines) lo--;
  while (hi + 1 < rows.length && rows[hi + 1].lines) hi++;
  return { lo, hi };
}
// Do not move media URLs, session handles or supplied query parameters into a
// report. Playback and probing have different levels of evidence.
export function report(book: Catalog, results: Results) {
  const readings = book.episodes.map((entry, i) => phase(entry, results[i]));
  const counts = Object.fromEntries(
    Object.keys(phases).map((state) => [state, readings.filter((s) => s === state).length]),
  );
  return {
    provider: book.provider,
    title: book.title,
    total: book.total,
    coverage: { entries: readings.length, byStatus: counts, automaticFullSeasonClaim: false },
    episodes: book.episodes.map((entry, index) => {
      const result = results[index];
      const m = result?.media;
      return {
        ...entry,
        status: phases[phase(entry, result)],
        error: result?.error,
        media: m && {
          format: m.format,
          engine: m.engine,
          line: m.line + 1,
          attempts: m.attempts,
          duration: m.duration,
          declaredDuration: m.declaredDuration,
          preview: m.preview,
          height: m.height,
          bytes: m.bytes,
          range: m.range,
          audio: m.audio,
          audioSegments: m.audioSegments,
          videoSegments: m.videoSegments,
        },
        playback: result?.observation,
      };
    }),
  };
}
