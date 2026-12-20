// Generates isolated Meridian performance datasets under .scratch/perf-* only.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const cwd = process.cwd();
const scratch = path.join(cwd, '.scratch');

const layouts = [
  { n: 500, share: '.scratch/perf-share-500', data: '.scratch/perf-data-500', main: false },
  { n: 2000, share: '.scratch/perf-share-2000', data: '.scratch/perf-data-2000', main: false },
  { n: 5000, share: '.scratch/perf-share', data: '.scratch/perf-data', main: true },
];

const summaries = [];
const SMALL_BYTES = 1024;
const LARGE_BYTES = 128 * 1024 * 1024;

for (const layout of layouts) {
  const shareAbs = path.join(cwd, layout.share);
  const dataAbs = path.join(cwd, layout.data);
  // These paths are fixed, isolated perf-* targets under .scratch.
  fs.rmSync(shareAbs, { recursive: true, force: true });
  fs.rmSync(dataAbs, { recursive: true, force: true });
  fs.mkdirSync(shareAbs, { recursive: true });
  fs.mkdirSync(dataAbs, { recursive: true });
  const started = performance.now();
  const rootDir = shareAbs;
  const subDir = path.join(shareAbs, 'sub');
  const nestedDir = path.join(shareAbs, 'nested', 'l1', 'l2', 'l3');
  const specialDir = path.join(shareAbs, 'special');
  const emptyDir = path.join(shareAbs, 'empty');
  for (const dir of [subDir, nestedDir, path.join(shareAbs, 'nested', 'l1', 'l2'), specialDir, emptyDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const rootSample = 'perf fixture\n';
  for (let i = 0; i < layout.n; i++) {
    const id = String(i).padStart(5, '0');
    const name = i % 20 === 0 ? `file-${id}-scalehit.txt` : `file-${id}.txt`;
    fs.writeFileSync(path.join(rootDir, name), rootSample);
  }
  for (let i = 0; i < layout.n; i++) {
    const id = String(i).padStart(5, '0');
    fs.writeFileSync(path.join(subDir, `sub-${id}.dat`), 'sub fixture\n');
  }
  fs.writeFileSync(path.join(nestedDir, 'needle-z-target.txt'), 'needle fixture\n');
  fs.writeFileSync(path.join(nestedDir, 'normal-a.txt'), 'nested fixture\n');
  fs.writeFileSync(path.join(shareAbs, 'nested', 'l1', 'l2', 'medium-b.md'), '# nested fixture\n');
  fs.writeFileSync(path.join(shareAbs, 'nested', 'top-c.json'), '{"fixture":true}\n');
  fs.writeFileSync(path.join(specialDir, 'small.txt'), Buffer.alloc(SMALL_BYTES, 0x41));
  if (layout.main) {
    const mediaDir = path.join(shareAbs, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    const largePath = path.join(mediaDir, 'allzero-128m.bin');
    const fd = fs.openSync(largePath, 'w');
    fs.ftruncateSync(fd, LARGE_BYTES);
    fs.closeSync(fd);
    const dupeDir = path.join(shareAbs, 'dupe-scan');
    fs.mkdirSync(dupeDir, { recursive: true });
    for (let i = 0; i < 500; i++) {
      fs.writeFileSync(path.join(dupeDir, `unrelated-${String(i).padStart(4, '0')}.mp4`), `not a real video ${i}\n`);
    }
    fs.mkdirSync(path.join(shareAbs, 'Downloads'), { recursive: true });
  }
  const elapsedMs = Math.round(performance.now() - started);
  const summary = {
    files: layout.n,
    share: layout.share,
    data: layout.data,
    rootFiles: layout.n,
    subFiles: layout.n,
    totalFilesIncludingNested: 2 * layout.n + 5 + (layout.main ? 500 : 0),
    emptyDirEntries: 0,
    smallFileBytes: SMALL_BYTES,
    largeFileBytes: layout.main ? LARGE_BYTES : null,
    largeFile: layout.main ? 'media/allzero-128m.bin' : null,
    searchScalehitExpected: Math.ceil(layout.n / 20),
    searchNeedleExpected: 1,
    dupeScanFiles: layout.main ? 500 : 0,
    generationMs: elapsedMs,
  };
  summaries.push(summary);
  console.log(JSON.stringify(summary));
}

fs.writeFileSync(path.join(scratch, 'perf-dataset.json'), JSON.stringify({
  generatedAt: new Date().toISOString(),
  largeFileName: 'media/allzero-128m.bin',
  smallFileName: 'special/small.txt',
  datasets: summaries,
}, null, 2));
