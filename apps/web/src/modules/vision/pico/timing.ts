/** Public keyboard/mouse timing. Durations here are integer milliseconds.
 * Resolve once per approved occurrence. Keep clock and random sampling separate. */
export const picoTiming = Object.freeze({
  minHold: 30, maxDown: 3000, maxLead: 1500, maxDrag: 500, maxDouble: 150,
  doubleGap: 85, maxWait: 10_000, moveBudget: 1200,
  maxActions: 5, sessionMs: 30_000, maxPatterns: 20,
});
export type Draw = () => number;

export function validTime(min: number, max: number | undefined, floor: number, ceiling: number) {
  const high = max === undefined ? min : max;
  return Number.isInteger(min) && Number.isInteger(high) && min >= floor && min <= high && high <= ceiling;
}
export function milliseconds(min: number, max?: number): string {
  const display = (ms:number) => Number.isFinite(ms) ? String(ms) : '—';
  return (max === undefined || max === min ? display(min) : display(min) + '–' + display(max)) + ' ms';
}

/** Uniform inclusive endpoints. Repeated values are valid. Fixed fields consume no draws. */
export function sampleMs(min: number, max?: number, draw: Draw = Math.random): number {
  if (!validTime(min, max, 0, Number.MAX_SAFE_INTEGER - 1)) throw Error('毫秒范围无效');
  if (max === undefined || max === min) return min;
  const u = draw();
  if (!(u >= 0 && u < 1 && Number.isFinite(u))) throw Error('无法生成本轮时长');
  return min + Math.floor(u * (max - min + 1));
}
