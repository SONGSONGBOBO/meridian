// Raw file streaming: small file, full 128 MiB file, and concurrent 1 MiB Range requests.
import crypto from 'node:crypto';
import {
  isoNow, makeSink, saveSink, runTests, addProc, readFailedTests, withSamplerInfo, round, startOwnServer,
} from './perf-common.mjs';
import {
  stopServer, getProcInfo, jsonValidator, expect, startSampler,
} from './perf-lib.mjs';

const PORTS = [8802, 8803, 8804, 8805, 8806, 8807, 8808, 8809];
const ROOT_REL = '.scratch/perf-share';
const DATA_REL = '.scratch/perf-data';
const token = crypto.randomBytes(24).toString('hex');
const dataset = '5000-file share, 128MiB large file, 1024B small file';
const sink = makeSink({
  phase: 'core-raw',
  rawName: 'perf-raw-core-raw.json',
  meta: {
    portsAllowed: PORTS, root: ROOT_REL, dataDir: DATA_REL, dataset,
    largeFile: { path: 'media/allzero-128m.bin', bytes: 134217728, allocated: 'ftruncate (zero-filled sparse/valid reads)' },
    smallFile: { path: 'special/small.txt', bytes: 1024 },
    range: 'bytes=67108864-68157439 (1 MiB starting at 64 MiB)',
    largeFullSamples: 6, largeFullWarmup: 2,
    sampler: 'Get-Process every 100ms via .scratch/perf-sampler.ps1',
    httpClient: 'Node 24 node:http keep-alive Agent; full response body buffered/read before completion; throughput includes headers',
    tokenPolicy: 'random per server start, Authorization Bearer; never recorded',
  },
});

const smallJ = ({ status, headers, bytes, body }) => {
  expect(status === 200, `small expected 200 got ${status}`);
  expect(bytes === 1024, `small expected 1024 bytes got ${bytes}`);
  expect(headers['accept-ranges'] === 'bytes', 'small missing accept-ranges');
  expect(String(headers['content-type'] || '').startsWith('text/plain'), `small content-type ${headers['content-type']}`);
  expect(headers['content-length'] === '1024', `small content-length ${headers['content-length']}`);
  expect(body[0] === 0x41 && body[1023] === 0x41, 'small payload pattern mismatch');
};
const largeBytes = 134217728;
const largeJ = ({ status, headers, bytes, body }) => {
  expect(status === 200, `large expected 200 got ${status}`);
  expect(bytes === largeBytes, `large expected ${largeBytes} bytes got ${bytes}`);
  expect(headers['accept-ranges'] === 'bytes', 'large missing accept-ranges');
  expect(headers['content-length'] === String(largeBytes), `large content-length ${headers['content-length']}`);
  expect(!headers['content-range'], 'large full response must not carry content-range');
  expect(body[0] === 0 && body[body.length - 1] === 0, 'large payload is not zero-filled');
};
const rangeStart = 67108864;
const rangeEnd = 68157439;
const rangeLen = rangeEnd - rangeStart + 1;
const rangeJ = ({ status, headers, bytes, body }) => {
  expect(status === 206, `range expected 206 got ${status}`);
  expect(bytes === rangeLen, `range expected ${rangeLen} bytes got ${bytes}`);
  expect(headers['content-range'] === `bytes ${rangeStart}-${rangeEnd}/${largeBytes}`, `range content-range ${headers['content-range']}`);
  expect(headers['content-length'] === String(rangeLen), `range content-length ${headers['content-length']}`);
  expect(headers['accept-ranges'] === 'bytes', 'range missing accept-ranges');
  expect(body[0] === 0 && body[body.length - 1] === 0, 'range payload is not zero-filled');
};

const tests = [];
const add = (o) => tests.push({ dataset, ...o });
for (const c of [1, 8, 10, 32]) add({
  id: 'raw-small-1KiB', group: 'raw', path: '/api/files/raw?path=special%2Fsmall.txt',
  concurrency: c, samples: c === 32 ? 100 : 120, warmup: Math.max(12, Math.min(c, 20)), validate: smallJ,
  notes: 'GET raw small 1024-byte text file, inline text/plain',
});
for (const c of [1, 2]) add({
  id: 'raw-large-full-128MiB', group: 'raw-large', path: '/api/files/raw?path=media%2Fallzero-128m.bin',
  concurrency: c, samples: 6, warmup: 2, validate: largeJ, timeoutMs: 120000,
  notes: 'full 134217728-byte response; sustained MB/s = total bytes / wall time; only 6 samples due to 128MiB body',
});
for (const c of [1, 8, 16]) add({
  id: 'raw-range-1MiB', group: 'raw-range', path: '/api/files/raw?path=media%2Fallzero-128m.bin',
  headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
  concurrency: c, samples: c === 16 ? 160 : 120, warmup: c === 1 ? 5 : 16, validate: rangeJ, timeoutMs: 60000,
  notes: 'Range bytes=67108864-68157439, 1MiB at 64MiB offset; concurrent Range streams',
});

let srv = null;
let sampler = null;
const wallStartDate = Date.now();
try {
  srv = await startOwnServer({
    ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL, logBase: 'perf-server-core-raw',
    extraArgs: ['--token', token],
  });
  const PORT = srv.port;
  sink.meta.server = { pid: srv.pid, port: PORT, verifiedOwner: srv.verifiedOwner, log: srv.logRel, readyMs: srv.readyMs, wallReadyMs: srv.wallReadyMs, health: srv.health };
  saveSink(sink);
  const before = getProcInfo(srv.pid);
  sampler = await startSampler(srv.pid, 'perf-mem-core-raw.csv', 100);
  const wallStart = Date.now();
  await runTests({ port: PORT, token, tests, sink, label: 'core-raw' });
  const wallEnd = Date.now();
  const after = getProcInfo(srv.pid);
  const sampleResult = await sampler.stop();
  sampler = null;
  sink.sampler = withSamplerInfo(sampleResult);
  sink.process = addProc(before, after, wallStart, wallEnd);
  for (const t of sink.tests) {
    if (t.bytesTotal && t.wallMs) {
      t.throughputMiBps = round(t.bytesTotal / (t.wallMs / 1000) / 1048576, 1);
      t.throughputMBpsDecimal = round(t.bytesTotal / (t.wallMs / 1000) / 1e6, 1);
    }
  }
  for (const t of sink.tests) {
    if (t.group === 'raw-large' || t.group === 'raw-range') {
      console.log(`THROUGHPUT ${t.id} c=${t.concurrency} avgB=${t.avgBodyBytes} wall=${t.wallMs}ms -> ${t.throughputMiBps} MiB/s (${t.throughputMBpsDecimal} MB/s decimal), bytesTotal=${t.bytesTotal}`);
    }
  }
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('FAILED_TESTS ' + JSON.stringify(readFailedTests(sink)));
  console.log('SAMPLER ' + JSON.stringify(sink.sampler));
  console.log('PROCESS ' + JSON.stringify({ before: { ws: before.workingSetMB, priv: before.privateMB, cpu: before.cpuSeconds }, after: { ws: after.workingSetMB, priv: after.privateMB, peakWs: after.peakWorkingSetMB, peakPriv: after.peakPrivateMB, cpu: after.cpuSeconds }, cpuPct: sink.process.avgCpuPercentOfOneCore }));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1500), at: isoNow() });
  saveSink(sink);
  throw e;
} finally {
  if (sampler) {
    try {
      const s = await sampler.stop();
      sink.samplerPartial = withSamplerInfo(s);
      saveSink(sink);
    } catch {}
  }
  if (srv) {
    const stopped = await stopServer(srv);
    sink.stop = stopped;
    saveSink(sink);
    console.log(`STOP ${JSON.stringify(stopped)} elapsed=${((Date.now() - wallStartDate) / 1000).toFixed(1)}s`);
  }
}
