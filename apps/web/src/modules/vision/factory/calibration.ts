import { ABSOLUTE_MAX } from '../actions/protocol.ts';
import type { Box } from '../types';

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Size {
  x: number;
  y: number;
}

export interface Calibration {
  source: Size;
  crop: Rect;
  screen: Size;
  region: Rect;
}

export interface Aim {
  /** Normalized center in the actual source, independent of CSS and DPI. */
  center: { x: number; y: number };
  pixel: { x: number; y: number };
  absolute: { x: number; y: number };
}

export const fullRect = (size: Size): Rect => ({ x: 0, y: 0, width: size.width, height: size.height });
export const matchesSize = (a: Size, b?: Size | null) => a.width === b?.width && a.height === b.height;

export function fullCalibration(source: Size): Calibration {
  return { source: { ...source }, crop: fullRect(source), screen: { ...source }, region: fullRect(source) };
}

function validSize(size: Size) {
  return !!size && [size.width, size.height].every((n) => Number.isInteger(n) && n >= 16 && n <= 32768);
}

function containsRect(size: Size, rect: Rect) {
  return validSize(rect) && Number.isInteger(rect.x) && Number.isInteger(rect.y) &&
    rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= size.width && rect.y + rect.height <= size.height;
}

export function calibrationError(value: Calibration): string {
  if (!value || !validSize(value.source) || !validSize(value.screen)) return '画面与屏幕尺寸应为 16 至 32768 的整数';
  if (!containsRect(value.source, value.crop)) return '有效画面必须在采集范围内，宽高至少 16 像素';
  if (!containsRect(value.screen, value.region)) return '目标窗口必须在屏幕内，宽高至少 16 像素';
  return '';
}

export function copyCalibration({ source, crop, screen, region }: Calibration): Calibration {
  return {
    source: { width: source.width, height: source.height },
    screen: { width: screen.width, height: screen.height },
    crop: { ...fullRect(crop), x: crop.x, y: crop.y },
    region: { ...fullRect(region), x: region.x, y: region.y },
  };
}

/** Map a source box inside the crop onto inclusive target pixel endpoints.
 * Reject partially clipped detections rather than clamping to a screen edge.
 */
export function aimAt(value: Calibration, box: Box): Aim | null {
  if (calibrationError(value)) return null;
  const { source, crop, screen, region } = value;
  const axis = (p: number, span: number, sourceSize: number, start: number, length: number,
    offset: number, pixels: number, screenSize: number) => {
    const f = (p * sourceSize - start) / length;
    const half = span * sourceSize / (length * 2);
    if (!Number.isFinite(f) || !Number.isFinite(half) || half <= 0 ||
        f - half < -1e-7 || f + half > 1 + 1e-7) return null;
    const pixel = offset + Math.round(f * (pixels - 1));
    return { pixel, absolute: Math.round(pixel * ABSOLUTE_MAX / (screenSize - 1)) };
  };
  const x = axis(box.x, box.w, source.width, crop.x, crop.width, region.x, region.width, screen.width);
  const y = axis(box.y, box.h, source.height, crop.y, crop.height, region.y, region.height, screen.height);
  if (!x || !y) return null;
  return {
    center: { x: box.x, y: box.y },
    pixel: { x: x.pixel, y: y.pixel },
    absolute: { x: x.absolute, y: y.absolute },
  };
}

export function stableAim(first?: Aim, current?: Aim) {
  if (!first || !current) return first === current;
  return Math.hypot(first.pixel.x - current.pixel.x, first.pixel.y - current.pixel.y) <= 4;
}

export function calibrationKey(projectId: string) {
  return 'meridian.vision.calibration.v1:' + encodeURIComponent(projectId);
}

export function readCalibration(projectId: string, storage?: Pick<Storage, 'getItem'>): Calibration | null {
  let raw: string | null;
  try {
    raw = (storage ?? window.localStorage).getItem(calibrationKey(projectId));
  } catch { return null; }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!calibrationError(value)) return copyCalibration(value);
  } catch { /* Preserve the requirement to calibrate if a stored profile is broken. */ }
  return fullCalibration({ width: 0, height: 0 });
}
