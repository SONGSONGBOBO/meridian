// Static asset size + compression estimates; no server needed.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CWD, isoNow, writeRaw } from './perf-common.mjs';

const dist = path.join(CWD, 'apps/web/dist');
const assetsDir = path.join(dist, 'assets');
const assetNames = fs.readdirSync(assetsDir).filter((n) => {
  try { return fs.statSync(path.join(assetsDir, n)).isFile(); } catch { return false; }
});

function measure(abs, rel) {
  const buf = fs.readFileSync(abs);
  const gzip6 = zlib.gzipSync(buf, { level: 6 });
  const gzip9 = zlib.gzipSync(buf, { level: 9 });
  const brotli5 = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  const brotli11 = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
  return {
    path: rel,
    name: path.basename(rel),
    ext: path.extname(rel).toLowerCase(),
    rawBytes: buf.length,
    gzip6Bytes: gzip6.length,
    gzip9Bytes: gzip9.length,
    brotli5Bytes: brotli5.length,
    brotli11Bytes: brotli11.length,
    gzip6Ratio: +(gzip6.length / buf.length).toFixed(4),
    brotli5Ratio: +(brotli5.length / buf.length).toFixed(4),
    brotli11Ratio: +(brotli11.length / buf.length).toFixed(4),
  };
}

const assets = assetNames.map((n) => measure(path.join(assetsDir, n), `assets/${n}`));
const indexHtml = measure(path.join(dist, 'index.html'), 'index.html');
const faviconPath = path.join(dist, 'favicon.svg');
const favicon = fs.existsSync(faviconPath) ? measure(faviconPath, 'favicon.svg') : null;
const all = [...assets, indexHtml, ...(favicon ? [favicon] : [])];

const sumBy = (list, key) => list.reduce((sum, x) => sum + x[key], 0);
const byExt = {};
for (const ext of ['js', 'css', 'woff2', 'html', 'svg', 'other']) {
  const list = all.filter((x) => (ext === 'other' ? !['.js', '.css', '.woff2', '.html', '.svg'].includes(x.ext) : x.ext === `.${ext}`));
  if (!list.length) continue;
  byExt[ext] = {
    count: list.length, rawBytes: sumBy(list, 'rawBytes'), gzip6Bytes: sumBy(list, 'gzip6Bytes'),
    gzip9Bytes: sumBy(list, 'gzip9Bytes'), brotli5Bytes: sumBy(list, 'brotli5Bytes'), brotli11Bytes: sumBy(list, 'brotli11Bytes'),
  };
}
const js = all.filter((x) => x.ext === '.js').sort((a, b) => b.rawBytes - a.rawBytes);
const css = all.filter((x) => x.ext === '.css').sort((a, b) => b.rawBytes - a.rawBytes);
const htmlText = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const referenced = {
  moduleScripts: [...htmlText.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]),
  modulePreloads: [...htmlText.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => m[1]),
  stylesheets: [...htmlText.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1]),
  inlineStyleBytes: [...htmlText.matchAll(/<style>([\s\S]*?)<\/style>/g)].reduce((s, m) => s + Buffer.byteLength(m[1]), 0),
  htmlBytes: Buffer.byteLength(htmlText),
};

const result = {
  collectedAt: isoNow(),
  method: {
    tool: 'Node zlib gzipSync / brotliCompressSync on raw dist files',
    gzip: 'gzipSync level 6 and level 9',
    brotli: 'brotliCompressSync quality 5 and quality 11',
    caveat: 'Estimates only: the Rust server embeds these files and does not compress them on the wire (see server headers in core raw).',
  },
  total: {
    files: all.length, rawBytes: sumBy(all, 'rawBytes'), gzip6Bytes: sumBy(all, 'gzip6Bytes'),
    gzip9Bytes: sumBy(all, 'gzip9Bytes'), brotli5Bytes: sumBy(all, 'brotli5Bytes'), brotli11Bytes: sumBy(all, 'brotli11Bytes'),
  },
  byExt,
  largestJs: js[0] || null,
  largestCss: css[0] || null,
  js: js,
  css: css,
  all: all,
  indexHtml: { ...indexHtml, referenced },
};
writeRaw('perf-raw-frontend.json', result);
console.log(JSON.stringify({
  total: result.total,
  byExt: result.byExt,
  largestJs: { name: result.largestJs?.name, raw: result.largestJs?.rawBytes, gzip6: result.largestJs?.gzip6Bytes, brotli5: result.largestJs?.brotli5Bytes, brotli11: result.largestJs?.brotli11Bytes },
  largestCss: { name: result.largestCss?.name, raw: result.largestCss?.rawBytes, gzip6: result.largestCss?.gzip6Bytes, brotli5: result.largestCss?.brotli5Bytes, brotli11: result.largestCss?.brotli11Bytes },
  referenced: result.indexHtml.referenced,
}, null, 2));
