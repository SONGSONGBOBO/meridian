import { crcBytes, toSheet, type PrintSheet } from './siteEdition.ts';

const header = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(type: string, body: Uint8Array) {
  const data = new Uint8Array(body.length + 12);
  const view = new DataView(data.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) data[i + 4] = type.charCodeAt(i);
  data.set(body, 8);
  view.setUint32(data.length - 4, crcBytes(data.subarray(4, data.length - 4)));
  return data;
}

// Canvas exports four channels even for sheets containing just grey ink.
// The guest chooses levels that are exactly representable at 4 bits. Never
// approximate unexpected colours, or persist a browser-specific bitmap.
export async function packGrayscale(width: number, height: number, rgba: Uint8ClampedArray) {
  if (width !== 960 || height < 108 || height > 1368 || rgba.length !== width * height * 4) return null;
  const packed = new Uint8Array((1 + width / 2) * height);
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    cursor++; // PNG filter None
    for (let i = y * width * 4, stop = i + width * 4; i < stop; i += 8) {
      const a = rgba[i],
        b = rgba[i + 4];
      if (
        a !== rgba[i + 1] ||
        a !== rgba[i + 2] ||
        b !== rgba[i + 5] ||
        b !== rgba[i + 6] ||
        rgba[i + 3] !== 255 ||
        rgba[i + 7] !== 255 ||
        a % 17 ||
        b % 17
      )
        return null;
      packed[cursor++] = (a & 240) | (b >> 4);
    }
  }
  const stream = new Blob([packed]).stream().pipeThrough(new CompressionStream('deflate'));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const info = new Uint8Array(13),
    view = new DataView(info.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  info[8] = 4;
  const bytes = new Uint8Array(57 + raw.length);
  bytes.set(header);
  bytes.set(chunk('IHDR', info), 8);
  bytes.set(chunk('IDAT', raw), 33);
  bytes.set(chunk('IEND', new Uint8Array()), 45 + raw.length);
  return bytes;
}

export function pageCompressor() {
  let surface: OffscreenCanvas | undefined;
  return async (sheet: PrintSheet): Promise<PrintSheet> => {
    if (
      typeof CompressionStream === 'undefined' ||
      typeof createImageBitmap === 'undefined' ||
      typeof OffscreenCanvas === 'undefined'
    )
      return sheet;
    const bitmap = await createImageBitmap(sheet.data);
    try {
      if (bitmap.width !== sheet.width || bitmap.height !== sheet.height) throw new Error('无法核对图文版面');
      if (!surface || surface.height !== sheet.height) surface = new OffscreenCanvas(sheet.width, sheet.height);
      const ctx = surface.getContext('2d', { alpha: false, willReadFrequently: true });
      if (!ctx) return sheet;
      ctx.drawImage(bitmap, 0, 0);
      const pixels = ctx.getImageData(0, 0, sheet.width, sheet.height);
      const optimized = await packGrayscale(sheet.width, sheet.height, pixels.data);
      return optimized && optimized.length < sheet.data.size ? toSheet(optimized) : sheet;
    } finally {
      bitmap.close();
    }
  };
}
