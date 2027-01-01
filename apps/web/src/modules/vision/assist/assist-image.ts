import type { Box } from '../types';
import { rgbPatchFromRgba } from './assist-pixels.ts';
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH, type PatchGeometry, type RgbPatch } from './assist-types.ts';
import { abortError } from './assist-utils.ts';

export interface DecodedFrame {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

export async function decodeBlob(blob: Blob, signal: AbortSignal): Promise<DecodedFrame> {
  if (signal.aborted) throw abortError();
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    if (signal.aborted) {
      bitmap.close();
      throw abortError();
    }
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<DecodedFrame>((resolve, reject) => {
      const image = new Image();
      image.decoding = 'async';
      const cleanup = () => {
        image.onload = null;
        image.onerror = null;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        image.src = '';
        reject(abortError());
      };
      image.onload = () => {
        cleanup();
        resolve({
          source: image,
          width: image.naturalWidth,
          height: image.naturalHeight,
          close: () => {
            image.src = '';
          },
        });
      };
      image.onerror = () => {
        cleanup();
        reject(new Error('无法解码图像'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function drawNormalizedRegion(
  decoded: DecodedFrame,
  centerX: number,
  centerY: number,
  regionWidth: number,
  regionHeight: number,
  outputWidth: number,
  outputHeight: number,
): RgbPatch {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(outputWidth));
  canvas.height = Math.max(1, Math.round(outputHeight));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('当前环境无法创建本地像素画布');
  context.fillStyle = '#000000';
  context.fillRect(0, 0, canvas.width, canvas.height);

  const sourceX = (centerX - regionWidth / 2) * decoded.width;
  const sourceY = (centerY - regionHeight / 2) * decoded.height;
  const sourceWidth = regionWidth * decoded.width;
  const sourceHeight = regionHeight * decoded.height;
  const clipLeft = Math.max(0, sourceX);
  const clipTop = Math.max(0, sourceY);
  const clipRight = Math.min(decoded.width, sourceX + sourceWidth);
  const clipBottom = Math.min(decoded.height, sourceY + sourceHeight);
  if (clipRight > clipLeft && clipBottom > clipTop && sourceWidth > 0 && sourceHeight > 0) {
    const destinationX = ((clipLeft - sourceX) / sourceWidth) * canvas.width;
    const destinationY = ((clipTop - sourceY) / sourceHeight) * canvas.height;
    const destinationWidth = ((clipRight - clipLeft) / sourceWidth) * canvas.width;
    const destinationHeight = ((clipBottom - clipTop) / sourceHeight) * canvas.height;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(
      decoded.source,
      clipLeft,
      clipTop,
      clipRight - clipLeft,
      clipBottom - clipTop,
      destinationX,
      destinationY,
      destinationWidth,
      destinationHeight,
    );
  }
  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  return rgbPatchFromRgba(imageData.data, canvas.width, canvas.height);
}

export function extractTemplatePatch(
  decoded: DecodedFrame,
  box: Box,
  geometry: PatchGeometry,
): RgbPatch {
  return drawNormalizedRegion(
    decoded,
    box.x,
    box.y,
    box.w,
    box.h,
    geometry.templateWidth,
    geometry.templateHeight,
  );
}

export function extractSearchPatch(
  decoded: DecodedFrame,
  box: Box,
  geometry: PatchGeometry,
): RgbPatch {
  return drawNormalizedRegion(
    decoded,
    box.x,
    box.y,
    box.w * (geometry.searchWidth / geometry.templateWidth),
    box.h * (geometry.searchHeight / geometry.templateHeight),
    geometry.searchWidth,
    geometry.searchHeight,
  );
}

export async function createHitThumbnail(
  decoded: DecodedFrame,
  box: Box,
  signal: AbortSignal,
  objectUrls: Set<string>,
): Promise<string | null> {
  if (signal.aborted) return null;
  const scale = Math.min(THUMBNAIL_WIDTH / decoded.width, THUMBNAIL_HEIGHT / decoded.height);
  const width = Math.max(1, Math.round(decoded.width * scale));
  const height = Math.max(1, Math.round(decoded.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'medium';
  context.drawImage(decoded.source, 0, 0, width, height);
  const boxX = (box.x - box.w / 2) * width;
  const boxY = (box.y - box.h / 2) * height;
  const boxWidth = box.w * width;
  const boxHeight = box.h * height;
  context.fillStyle = 'rgba(234, 161, 62, 0.14)';
  context.fillRect(boxX, boxY, boxWidth, boxHeight);
  context.strokeStyle = '#eaa13e';
  context.lineWidth = 2;
  context.strokeRect(boxX, boxY, boxWidth, boxHeight);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/jpeg', 0.78);
  });
  if (!blob || signal.aborted) return null;
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  return url;
}
