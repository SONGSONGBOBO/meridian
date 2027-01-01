import type { Observation } from '../types';

export type SampleMode = 'none' | 'interval' | 'smart' | 'hard';
export const WIDTH = 48;
export const HEIGHT = 27;

// Compare thumbnail tiles as well as the whole screen. Small HUD changes can be meaningful.
export function different(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  let total = 0;
  for (let y = 0; y < HEIGHT; y += 3) {
    for (let x = 0; x < WIDTH; x += 6) {
      let tile = 0;
      for (let j = 0; j < 3; j++) {
        let i = ((y + j) * WIDTH + x) * 4;
        for (let k = 0; k < 6; k++, i += 4) {
          tile += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        }
      }
      if (tile > 18 * 3 * 50) return true;
      total += tile;
    }
  }
  return total > WIDTH * HEIGHT * 3 * 10;
}

export class Sampler {
  private last = -Infinity;
  private recent: Uint8ClampedArray[] = [];
  private mode: SampleMode;
  private intervalMs: number;
  constructor(mode: SampleMode, intervalMs: number) {
    this.mode = mode;
    this.intervalMs = intervalMs;
  }

  take(now: number, thumbnail: () => Uint8ClampedArray): 'skip' | 'similar' | 'keep' {
    if (this.mode === 'none' || now - this.last < this.intervalMs) return 'skip';
    this.last = now;
    if (this.mode === 'interval') return 'keep';
    const next = thumbnail();
    if (this.recent.some((old) => !different(old, next))) return 'similar';
    this.recent = [next, ...this.recent.slice(0, 7)];
    return 'keep';
  }
}

export function hardReason(result: Observation, expected: number) {
  if (!result.detections.length || (expected >= 0 && !result.detections.some((b) => b.classId === expected))) return 'missing';
  if (result.detections.some((b) => (expected < 0 || b.classId === expected) && b.confidence < 0.55)) return 'uncertain';
  return '';
}
