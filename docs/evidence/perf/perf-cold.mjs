// Cold start (fresh DB) and warm restart measurements.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CWD, round, makeSink, saveSink, writeRaw, isoNow, startOwnServer } from './perf-common.mjs';
import { stopServer, getProcInfo, sleep } from './perf-lib.mjs';

const PORTS = [8802, 8809, 8808, 8807, 8806, 8805, 8804, 8803];
const ROOT_REL = '.scratch/perf-share';
const DATA_REL = '.scratch/perf-data';
const dataAbs = path.join(CWD, DATA_REL);
const token = crypto.randomBytes(24).toString('hex');
const sink = makeSink({
  phase: 'cold-start',
  rawName: 'perf-raw-cold.json',
  meta: { portsAllowed: PORTS, dataset: ROOT_REL, dataDir: DATA_REL, method: 'spawn release exe, poll /api/health every 5ms', tokenPolicy: 'random per run, not recorded' },
});

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return { count: s.length, min: round(s[0], 2), mean: round(sum / s.length, 2), median: round(s[Math.floor(s.length / 2)], 2), max: round(s[s.length - 1], 2) };
}

async function oneRun(kind, index) {
  if (kind === 'fresh') fs.rmSync(dataAbs, { recursive: true, force: true });
  let srv = null;
  try {
    srv = await startOwnServer({
      ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL,
      logBase: `perf-server-cold-${kind}-${index}`,
      extraArgs: ['--token', token],
    });
    // Capture post-health process state immediately (sampler-free get-process snapshot).
    await sleep(20);
    const proc = getProcInfo(srv.pid);
    const sysRes = await fetch(`http://127.0.0.1:${srv.port}/api/system`, { headers: { Authorization: `Bearer ${token}` } });
    const system = await sysRes.json();
    const health = await (await fetch(`http://127.0.0.1:${srv.port}/api/health`)).json();
    const rec = {
      kind, index, port: srv.port, readyMs: srv.readyMs, wallReadyMs: srv.wallReadyMs,
      health, tools: { ytDlp: system.tools?.ytDlp?.available, ffmpeg: system.tools?.ffmpeg?.available, ffprobe: system.tools?.ffprobe?.available },
      processes: proc,
      dbFilesAtReady: fs.readdirSync(dataAbs).filter((n) => !n.endsWith('-shm')).map((n) => ({ name: n, bytes: fs.statSync(path.join(dataAbs, n)).size })),
      at: isoNow(),
    };
    sink.tests.push(rec);
    saveSink(sink);
    console.log(`${kind}#${index} wallReady=${rec.wallReadyMs}ms ready=${rec.readyMs}ms ws=${proc.workingSetMB}MB private=${proc.privateMB}MB cpu=${proc.cpuSeconds}s threads=${proc.threads}`);
    return rec;
  } finally {
    if (srv) {
      const stopped = await stopServer(srv);
      if (!stopped.stopped) console.error(`WARN cold stop failed: ${JSON.stringify(stopped)}`);
    }
  }
}

try {
  for (let i = 1; i <= 7; i++) await oneRun('fresh', i);
  for (let i = 1; i <= 4; i++) await oneRun('warm', i);
  const fresh = sink.tests.filter((t) => t.kind === 'fresh');
  const warm = sink.tests.filter((t) => t.kind === 'warm');
  sink.summary = {
    freshDB: {
      wallReadyMs: stats(fresh.map((t) => t.wallReadyMs)),
      readyMs: stats(fresh.map((t) => t.readyMs)),
      workingSetMB: stats(fresh.map((t) => t.processes.workingSetMB)),
      privateMB: stats(fresh.map((t) => t.processes.privateMB)),
      cpuAtReadySeconds: stats(fresh.map((t) => t.processes.cpuSeconds)),
    },
    warmRestart: {
      wallReadyMs: stats(warm.map((t) => t.wallReadyMs)),
      readyMs: stats(warm.map((t) => t.readyMs)),
      workingSetMB: stats(warm.map((t) => t.processes.workingSetMB)),
      privateMB: stats(warm.map((t) => t.processes.privateMB)),
      cpuAtReadySeconds: stats(warm.map((t) => t.processes.cpuSeconds)),
    },
  };
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('SUMMARY ' + JSON.stringify(sink.summary));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1200), at: isoNow() });
  saveSink(sink);
  throw e;
}
