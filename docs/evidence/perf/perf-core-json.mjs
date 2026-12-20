// JSON endpoint matrix on the 5000-file dataset (fresh SQLite database).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CWD, isoNow, makeSink, saveSink, runTests, addProc, readFailedTests, startOwnServer,
} from './perf-common.mjs';
import {
  stopServer, getProcInfo, jsonValidator, expect,
} from './perf-lib.mjs';

const PORTS = [8802, 8803, 8804, 8805, 8806, 8807, 8808, 8809];
const ROOT_REL = '.scratch/perf-share';
const DATA_REL = '.scratch/perf-data';
const token = crypto.randomBytes(24).toString('hex');
const dataset = '5000 files (root 5000 + sub 5000 + fixtures), fresh DB';
const sink = makeSink({
  phase: 'core-json',
  rawName: 'perf-raw-core-json.json',
  meta: {
    portsAllowed: PORTS, root: ROOT_REL, dataDir: DATA_REL, dataset,
    httpClient: 'Node 24 node:http, keep-alive Agent, maxSockets=concurrency, LIFO; full response body read',
    tokenPolicy: 'random 48-hex token per server start, Authorization: Bearer; never recorded',
    latencyDefinition: 'per-request wall time from request start to complete response body received; includes JSON validation in client but not validation time in server',
    rpsDefinition: 'samples / measured wall time (excludes warmup and validation overhead outside timed closure)',
  },
});

const healthJ = jsonValidator((j) => expect(j.status === 'ok' && j.name === 'Meridian', 'health shape'));
const systemJ = jsonValidator((j) => expect(typeof j.version === 'string' && typeof j.shareRootName === 'string' && j.tools && typeof j.parseConcurrency === 'number', 'system shape'));
const overviewJ = jsonValidator((j) => expect(j.counts && Array.isArray(j.weekly) && j.weekly.length === 7 && j.share && Array.isArray(j.recentDownloads), 'overview shape'));
const filesRootJ = jsonValidator((j) => expect(j.path === '' && Array.isArray(j.entries) && j.entries.length === 5007 && j.total === j.entries.length, `root listing shape, entries=${j.entries?.length}`));
const filesSubJ = jsonValidator((j) => expect(j.path === 'sub' && Array.isArray(j.entries) && j.entries.length === 5000 && j.total === 5000, `sub listing shape, entries=${j.entries?.length}`));
const searchHitJ = jsonValidator((j) => expect(Array.isArray(j.items) && j.items.length === 250 && j.total === 250 && j.truncated === false, `search-hit shape, items=${j.items?.length}, total=${j.total}, truncated=${j.truncated}`));
const searchNeedleJ = jsonValidator((j) => expect(Array.isArray(j.items) && j.items.length === 1 && j.total === 1 && j.items[0].name === 'needle-z-target.txt' && j.truncated === false, `search-needle shape, items=${j.items?.length}, truncated=${j.truncated}`));
const searchDefaultJ = jsonValidator((j) => expect(Array.isArray(j.items) && j.items.length === 100 && j.total === 100 && j.truncated === true, `search-default shape, items=${j.items?.length}, truncated=${j.truncated}`));
const facetsJ = jsonValidator((j) => expect(Array.isArray(j.tags) && Array.isArray(j.authors), 'facets shape'));
const parseJ = jsonValidator((j) => expect(Array.isArray(j.items) && j.counts && typeof j.counts.parsing === 'number', 'parse-items shape'));
const downloadsJ = jsonValidator((j) => expect(Array.isArray(j.items), 'downloads shape'));
const historyJ = jsonValidator((j) => expect(Array.isArray(j.items) && typeof j.total === 'number' && j.items.length <= 200, 'history shape'));
const libraryJ = jsonValidator((j) => expect(Array.isArray(j.items) && j.items.length <= 24 && typeof j.total === 'number' && Array.isArray(j.uploaders) && Array.isArray(j.extractors), 'library shape'));

const tests = [];
const add = (o) => tests.push({ dataset, ...o });

// Health: no auth header; health works without token by design.
for (const c of [1, 8, 32, 50]) add({
  id: 'health', group: 'basic', path: '/api/health', concurrency: c, samples: 300,
  warmup: Math.max(20, c), validate: healthJ, noAuth: true,
  notes: 'unauthenticated /api/health (no Authorization header)',
});
for (const c of [1, 8, 10]) add({
  id: 'system', group: 'basic', path: '/api/system', concurrency: c, samples: 150,
  warmup: 15, validate: systemJ,
});
for (const c of [1, 8, 10, 32]) add({
  id: 'overview', group: 'basic', path: '/api/overview', concurrency: c,
  samples: c === 32 ? 150 : 120, warmup: Math.max(12, Math.min(c, 20)), validate: overviewJ,
  notes: 'aggregate counts + recent downloads + recent ready + weekly activity',
});

for (const c of [1, 8, 10, 32, 50]) add({
  id: 'files-root', group: 'files', path: '/api/files?path=', concurrency: c,
  samples: 120, warmup: Math.max(12, Math.min(c, 20)), validate: filesRootJ,
  notes: '5000 root files + 7 directories; default sort name-asc; each request canonicalizes dir, stats entries and runs load_enrichment',
});
for (const c of [1, 8, 10]) add({
  id: 'files-sub', group: 'files', path: '/api/files?path=sub', concurrency: c,
  samples: 100, warmup: Math.max(10, c), validate: filesSubJ,
  notes: 'subdirectory with 5000 files',
});

for (const c of [1, 8, 10, 32, 50]) add({
  id: 'search-hit-250', group: 'search',
  path: '/api/files/search?q=scalehit&limit=300', concurrency: c,
  samples: 100, warmup: Math.max(10, Math.min(c, 20)), validate: searchHitJ,
  notes: 'BFS filesystem search, case-insensitive q=scalehit, limit=300 returns 250 hits (25/100/250 for 500/2000/5000 scale)',
});
for (const c of [1, 8, 10, 32]) add({
  id: 'search-needle-1', group: 'search',
  path: '/api/files/search?q=needle&limit=100', concurrency: c,
  samples: 100, warmup: Math.max(10, Math.min(c, 20)), validate: searchNeedleJ,
  notes: 'one hit nested/l1/l2/l3/needle-z-target.txt; BFS scans root then subdirs until hit',
});
for (const c of [1, 10]) add({
  id: 'search-hit-default-limit', group: 'search',
  path: '/api/files/search?q=scalehit', concurrency: c,
  samples: 100, warmup: 10, validate: searchDefaultJ,
  notes: 'default limit=100: 100 of 250 hits, truncated=true',
});

for (const c of [1, 8, 10, 32, 50]) add({
  id: 'facets-empty', group: 'files', path: '/api/files/facets', concurrency: c,
  samples: 150, warmup: Math.max(15, Math.min(c, 20)), validate: facetsJ,
  notes: 'fresh DB has 0 tags and 0 videos; seeded-data facets are in the scale batch',
});

for (const c of [1, 8, 10]) add({
  id: 'parse-items', group: 'queue', path: '/api/parse-items', concurrency: c,
  samples: 150, warmup: Math.max(15, c), validate: parseJ,
  notes: 'empty current parse queue in fresh DB',
});
for (const c of [1, 8, 10]) add({
  id: 'downloads', group: 'queue', path: '/api/downloads', concurrency: c,
  samples: 150, warmup: Math.max(15, c), validate: downloadsJ,
  notes: 'empty active download queue in fresh DB',
});
for (const c of [1, 8, 10]) add({
  id: 'history-downloads-200', group: 'history', path: '/api/history/downloads?limit=200', concurrency: c,
  samples: 150, warmup: Math.max(15, c), validate: historyJ,
  notes: 'fresh DB: 0 history rows; populated history at 100/400/1000 rows is in scale batch',
});
for (const c of [1, 8, 10]) add({
  id: 'library-24', group: 'library', path: '/api/library?limit=24', concurrency: c,
  samples: 150, warmup: Math.max(15, c), validate: libraryJ,
  notes: 'fresh DB: 0 videos; populated library at 500/2000/5000 videos is in scale batch',
});

let srv = null;
const t0 = Date.now();
try {
  fs.rmSync(path.join(CWD, DATA_REL), { recursive: true, force: true });
  srv = await startOwnServer({
    ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL, logBase: 'perf-server-core-json',
    extraArgs: ['--token', token],
  });
  const PORT = srv.port;
  sink.meta.server = { pid: srv.pid, port: PORT, verifiedOwner: srv.verifiedOwner, log: srv.logRel, readyMs: srv.readyMs, wallReadyMs: srv.wallReadyMs, health: srv.health };
  saveSink(sink);
  const health = await fetch(`http://127.0.0.1:${PORT}/api/health`).then((r) => r.json());
  sink.meta.health = health;
  const before = getProcInfo(srv.pid);
  const wallStart = Date.now();
  await runTests({ port: PORT, token, tests, sink, label: 'core-json' });
  const after = getProcInfo(srv.pid);
  sink.process = addProc(before, after, wallStart, Date.now());
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('FAILED_TESTS ' + JSON.stringify(readFailedTests(sink)));
  console.log('PROCESS ' + JSON.stringify({ before: { ws: before.workingSetMB, priv: before.privateMB, cpu: before.cpuSeconds }, after: { ws: after.workingSetMB, priv: after.privateMB, peakWs: after.peakWorkingSetMB, cpu: after.cpuSeconds }, cpuPct: sink.process.avgCpuPercentOfOneCore }));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1500), at: isoNow() });
  saveSink(sink);
  throw e;
} finally {
  if (srv) {
    const stopped = await stopServer(srv);
    sink.stop = stopped;
    saveSink(sink);
    console.log(`STOP ${JSON.stringify(stopped)} elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}
