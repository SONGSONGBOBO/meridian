import type { Box } from '../types';
import {
  DEFAULT_MATCH_THRESHOLD,
  LOW_INFO_GRADIENT,
  LOW_INFO_STD,
  MAX_MATCH_OFFSET,
  MAX_TEMPLATE_SIDE,
  type PatchGeometry,
  type RgbPatch,
  type TemplateMatch,
  type TextureStats,
} from './assist-types.ts';
import { clamp } from './assist-utils.ts';

export function createPatchGeometry(
  box: Box,
  frameWidth: number,
  frameHeight: number,
  maxOffsetPx: number,
): PatchGeometry {
  const cropWidth = clamp(Math.round(box.w * frameWidth), 1, Math.max(1, Math.round(frameWidth)));
  const cropHeight = clamp(Math.round(box.h * frameHeight), 1, Math.max(1, Math.round(frameHeight)));
  const scale = Math.min(1, MAX_TEMPLATE_SIDE / Math.max(cropWidth, cropHeight));
  const templateWidth = Math.max(1, Math.round(cropWidth * scale));
  const templateHeight = Math.max(1, Math.round(cropHeight * scale));
  const offset = clamp(Math.floor(maxOffsetPx), 0, MAX_MATCH_OFFSET);
  const pad = offset > 0 ? Math.max(1, Math.round(offset * scale)) : 0;
  return {
    templateWidth,
    templateHeight,
    padX: pad,
    padY: pad,
    searchWidth: templateWidth + pad * 2,
    searchHeight: templateHeight + pad * 2,
    scale,
  };
}

export function rgbPatchFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): RgbPatch {
  if (rgba.length < width * height * 4) {
    throw new Error('像素缓冲长度与尺寸不一致');
  }
  const data = new Uint8Array(width * height * 3);
  for (let source = 0, target = 0; target < data.length; source += 4, target += 3) {
    data[target] = rgba[source];
    data[target + 1] = rgba[source + 1];
    data[target + 2] = rgba[source + 2];
  }
  return { width, height, data };
}

function lumaAt(patch: RgbPatch, pixelIndex: number): number {
  const offset = pixelIndex * 3;
  return 0.2126 * patch.data[offset] + 0.7152 * patch.data[offset + 1] + 0.0722 * patch.data[offset + 2];
}

export function textureStats(patch: RgbPatch): TextureStats {
  const count = patch.width * patch.height;
  if (count <= 0) return { meanLuma: 0, stdDev: 0, gradient: 0 };
  const values = new Float64Array(count);
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const value = lumaAt(patch, index);
    values[index] = value;
    sum += value;
  }
  const mean = sum / count;
  let variance = 0;
  let gradientSum = 0;
  let gradientCount = 0;
  for (let y = 0; y < patch.height; y += 1) {
    for (let x = 0; x < patch.width; x += 1) {
      const index = y * patch.width + x;
      const delta = values[index] - mean;
      variance += delta * delta;
      if (x + 1 < patch.width) {
        gradientSum += Math.abs(values[index + 1] - values[index]);
        gradientCount += 1;
      }
      if (y + 1 < patch.height) {
        gradientSum += Math.abs(values[index + patch.width] - values[index]);
        gradientCount += 1;
      }
    }
  }
  return {
    meanLuma: mean,
    stdDev: Math.sqrt(variance / count),
    gradient: gradientCount > 0 ? gradientSum / gradientCount : 0,
  };
}

export function isLowInformation(stats: TextureStats): boolean {
  return stats.stdDev < LOW_INFO_STD || stats.gradient < LOW_INFO_GRADIENT;
}

export function matchRgbTemplate(
  template: RgbPatch,
  search: RgbPatch,
  padX: number,
  padY: number,
  threshold = DEFAULT_MATCH_THRESHOLD,
): TemplateMatch {
  if (
    search.width !== template.width + padX * 2 ||
    search.height !== template.height + padY * 2 ||
    padX < 0 ||
    padY < 0
  ) {
    throw new RangeError('搜索区域尺寸与模板及偏移不匹配');
  }
  const templateTexture = textureStats(template);
  if (isLowInformation(templateTexture)) {
    return {
      score: 0,
      pixelScore: 0,
      correlation: 0,
      offsetX: 0,
      offsetY: 0,
      lowInfo: true,
      matched: false,
      texture: templateTexture,
    };
  }

  const templateLuma = new Float64Array(template.width * template.height);
  let templateMean = 0;
  for (let index = 0; index < templateLuma.length; index += 1) {
    const value = lumaAt(template, index);
    templateLuma[index] = value;
    templateMean += value;
  }
  templateMean /= templateLuma.length;
  let templateVariance = 0;
  for (let index = 0; index < templateLuma.length; index += 1) {
    const delta = templateLuma[index] - templateMean;
    templateVariance += delta * delta;
  }
  templateVariance /= templateLuma.length;

  const searchLuma = new Float64Array(search.width * search.height);
  for (let index = 0; index < searchLuma.length; index += 1) {
    searchLuma[index] = lumaAt(search, index);
  }

  let best: { match: TemplateMatch; distance: number } | null = null;
  let bestLow: { match: TemplateMatch; distance: number } | null = null;
  for (let offsetY = -padY; offsetY <= padY; offsetY += 1) {
    for (let offsetX = -padX; offsetX <= padX; offsetX += 1) {
      const startX = padX + offsetX;
      const startY = padY + offsetY;
      const count = template.width * template.height;
      let absoluteDifference = 0;
      let candidateMean = 0;
      let candidateSquareSum = 0;
      let crossSum = 0;
      let gradientSum = 0;
      let gradientCount = 0;
      for (let y = 0; y < template.height; y += 1) {
        const candidateRow = (startY + y) * search.width + startX;
        const templateRow = y * template.width;
        for (let x = 0; x < template.width; x += 1) {
          const templateIndex = templateRow + x;
          const candidateIndex = candidateRow + x;
          const templateOffset = templateIndex * 3;
          const candidateOffset = candidateIndex * 3;
          absoluteDifference +=
            (Math.abs(template.data[templateOffset] - search.data[candidateOffset]) +
              Math.abs(template.data[templateOffset + 1] - search.data[candidateOffset + 1]) +
              Math.abs(template.data[templateOffset + 2] - search.data[candidateOffset + 2])) /
            (255 * 3);
          const candidateValue = searchLuma[candidateIndex];
          candidateMean += candidateValue;
          candidateSquareSum += candidateValue * candidateValue;
          crossSum += templateLuma[templateIndex] * candidateValue;
          if (x + 1 < template.width) {
            gradientSum += Math.abs(searchLuma[candidateIndex + 1] - candidateValue);
            gradientCount += 1;
          }
          if (y + 1 < template.height) {
            gradientSum += Math.abs(searchLuma[candidateIndex + search.width] - candidateValue);
            gradientCount += 1;
          }
        }
      }
      candidateMean /= count;
      const candidateVariance = Math.max(0, candidateSquareSum / count - candidateMean * candidateMean);
      const covariance = crossSum / count - templateMean * candidateMean;
      const denominator = Math.sqrt(templateVariance * candidateVariance);
      const correlation = denominator > 1e-9 ? clamp(covariance / denominator, -1, 1) : 0;
      const pixelScore = clamp(1 - absoluteDifference / count, 0, 1);
      const correlationScore = clamp((correlation - 0.2) / 0.8, 0, 1);
      const score = clamp(pixelScore * (0.75 + 0.25 * correlationScore), 0, 1);
      const texture: TextureStats = {
        meanLuma: candidateMean,
        stdDev: Math.sqrt(candidateVariance),
        gradient: gradientCount > 0 ? gradientSum / gradientCount : 0,
      };
      const lowInfo = isLowInformation(texture);
      const match: TemplateMatch = {
        score,
        pixelScore,
        correlation,
        offsetX,
        offsetY,
        lowInfo,
        matched: !lowInfo && score >= threshold,
        texture,
      };
      const distance = Math.abs(offsetX) + Math.abs(offsetY);
      const better = (current: { match: TemplateMatch; distance: number } | null) =>
        !current ||
        match.score > current.match.score + 1e-12 ||
        (Math.abs(match.score - current.match.score) <= 1e-12 && distance < current.distance);
      if (lowInfo) {
        if (better(bestLow)) bestLow = { match, distance };
      } else if (better(best)) {
        best = { match, distance };
      }
    }
  }
  if (best) return best.match;
  if (bestLow) return { ...bestLow.match, matched: false, lowInfo: true };
  return {
    score: 0,
    pixelScore: 0,
    correlation: 0,
    offsetX: 0,
    offsetY: 0,
    lowInfo: true,
    matched: false,
    texture: { meanLuma: 0, stdDev: 0, gradient: 0 },
  };
}

export function canonicalOffsetToTemplatePixels(
  offset: number,
  geometry: PatchGeometry,
  maxOffsetPx: number,
): number {
  if (geometry.scale <= 0) return 0;
  const limit = clamp(Math.floor(maxOffsetPx), 0, MAX_MATCH_OFFSET);
  return Math.trunc(clamp(Math.round(offset / geometry.scale), -limit, limit));
}

export function buildPendingBox(
  templateBox: Box,
  offsetX: number,
  offsetY: number,
  templateWidth: number,
  templateHeight: number,
): Box {
  const minX = Math.min(0.5, templateBox.w / 2);
  const maxX = Math.max(0.5, 1 - templateBox.w / 2);
  const minY = Math.min(0.5, templateBox.h / 2);
  const maxY = Math.max(0.5, 1 - templateBox.h / 2);
  return {
    classId: templateBox.classId,
    x: clamp(templateBox.x + offsetX / templateWidth, minX, maxX),
    y: clamp(templateBox.y + offsetY / templateHeight, minY, maxY),
    w: templateBox.w,
    h: templateBox.h,
  };
}
