// Shared helpers for the Meridian performance run. Writes only .scratch/perf-*.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import {
  CWD, SCRATCH, round, bench, startServer, stopServer, portOpen, sleep,
} from './perf-lib.mjs';

export { CWD, SCRATCH, round, bench };

export function listenerPid(port) {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$c = Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { [string]$c.OwningProcess }`,
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
    const n = Number(out);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

/**
 * Start our own server on the first free port from the allowed range and verify
 * that the listening socket belongs to the process we spawned. A different
 * agent sharing the machine can transiently occupy a port; waitForHealth alone
 * would otherwise accept that foreign server's response.
 */
export async function startOwnServer({ ports, rootRel, dataRel, logBase, extraArgs = [], env = {}, preferRandom = false }) {
  const order = [...ports];
  if (preferRandom) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  const attempts = [];
  for (const port of order) {
    if (await portOpen(port)) {
      attempts.push({ port, error: 'port already accepting connections before start' });
      continue;
    }
    let srv = null;
    try {
      srv = await startServer({
        port, rootRel, dataRel,
        logRel: `.scratch/${logBase}-p${port}.log`,
        extraArgs, env,
      });
      let owner = null;
      for (let i = 0; i < 12; i++) {
        owner = listenerPid(port);
        if (owner === srv.pid) break;
        await sleep(40);
      }
      if (owner !== srv.pid || srv.proc.exitCode !== null) {
        attempts.push({ port, error: `ownership mismatch owner=${owner} pid=${srv.pid} exit=${srv.proc.exitCode}` });
        await stopServer(srv);
        continue;
      }
      srv.verifiedOwner = true;
      srv.attempts = attempts;
      srv.logRel = `.scratch/${logBase}-p${port}.log`;
      return srv;
    } catch (e) {
      attempts.push({ port, error: String(e?.message || e).slice(0, 300) });
      if (srv) await stopServer(srv);
    }
  }
  const err = new Error(`unable to start own server on allowed ports: ${JSON.stringify(attempts)}`);
  err.attempts = attempts;
  throw err;
}

export function authHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

export function writeRaw(name, data) {
  const file = path.join(SCRATCH, name);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  return file;
}

export function readRaw(name) {
  const file = path.join(SCRATCH, name);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function isoNow() {
  return new Date().toISOString();
}

export function makeSink({ phase, rawName, meta = {} }) {
  const sink = {
    meta: {
      phase,
      rawFile: `.scratch/${rawName}`,
      startedAt: isoNow(),
      node: process.version,
      platform: process.platform,
      ...meta,
    },
    tests: [],
    failures: [],
  };
  writeRaw(rawName, sink);
  return sink;
}

export function saveSink(sink) {
  sink.meta.updatedAt = isoNow();
  writeRaw(sink.meta.rawFile.replace(/^\.scratch\//, ''), sink);
}

function short(value, max = 200) {
  const s = String(value);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

/**
 * Run a list of bench configurations sequentially, persisting after every test.
 * Config keys: id, group, concurrency, samples, warmup, path (HTTP path), method,
 * body, headers, validate, notes, dataset, optional.
 */
export async function runTests({ port, token, tests, sink, label = '' }) {
  for (const cfg of tests) {
    const {
      id, group, dataset, notes = null, optional = false, noAuth = false, ...benchCfg
    } = cfg;
    const headers = noAuth ? { ...(benchCfg.headers || {}) } : authHeaders(token, benchCfg.headers || {});
    const started = isoNow();
    const t0 = performance.now();
    try {
      const result = await bench(port, { ...benchCfg, headers });
      const record = {
        id,
        group: group || label,
        dataset: dataset || null,
        endpoint: benchCfg.path,
        requestMethod: benchCfg.method || 'GET',
        notes,
        ...result,
        name: id,
        startedAt: started,
        measuredAt: isoNow(),
        status: result.errorRate === 0 ? 'OK' : 'ERRORS',
      };
      if (notes) record.notes = notes;
      sink.tests.push(record);
      saveSink(sink);
      const lat = result.latencyMs;
      console.log(
        `${[label, id, dataset, `c=${result.concurrency}`, `n=${result.samples}`].filter(Boolean).join(' | ')}` +
        ` | p50=${lat.p50} p95=${lat.p95} p99=${lat.p99} avg=${lat.avg} ms | rps=${result.rps}` +
        ` | err=${result.errorCount}/${result.samples}${result.errorKinds ? ' ' + short(JSON.stringify(result.errorKinds)) : ''}` +
        ` | wall=${result.wallMs}ms avgB=${result.avgBodyBytes} reuse=${result.reusedSocketRate}`,
      );
    } catch (e) {
      const failure = {
        id, group: group || label, dataset: dataset || null, error: short(e?.stack || e?.message || e, 1200),
        at: isoNow(), durationMs: round(performance.now() - t0, 1),
      };
      sink.failures.push(failure);
      saveSink(sink);
      console.error(`FAILED ${label} | ${id} | ${short(e?.message || e, 300)}`);
      if (!optional) throw e;
    }
  }
}

export function withSamplerInfo(sample) {
  return {
    file: sample.file,
    samples: sample.samples,
    intervalMs: sample.intervalMs,
    peakWorkingSetMB: sample.peakWorkingSetMB,
    peakPrivateMB: sample.peakPrivateMB,
    lastWorkingSetMB: sample.lastWorkingSetMB,
    lastPrivateMB: sample.lastPrivateMB,
    lastCpuSeconds: sample.lastCpuSeconds,
    lastThreads: sample.lastThreads,
    lastHandles: sample.lastHandles,
  };
}

export function addProc(before, after, wallStartMs, wallEndMs) {
  const cpuDelta = after.cpuSeconds - before.cpuSeconds;
  const wallSec = (wallEndMs - wallStartMs) / 1000;
  return {
    before,
    after,
    cpuSecondsDelta: round(cpuDelta, 3),
    wallSeconds: round(wallSec, 3),
    avgCpuPercentOfOneCore: wallSec > 0 ? round((cpuDelta / wallSec) * 100, 1) : null,
  };
}

export function readFailedTests(sink) {
  return (sink.tests || []).filter((t) => t.status !== 'OK').map((t) => ({
    id: t.id, dataset: t.dataset, concurrency: t.concurrency,
    errorCount: t.errorCount, statusCounts: t.statusCounts, errorKinds: t.errorKinds,
  }));
}
