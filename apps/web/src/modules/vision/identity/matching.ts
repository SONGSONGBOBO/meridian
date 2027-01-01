import type { Detection, Observation, OcrText } from '../types';
import { clean, type Pattern, type Profile } from './profiles.ts';

export type Rect = Pick<OcrText, 'x'|'y'|'w'|'h'>;
export type Match = { state: 'missing'|'ambiguous'|'overflow' } |
  { state: 'matched'; id: string; index: number; via: 'ocr'|'template' };
export type ReadPatch = ((rect: Rect) => number[] | null) & {
  batch?: (regions: Rect[]) => (number[] | null)[];
};
export const genericBody = (name: string) => ['character', '角色', '人物'].includes(clean(name).toLowerCase());

export function patchReader(image: HTMLCanvasElement | HTMLImageElement): ReadPatch {
  const width = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
  const height = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
  const probe = document.createElement('canvas');
  probe.width = 48;
  probe.height = 12;
  const ctx = probe.getContext('2d', { willReadFrequently: true })!;
  const batch = (regions: Rect[]) => {
    if (!regions.length) return [];
    probe.height = regions.length * 12;
    const valid = regions.map(({ x, y, w, h }, i) => {
      if (![x, y, w, h].every(Number.isFinite) || x < w / 2 || y < h / 2 || x + w / 2 > 1 ||
        y + h / 2 > 1 || w * width < 8 || h * height < 4) return false;
      ctx.drawImage(image, (x - w / 2) * width, (y - h / 2) * height, w * width, h * height, 0, i * 12, 48, 12);
      return true;
    });
    // A single readback for all nearby plates, with no full-frame pixel array.
    const rgba = ctx.getImageData(0, 0, 48, probe.height).data;
    return valid.map((ok, n) => {
      if (!ok) return null;
      const pixels = new Array<number>(576);
      for (let i = 0, j = n * 576 * 4; i < 576; i++, j += 4) pixels[i] = (rgba[j] + 2 * rgba[j + 1] + rgba[j + 2]) >> 2;
      return pixels;
    });
  };
  return Object.assign((r: Rect) => batch([r])[0], { batch });
}

export function similarity(a: number[], b: number[]) {
  const n = a.length;
  let x = 0, y = 0, xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < n; i++) {
    x += a[i]; y += b[i]; xx += a[i] * a[i]; yy += b[i] * b[i]; xy += a[i] * b[i];
  }
  const u = xx - x * x / n, v = yy - y * y / n;
  if (Math.min(u, v) < 64 * n) return 0;
  return (xy - x * y / n) / Math.sqrt(u * v);
}

export function makePattern(read: ReadPatch, rect: Rect): Pattern {
  const pixels = read(rect);
  if (rect.w > .45 || rect.h > .12 || !pixels || similarity(pixels, pixels) < .99) throw Error('请紧贴战斗画面中的角色名重新框选');
  return { w: rect.w, h: rect.h, pixels };
}

function nearby(body: Detection, anchor: Rect, placement: Profile['placement']) {
  const dy = (anchor.y - body.y) * (placement === 'above' ? -1 : 1);
  return Math.abs(body.x - anchor.x) <= Math.max(.012, body.w * .55) &&
    dy >= .32 * body.h && dy <= body.h * 1.05 && anchor.h <= body.h * .48;
}

// Single frame only. No inference from previous motion, name substrings or a lone body.
export function associate(observation: Observation, classes: readonly string[], bodyName: string,
  threshold: number, profiles: Profile[], read?: ReadPatch): Match {
  if (observation.blocked || !profiles.length) return { state: 'missing' };
  const bodies: number[] = [], plates: Rect[] = [];
  for (const [i, b] of observation.detections.entries()) {
    if (b.confidence < threshold) continue;
    if (classes[b.classId] === bodyName) bodies.push(i);
    else if (['nameplate', '角色名', '名牌'].includes(classes[b.classId]?.toLowerCase())) plates.push(b);
  }
  if (!bodies.length) return { state: 'missing' };
  if (bodies.length > 16 || plates.length > 24 || observation.texts.length > 256) return { state: 'overflow' };
  const hits: { id: string; index: number; via: 'ocr'|'template' }[] = [];
  const labels = observation.texts.filter((t) => t.confidence >= .8).map((t) => ({ ...t, text: clean(t.text) }));
  for (const t of labels) {
    for (const p of profiles) {
      if (p.name !== t.text) continue;
      for (const index of bodies) {
        if (nearby(observation.detections[index], t, p.placement)) hits.push({ id: p.id, index, via: 'ocr' });
      }
    }
  }
  if (hits.length > 1) return { state: 'ambiguous' };
  if (hits.length) return { state: 'matched', ...hits[0] };
  if (!read) return { state: 'missing' };
  const patterns = profiles.filter((p) => p.pattern);
  if (!patterns.length) return { state: 'missing' };
  // Bound readback even if many profiles are installed. Prefer detector-provided plate boxes.
  const regions: Rect[] = [];
  const keys = new Map<string, number>();
  const comparisons: { profile: Profile; index: number; patch: number }[] = [];
  for (const index of bodies) {
    const body = observation.detections[index];
    for (const p of patterns) {
      const pattern = p.pattern!;
      const candidates = plates.length ? plates.filter((t) => nearby(body, t, p.placement)) :
        [.52, .6, .68, .76].map((offset) => ({ x: body.x, y: body.y + body.h * offset * (p.placement === 'above' ? -1 : 1),
          w: pattern.w, h: pattern.h }));
      for (const r of candidates) {
        const key = [r.x, r.y, r.w, r.h].join('/');
        if (!keys.has(key)) { keys.set(key, regions.length); regions.push(r); }
        if (regions.length > 64 || comparisons.length >= 512) return { state: 'overflow' };
        comparisons.push({ profile: p, index, patch: keys.get(key)! });
      }
    }
  }
  const samples = read.batch ? read.batch(regions) : regions.map(read);
  for (const { profile, index, patch } of comparisons) {
    const pixels = samples[patch];
    if (!pixels || similarity(profile.pattern!.pixels, pixels) < .92) continue;
    const r = regions[patch];
    if (labels.some((t) => Math.abs(t.x - r.x) < r.w / 2 && Math.abs(t.y - r.y) < r.h / 2 && t.text !== profile.name))
      return { state: 'ambiguous' };
    if (hits.length && (hits[0].id !== profile.id || hits[0].index !== index)) return { state: 'ambiguous' };
    if (profiles.some((p) => p.name === profile.name && p.id !== profile.id)) return { state: 'ambiguous' };
    hits[0] = { id: profile.id, index, via: 'template' };
  }
  return hits.length ? { state: 'matched', ...hits[0] } : { state: 'missing' };
}
