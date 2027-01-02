import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export type Binding = { spaceId: string; profileId: string; bindingId: string };
export type Identity = Binding & { name: string; revision: number };
export type Device = {
  id: string;
  name: string;
  local: boolean;
  profileId: string | null;
  bindingId: string | null;
};
export type Profile = { id: string; name: string; revision: number };
export type Panel = { devices: Device[]; profiles: Profile[] };

export type Media = 'video' | 'book' | 'music' | 'live' | 'vod';
export type Position = { section: number; sections: number; fraction: number };
export type Playback = { seconds: number; duration: number };
export type VideoPrefs = { rate: number; autoNext: boolean };
export type MusicPrefs = { rate: number; repeat: 'off' | 'one' | 'all'; shuffle: boolean };
export type ReaderPrefs = {
  theme: 'white' | 'paper' | 'mint' | 'night';
  size: number;
  line: number;
  width: number;
  indent: boolean;
  serif: boolean;
  zoom: number;
  paperZoom: number;
};
type Values = {
  playback: Playback;
  reading: Position;
  bookmark: Position & { book: string };
  history: { media: Media };
  favorite: { media: Media };
  follow: { media: 'vod' };
  episode: Playback & { index: number; finished: boolean };
  watched: { series: string; index: number };
  preference: VideoPrefs | MusicPrefs | ReaderPrefs;
};
export type Kind = keyof Values;
export type Entry<K extends Kind = Kind> = { kind: K; key: string; value: Values[K] | null };
export type Item<K extends Kind = Kind> = Entry<K> & { revision: number; updatedAt: number };
export type Change = Entry & { base: number };
export type Page = { items: Item[]; cursor: number; more: boolean };
export type Ack = { applied: Item[]; conflicts: Item[] };

const encoder = new TextEncoder();
export function fingerprint(...fields: (string | number)[]) {
  return bytesToHex(sha256(encoder.encode(fields.join('\n'))));
}
export function videoKey(item: { path: string; size?: number; modifiedAt?: number }) {
  const file = item.path.split(/[\\/]/).pop();
  const { size, modifiedAt } = item;
  if (
    !file ||
    !size ||
    !modifiedAt ||
    size <= 0 ||
    modifiedAt <= 0 ||
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(modifiedAt)
  )
    return null;
  return fingerprint('video', file, size, modifiedAt);
}
export const bookKey = (id: string) => fingerprint('book', id);
export const bookmarkKey = (book: string, pos: Pick<Position, 'section' | 'fraction'>) =>
  fingerprint('bookmark', book, pos.section, Math.round(pos.fraction * 10000));
export const vodKey = (uid: string) => fingerprint('vod', uid);
export const watchedKey = (series: string, index: number) => fingerprint('watched', series, index);
export const liveKey = (id: string) => fingerprint('live', id);
export const musicKey = ({ source, id }: { source: string; id: string }) =>
  source === 'device' || source === 'file' || !source || !id ? null : fingerprint('music', source, id);
export const prefKey = (type: 'video' | 'reader' | 'music') => fingerprint('preference', type);
export const sameBinding = (a: Binding, b: Binding) =>
  a.spaceId === b.spaceId && a.profileId === b.profileId && a.bindingId === b.bindingId;

function object(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
const id = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s);
const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const inRange = (x: unknown, lo: number, hi: number): x is number =>
  typeof x === 'number' && lo <= x && x <= hi;
const int = (x: unknown, max = Number.MAX_SAFE_INTEGER): x is number =>
  inRange(x, 0, max) && Number.isInteger(x);
export const validBinding = (x: unknown): x is Binding =>
  object(x) && id(x.bindingId) && id(x.spaceId) && id(x.profileId);
export const validIdentity = (x: unknown): x is Identity =>
  object(x) &&
  int(x.revision) &&
  typeof x.name === 'string' &&
  !!x.name &&
  x.name.length <= 48 &&
  validBinding(x);

// Check the same narrow field set on both sides, including when reloading the
// offline outbox. Passing a track, book, title or path must not serialize it.
export function validEntry({ kind, key, value: v }: Entry): boolean {
  if (!hash(key)) return false;
  if (v === null)
    return [
      'reading',
      'bookmark',
      'playback',
      'history',
      'favorite',
      'follow',
      'episode',
      'watched',
      'preference',
    ].includes(kind);
  if (!object(v)) return false;
  const x: Record<string, unknown> = v;
  const n = Object.keys(x).length;
  const reading = () =>
    int(x.sections, 10_000_000) && int(x.section, x.sections - 1) && inRange(x.fraction, 0, 1);
  const playing = () => inRange(x.duration, 0.001, 604800) && inRange(x.seconds, 0, x.duration + 1);
  switch (kind) {
    case 'reading':
      return n === 3 && reading();
    case 'bookmark':
      return n === 4 && hash(x.book) && reading();
    case 'playback':
      return n === 2 && playing();
    case 'episode':
      return n === 4 && playing() && int(x.index, 1999) && typeof x.finished === 'boolean';
    case 'watched':
      return n === 2 && hash(x.series) && int(x.index, 1999);
    case 'follow':
      return n === 1 && x.media === 'vod';
    case 'favorite':
    case 'history':
      return (
        n === 1 && typeof x.media === 'string' && ['book', 'video', 'live', 'vod', 'music'].includes(x.media)
      );
    case 'preference':
      if (key === prefKey('video'))
        return n === 2 && inRange(x.rate, 0.5, 2) && typeof x.autoNext === 'boolean';
      if (key === prefKey('music'))
        return (
          n === 3 &&
          inRange(x.rate, 0.5, 2) &&
          typeof x.shuffle === 'boolean' &&
          (x.repeat === 'off' || x.repeat === 'all' || x.repeat === 'one')
        );
      return (
        key === prefKey('reader') &&
        n === 8 &&
        typeof x.theme === 'string' &&
        ['white', 'paper', 'mint', 'night'].includes(x.theme) &&
        inRange(x.size, 14, 36) &&
        inRange(x.line, 1.35, 2.75) &&
        inRange(x.width, 500, 980) &&
        typeof x.indent === 'boolean' &&
        typeof x.serif === 'boolean' &&
        inRange(x.zoom, 0.5, 3) &&
        inRange(x.paperZoom, 0.75, 2.5)
      );
    default:
      return false;
  }
}
export const validChange = (v: Change) =>
  object(v) && Object.keys(v).length === 4 && int(v.base) && validEntry(v);
export const validItem = (v: Item) =>
  object(v) &&
  Object.keys(v).length === 5 &&
  int(v.revision) &&
  int(v.updatedAt) &&
  (v.revision > 0 || v.value === null) &&
  validEntry(v);
