// Merge sanitized raw phase files into docs/PERFORMANCE-RAW.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CWD, SCRATCH, isoNow } from './perf-common.mjs';

const names = [
  'perf-raw-env.json', 'perf-raw-frontend.json', 'perf-raw-http-probe.json', 'perf-raw-cold.json',
  'perf-raw-core-json.json', 'perf-raw-core-raw.json', 'perf-raw-writes.json',
  'perf-raw-scale-500.json', 'perf-raw-scale-2000.json', 'perf-raw-scale-5000.json',
];
const loaded = {};
for (const n of names) {
  const f = path.join(SCRATCH, n);
  loaded[n] = JSON.parse(fs.readFileSync(f, 'utf8'));
}
const s = (n) => loaded[`perf-raw-${n}.json`];
const totals = {};
for (const n of ['core-json', 'core-raw', 'writes', 'scale-500', 'scale-2000', 'scale-5000']) {
  const d = s(n);
  totals[n] = {
    tests: d.tests.length,
    samples: d.tests.reduce((a, t) => a + t.samples, 0),
    warmupRequests: d.tests.reduce((a, t) => a + (t.warmup || 0), 0),
    errorCount: d.tests.reduce((a, t) => a + (t.errorCount || 0), 0),
    bytesTotal: d.tests.reduce((a, t) => a + (t.bytesTotal || 0), 0),
    failures: (d.failures || []).length,
  };
}

const merged = {
  schema: 'meridian-performance-raw/v1',
  generatedAt: isoNow(),
  description: 'Raw benchmark results for the Meridian performance report. All latencies are milliseconds measured by the Node keep-alive client until the full response body was received. Tokens were random per server start, used as Authorization: Bearer, and are not stored in this file.',
  sanitization: {
    tokensStored: false,
    absoluteWorkspacePathsStored: false,
    pathsUseRelativeWorkspaceOrScratchNames: true,
    tokens: 'random 24-byte hex per server process; never included in raw files',
  },
  environment: s('env'),
  frontend: s('frontend'),
  httpProbe: s('http-probe'),
  coldStart: s('cold'),
  coreJson: s('core-json'),
  coreRaw: s('core-raw'),
  writesQueueSse: s('writes'),
  scale: {
    500: s('scale-500'),
    2000: s('scale-2000'),
    5000: s('scale-5000'),
  },
  totals,
  sourceRawFiles: names.map((n) => `.scratch/${n}`),
  commandsDocumentedInReport: [
    'node .scratch/perf-env.mjs',
    'node .scratch/perf-frontend.mjs',
    'node .scratch/perf-http-probe.mjs',
    'node .scratch/perf-cold.mjs',
    'node .scratch/perf-core-json.mjs',
    'node .scratch/perf-core-raw.mjs',
    'node .scratch/perf-writes.mjs',
    'node .scratch/perf-scale.mjs 500',
    'node .scratch/perf-scale.mjs 2000',
    'node .scratch/perf-scale.mjs 5000',
  ],
  caveats: [
    'Single Windows 11 host with a single Node 24 client process; loopback only; shared machine had unrelated background processes.',
    'OS/filesystem cache warm for most tests; no cache dropping was performed.',
    'Synthetic fixtures: 128MiB zero-filled sparse/allocated file, 1024B text file, generated directory trees, fake yt-dlp with a 700ms delay.',
    'Scale datasets seed tags/videos/download_history via direct node:sqlite INSERT statements, not via product APIs.',
    'Writes concurrency tests deliberately reused a small pool of 5000 root files with rotating indices; dynamic tag names are unique per request.',
    'HTTP 500 responses from SQLite lock contention are counted as errors and kept in raw results; they were not retried.',
  ],
};
const out = path.join(CWD, 'docs', 'PERFORMANCE-RAW.json');
fs.writeFileSync(out, JSON.stringify(merged, null, 2));
const digest = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
console.log(JSON.stringify({ out: 'docs/PERFORMANCE-RAW.json', bytes: fs.statSync(out).size, sha256: digest, totals }, null, 2));
