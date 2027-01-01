import type { Box, Detection } from '../types';

export const TRACK_LIMIT = 48;
export const MAX_MISSES = 2;
const RETAIN_MS = 2_000;
const UNMATCHED = 1.35;
const DISALLOWED = 10;

export function foot(box: Box) {
  return box.y + box.h / 2;
}

export interface Track {
  id: number;
  /** Last measured box. Never use a predicted position to authorize an action. */
  box: Detection;
  state: 'visible' | 'missing' | 'ambiguous';
  misses: number;
}

interface Motion extends Track {
  time: number;
  vx: number;
  vy: number;
  samples: number;
}

// Rectangular minimum-cost one-to-one assignment. Each row also has a
// private dummy column, so leaving a track unmatched is always possible.
function assign(costs: number[][]): number[] {
  const n = costs.length;
  if (!n) return [];
  const m = costs[0].length + n;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const row = new Int32Array(m + 1);
  const prev = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    row[0] = i;
    let j = 0;
    const seen = new Uint8Array(m + 1);
    const best = new Float64Array(m + 1).fill(Infinity);
    do {
      seen[j] = 1;
      const r = row[j];
      let delta = Infinity;
      let next = 0;
      for (let k = 1; k <= m; k++) {
        if (seen[k]) continue;
        const cost = costs[r - 1][k - 1] ?? (k === m - n + r ? UNMATCHED : DISALLOWED);
        const candidate = cost - u[r] - v[k];
        if (candidate < best[k]) {
          best[k] = candidate;
          prev[k] = j;
        }
        if (best[k] < delta) {
          delta = best[k];
          next = k;
        }
      }
      for (let k = 0; k <= m; k++) {
        if (seen[k]) {
          u[row[k]] += delta;
          v[k] -= delta;
        } else best[k] -= delta;
      }
      j = next;
    } while (row[j] !== 0);
    do {
      const previous = prev[j];
      row[j] = row[previous];
      j = previous;
    } while (j !== 0);
  }
  const result = Array<number>(n).fill(-1);
  for (let k = 1; k <= m - n; k++) if (row[k]) result[row[k] - 1] = k - 1;
  return result;
}

const clamp = (x: number, limit: number) => Math.max(-limit, Math.min(limit, x));

function cost(track: Motion, box: Detection, at: number) {
  const old = track.box;
  const elapsed = at - track.time;
  const x = old.x + clamp(track.vx * elapsed, 0.24);
  const y = foot(old) + clamp(track.vy * elapsed, 0.18);
  const distance = Math.hypot(x - box.x, y - foot(box));
  const gate = Math.min(0.23, 0.135 + 0.00015 * elapsed);
  const size = Math.abs(Math.log(old.w / box.w)) + Math.abs(Math.log(old.h / box.h));
  if (distance > gate || size > 1.25 || old.classId !== box.classId) return DISALLOWED;
  // A longer gap widens the admissible area, but must not make a distant
  // match cheaper than a visible track's. Penalize abrupt reversals.
  const speed = Math.hypot(track.vx, track.vy);
  const backwards = speed > 0.000025 ? Math.max(0, -(
    track.vx * (box.x - old.x) + track.vy * (foot(box) - foot(old))
  ) / speed) : 0;
  return (distance + 0.65 * backwards) / 0.23 + size * 0.18 + track.misses * 0.04;
}

function indistinct(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) < 0.35 * Math.min(a.w, b.w) &&
    Math.abs(foot(a) - foot(b)) < 0.2 * Math.min(a.h, b.h);
}

/** A tracker belongs to one evidence stream. Time is measured at capture. */
export class EnemyTracker {
  private tracks: Motion[] = [];
  private nextId = 1;
  private lastTime = -Infinity;

  clear() {
    this.tracks = [];
    this.lastTime = -Infinity;
    // Never recycle an ID within this observer, even after losing the room.
  }

  update(detections: readonly Detection[], at: number): Track[] {
    if (!Number.isFinite(at) || at <= this.lastTime || detections.length > TRACK_LIMIT) {
      this.tracks = [];
      return [];
    }
    this.lastTime = at;
    const boxes = [...detections].sort((a, b) => a.x - b.x || foot(a) - foot(b) ||
      a.w - b.w || a.h - b.h || b.confidence - a.confidence);
    const old = this.tracks.filter((t) => at - t.time <= RETAIN_MS);
    const costs = old.map((t) => boxes.map((box) => cost(t, box, at)));
    const assignment = assign(costs);
    const occluded = new Set<number>();
    const uncertain = new Set<number>();
    // A merged detection, or two almost identical boxes, cannot establish
    // identity. Keep the pre-crossing velocity until measurements separate.
    for (let j = 0; j < boxes.length; j++) {
      if (boxes.some((b, k) => k !== j && indistinct(b, boxes[j]))) occluded.add(j);
      const i = assignment.indexOf(j);
      if (i < 0) continue;
      // One previous enemy can also split into two equally plausible
      // measurements. Neither is entitled to inherit the current lock.
      for (let k = 0; k < boxes.length; k++) {
        if (!assignment.includes(k) && costs[i][k] - costs[i][j] < 0.045) {
          uncertain.add(i);
          occluded.add(k);
          occluded.add(j);
        }
      }
      for (let k = 0; k < old.length; k++) {
        if (k === i || costs[k][j] >= UNMATCHED) continue;
        const other = assignment[k];
        const margin = costs[k][j] - costs[i][j] +
          (other < 0 ? 0 : costs[i][other] - costs[k][other]);
        if (margin < 0.045) {
          uncertain.add(i);
          uncertain.add(k);
          occluded.add(j);
          if (other >= 0) occluded.add(other);
        }
      }
    }

    const next: Motion[] = [];
    const retained: Motion[] = [];
    for (let i = 0; i < old.length; i++) {
      const track = old[i];
      const j = assignment[i];
      if (j < 0 || occluded.has(j) || uncertain.has(i)) {
        if (track.misses < MAX_MISSES) {
          retained.push({ ...track, misses: track.misses + 1,
            state: uncertain.has(i) || occluded.has(j) ? 'ambiguous' : 'missing' });
        }
        continue;
      }
      const box = boxes[j];
      const elapsed = at - track.time;
      const weight = track.samples === 1 ? 1 : 0.7;
      const smooth = (before: number, change: number) =>
        (1 - weight) * before + weight * clamp(change / elapsed, 0.0012);
      next.push({
        id: track.id, box, time: at, state: 'visible', misses: 0, samples: track.samples + 1,
        vx: smooth(track.vx, box.x - track.box.x),
        vy: smooth(track.vy, foot(box) - foot(track.box)),
      });
    }
    boxes.forEach((box, j) => {
      if (!assignment.includes(j) && !occluded.has(j)) {
        next.push({ id: this.nextId++, box, time: at, state: 'visible', misses: 0, samples: 1, vx: 0, vy: 0 });
      }
    });
    this.tracks = next.concat(retained).slice(0, TRACK_LIMIT);
    return this.tracks.map(({ id, box, state, misses }) => ({ id, box, state, misses }));
  }
}
