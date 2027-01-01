import type { Box, Sample } from '../types';

export const MIN_BOX_SIZE = 0.004;
export const MAX_HISTORY = 60;

export type SampleFilter = 'all' | 'pending' | 'reviewed' | 'negative';
export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
export type CanvasTool = 'select' | 'draw' | 'hand';

const CLASS_COLORS = [
  '#397ce0',
  '#d75a4a',
  '#129881',
  '#c47b17',
  '#8358d6',
  '#c23b7a',
  '#0887a8',
  '#5f941f',
  '#d9602f',
  '#4968df',
  '#9a6a14',
  '#64748b',
];

export interface BoxHistory {
  past: Box[][];
  future: Box[][];
}

export interface UndoResult {
  boxes: Box[];
  history: BoxHistory;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function cloneBox(box: Box): Box {
  return { classId: box.classId, x: box.x, y: box.y, w: box.w, h: box.h };
}

export function cloneBoxes(boxes: readonly Box[]): Box[] {
  return boxes.map(cloneBox);
}

export function boxesEqual(a: readonly Box[], b: readonly Box[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left.classId !== right.classId ||
      Math.abs(left.x - right.x) > 1e-7 ||
      Math.abs(left.y - right.y) > 1e-7 ||
      Math.abs(left.w - right.w) > 1e-7 ||
      Math.abs(left.h - right.h) > 1e-7
    ) {
      return false;
    }
  }
  return true;
}

export function clampBox(box: Box, minSize = MIN_BOX_SIZE): Box {
  const size = clamp(minSize, 0.0001, 1);
  const width = round(clamp(box.w, size, 1));
  const height = round(clamp(box.h, size, 1));
  return {
    classId: Math.max(0, Math.trunc(box.classId)),
    x: round(clamp(box.x, width / 2, 1 - width / 2)),
    y: round(clamp(box.y, height / 2, 1 - height / 2)),
    w: width,
    h: height,
  };
}

export function boxFromDrag(
  start: { x: number; y: number },
  end: { x: number; y: number },
  classId: number,
  minSize = MIN_BOX_SIZE,
): Box | null {
  const left = clamp(Math.min(start.x, end.x), 0, 1);
  const right = clamp(Math.max(start.x, end.x), 0, 1);
  const top = clamp(Math.min(start.y, end.y), 0, 1);
  const bottom = clamp(Math.max(start.y, end.y), 0, 1);
  const width = right - left;
  const height = bottom - top;
  if (width < minSize || height < minSize) return null;
  return clampBox(
    {
      classId: Math.max(0, Math.trunc(classId)),
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      w: width,
      h: height,
    },
    minSize,
  );
}

export function moveBox(box: Box, dx: number, dy: number, minSize = MIN_BOX_SIZE): Box {
  return clampBox({ ...box, x: box.x + dx, y: box.y + dy }, minSize);
}

export function resizeBox(
  box: Box,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  minSize = MIN_BOX_SIZE,
): Box {
  const minimum = clamp(minSize, 0.0001, 1);
  let left = box.x - box.w / 2;
  let right = box.x + box.w / 2;
  let top = box.y - box.h / 2;
  let bottom = box.y + box.h / 2;
  if (handle.includes('w')) {
    left = clamp(left + dx, 0, Math.max(0, right - minimum));
  }
  if (handle.includes('e')) {
    right = clamp(right + dx, Math.min(1, left + minimum), 1);
  }
  if (handle.includes('n')) {
    top = clamp(top + dy, 0, Math.max(0, bottom - minimum));
  }
  if (handle.includes('s')) {
    bottom = clamp(bottom + dy, Math.min(1, top + minimum), 1);
  }
  return clampBox(
    {
      classId: box.classId,
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      w: right - left,
      h: bottom - top,
    },
    minimum,
  );
}

export function boxRect(box: Box) {
  return {
    left: box.x - box.w / 2,
    top: box.y - box.h / 2,
    width: box.w,
    height: box.h,
  };
}

export function classColor(classId: number): string {
  if (!Number.isFinite(classId) || classId < 0) return CLASS_COLORS[CLASS_COLORS.length - 1];
  return CLASS_COLORS[Math.trunc(classId) % CLASS_COLORS.length];
}

export function filterSamples(
  samples: readonly Sample[],
  filter: SampleFilter,
  query = '',
): Sample[] {
  const needle = query.trim().toLocaleLowerCase();
  return samples.filter((sample) => {
    if (filter === 'pending' && sample.reviewed) return false;
    if (filter === 'reviewed' && !sample.reviewed) return false;
    if (filter === 'negative' && !(sample.reviewed && sample.boxes.length === 0)) return false;
    if (!needle) return true;
    return (
      sample.name.toLocaleLowerCase().includes(needle) ||
      sample.group.toLocaleLowerCase().includes(needle)
    );
  });
}

export function previousInGroup(samples: readonly Sample[], currentId: string): Sample | null {
  const index = samples.findIndex((sample) => sample.id === currentId);
  if (index < 1) return null;
  const current = samples[index];
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (samples[cursor].group === current.group) return samples[cursor];
  }
  return null;
}

export function adjacentSample(
  samples: readonly Sample[],
  currentId: string,
  direction: -1 | 1,
): Sample | null {
  if (!samples.length) return null;
  const index = samples.findIndex((sample) => sample.id === currentId);
  if (index < 0) return direction > 0 ? samples[0] : samples[samples.length - 1];
  const next = index + direction;
  if (next < 0 || next >= samples.length) return null;
  return samples[next];
}

export function fitSize(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
  padding = 24,
): { width: number; height: number; scale: number } {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return { width: 0, height: 0, scale: 0 };
  }
  const availableWidth = Math.max(1, containerWidth - padding * 2);
  const availableHeight = Math.max(1, containerHeight - padding * 2);
  const scale = clamp(
    Math.min(availableWidth / imageWidth, availableHeight / imageHeight),
    0.0001,
    2,
  );
  return {
    width: Math.max(1, imageWidth * scale),
    height: Math.max(1, imageHeight * scale),
    scale,
  };
}

export function clampPan(
  x: number,
  y: number,
  scale: number,
  baseWidth: number,
  baseHeight: number,
  stageWidth: number,
  stageHeight: number,
): { x: number; y: number } {
  const scaledWidth = baseWidth * scale;
  const scaledHeight = baseHeight * scale;
  const marginX = Math.min(48, scaledWidth / 2, stageWidth / 2);
  const marginY = Math.min(48, scaledHeight / 2, stageHeight / 2);
  const maxX = Math.max(0, stageWidth / 2 + scaledWidth / 2 - marginX);
  const maxY = Math.max(0, stageHeight / 2 + scaledHeight / 2 - marginY);
  return {
    x: clamp(x, -maxX, maxX),
    y: clamp(y, -maxY, maxY),
  };
}

export function recordHistory(
  history: BoxHistory,
  before: readonly Box[],
  maxEntries = MAX_HISTORY,
): BoxHistory {
  const past = [...history.past, cloneBoxes(before)];
  if (past.length > maxEntries) past.splice(0, past.length - maxEntries);
  return { past, future: [] };
}

export function undoHistory(history: BoxHistory, current: readonly Box[]): UndoResult | null {
  if (!history.past.length) return null;
  const previous = history.past[history.past.length - 1];
  return {
    boxes: cloneBoxes(previous),
    history: {
      past: history.past.slice(0, -1),
      future: [cloneBoxes(current), ...history.future].slice(0, MAX_HISTORY),
    },
  };
}

export function redoHistory(history: BoxHistory, current: readonly Box[]): UndoResult | null {
  if (!history.future.length) return null;
  const next = history.future[0];
  return {
    boxes: cloneBoxes(next),
    history: {
      past: [...history.past, cloneBoxes(current)].slice(-MAX_HISTORY),
      future: history.future.slice(1),
    },
  };
}

export function formatCoordinate(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function classCounts(boxes: readonly Box[], classCount: number): number[] {
  const counts = Array.from({ length: Math.max(0, classCount) }, () => 0);
  for (const box of boxes) {
    if (box.classId >= 0 && box.classId < counts.length) counts[box.classId] += 1;
  }
  return counts;
}
