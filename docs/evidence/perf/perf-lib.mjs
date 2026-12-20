import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export const CWD = process.cwd();
export const SCRATCH = path.join(CWD, '.scratch');
export const SERVER_EXE = path.join(CWD, 'target', 'release', 'meridian-server.exe');
export const FAKE_YTDLP = path.join(CWD, 'target', 'debug', 'meridian-fake-ytdlp.exe');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function round(v, digits = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

export function quantile(sorted, p) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const w = pos - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * w;
}

export function summarizeLatencies(latencies) {
  if (!latencies.length) return { count: 0, min: null, avg: null, p50: null, p95: null, p99: null, max: null };
  const s = [...latencies].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length,
    min: round(s[0]),
    avg: round(sum / s.length),
    p50: round(quantile(s, 0.5)),
    p95: round(quantile(s, 0.95)),
    p99: round(quantile(s, 0.99)),
    max: round(s[s.length - 1]),
  };
}

export async function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(250);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.once('timeout', () => done(false));
  });
}

export async function httpJson(port, reqPath, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const init = { method, signal: AbortSignal.timeout(timeoutMs), headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) };
}

export async function httpOk(port, reqPath, opts = {}) {
  const r = await httpJson(port, reqPath, opts);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`${opts.method || 'GET'} ${reqPath} -> ${r.status} ${r.text.slice(0, 500)}`);
  }
  return r.json;
}

export async function waitForHealth(port, proc, timeoutMs = 30000) {
  const started = performance.now();
  let lastErr = null;
  while (performance.now() - started < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`server exited early with code ${proc.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(700) });
      if (res.ok) {
        const json = await res.json();
        if (json.status === 'ok') return { readyMs: performance.now() - started, health: json };
      }
    } catch (e) { lastErr = e; }
    await sleep(5);
  }
  throw new Error(`health timeout after ${timeoutMs}ms: ${lastErr}`);
}

export async function startServer({ port, rootRel, dataRel, logRel, env = {}, extraArgs = [] }) {
  const logPath = path.join(CWD, logRel);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'w');
  const args = [
    '--root', path.join(CWD, rootRel),
    '--data-dir', path.join(CWD, dataRel),
    '--port', String(port),
    '--host', '127.0.0.1',
    '--yt-dlp', FAKE_YTDLP,
    ...extraArgs,
  ];
  const t0 = performance.now();
  const proc = spawn(SERVER_EXE, args, {
    cwd: CWD,
    env: { ...process.env, ...env },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  fs.closeSync(fd);
  const srv = { proc, pid: proc.pid, port, logRel, spawnAt: Date.now() };
  try {
    const ready = await waitForHealth(port, proc, 40000);
    srv.readyMs = round(ready.readyMs, 2);
    srv.wallReadyMs = round(performance.now() - t0, 2);
    srv.health = ready.health;
    srv.exited = false;
    proc.once('exit', () => { srv.exited = true; });
    return srv;
  } catch (e) {
    await stopServer(srv);
    throw e;
  }
}

export async function stopServer(srv) {
  if (!srv || !srv.proc) return { stopped: true, wasRunning: false };
  const { proc, pid, port } = srv;
  const wasRunning = proc.exitCode === null;
  if (wasRunning) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
    } catch {}
  }
  const waitStart = Date.now();
  while (proc.exitCode === null && Date.now() - waitStart < 5000) await sleep(25);
  const exited = proc.exitCode !== null;
  let released = false;
  for (let i = 0; i < 100; i++) {
    if (!(await portOpen(port))) { released = true; break; }
    await sleep(40);
  }
  return { stopped: exited && released, wasRunning, exitCode: proc.exitCode, portReleased: released, pid };
}

export function getProcInfo(pid) {
  const cmd = [
    `$p = Get-Process -Id ${Number(pid)} -ErrorAction Stop;`,
    `[pscustomobject]@{ timestamp=(Get-Date).ToUniversalTime().ToString('o'); workingSetBytes=$p.WorkingSet64; privateBytes=$p.PrivateMemorySize64; peakWorkingSetBytes=$p.PeakWorkingSet64; peakPrivateBytes=$p.PeakPagedMemorySize64; cpuSeconds=$p.CPU; threads=$p.Threads.Count; handles=$p.HandleCount } | ConvertTo-Json -Compress`,
  ].join(' ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  }).trim();
  const obj = JSON.parse(out);
  return {
    ...obj,
    workingSetMB: round(obj.workingSetBytes / 1048576, 1),
    privateMB: round(obj.privateBytes / 1048576, 1),
    peakWorkingSetMB: round(obj.peakWorkingSetBytes / 1048576, 1),
    peakPrivateMB: round(obj.peakPrivateBytes / 1048576, 1),
  };
}

export async function startSampler(pid, outName, intervalMs = 150) {
  const outFile = path.join(SCRATCH, outName);
  const script = path.join(SCRATCH, 'perf-sampler.ps1');
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-TargetPid', String(pid), '-IntervalMs', String(intervalMs), '-OutFile', outFile,
  ], { stdio: 'ignore', windowsHide: true });
  await sleep(450);
  return {
    child, outFile,
    async stop() {
      if (child.exitCode === null) {
        try { child.kill(); } catch {}
        const started = Date.now();
        while (child.exitCode === null && Date.now() - started < 2000) await sleep(20);
      }
      let csv = '';
      try { csv = fs.readFileSync(outFile, 'utf8'); } catch {}
      const lines = csv.trim().split(/\r?\n/).slice(1).map((line) => line.split(',').map(Number)).filter((a) => a.length === 6 && a.every(Number.isFinite));
      const max = (idx) => lines.length ? Math.max(...lines.map((l) => l[idx])) : null;
      const last = lines.length ? lines[lines.length - 1] : null;
      return {
        file: path.relative(CWD, outFile).replaceAll('\\', '/'),
        samples: lines.length,
        intervalMs,
        peakWorkingSetMB: max(1) === null ? null : round(max(1) / 1048576, 1),
        peakPrivateMB: max(2) === null ? null : round(max(2) / 1048576, 1),
        lastWorkingSetMB: last ? round(last[1] / 1048576, 1) : null,
        lastPrivateMB: last ? round(last[2] / 1048576, 1) : null,
        lastCpuSeconds: last ? last[3] : null,
        lastThreads: last ? last[4] : null,
        lastHandles: last ? last[5] : null,
      };
    },
  };
}

function rawRequest(port, { path: reqPath, method = 'GET', headers = {}, payload = null, agent, timeoutMs = 60000 }) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(value);
    };
    const req = http.request({
      host: '127.0.0.1', port, path: reqPath, method, headers, agent,
    }, (res) => {
      const reused = req.reusedSocket === true;
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => { chunks.push(chunk); size += chunk.length; });
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        finish({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks, size),
          bytes: size,
          ms,
          reused,
        });
      });
      res.on('error', (e) => finish({
        status: 0, headers: {}, body: Buffer.alloc(0), bytes: 0,
        ms: Number(process.hrtime.bigint() - t0) / 1e6, reused, networkError: String(e.message || e),
      }));
    });
    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`request timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('error', (e) => finish({
      status: 0, headers: {}, body: Buffer.alloc(0), bytes: 0,
      ms: Number(process.hrtime.bigint() - t0) / 1e6, reused: false, networkError: String(e.message || e),
    }));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Concurrency benchmark using Node 24 core node:http with a keep-alive Agent
 * (maxSockets = concurrency). Latency is measured until the complete body is read.
 */
export async function bench(port, config) {
  const {
    name, path: reqPath, method = 'GET', body, concurrency, samples,
    warmup = Math.max(8, concurrency), validate, timeoutMs = 60000, notes = null,
    headers: extraHeaders = {},
  } = config;
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { Accept: '*/*', Connection: 'keep-alive', ...extraHeaders };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(payload.length);
  }
  const agent = new http.Agent({
    keepAlive: true, keepAliveMsecs: 30000, maxSockets: concurrency, maxFreeSockets: concurrency,
    scheduling: 'lifo',
  });
  const execute = async () => {
    const r = await rawRequest(port, { path: reqPath, method, headers, payload, agent, timeoutMs });
    let error = r.networkError || null;
    if (!error) {
      try {
        if (validate) {
          validate({ status: r.status, headers: r.headers, body: r.body, bytes: r.bytes });
        } else if (r.status < 200 || r.status >= 300) {
          throw new Error(`unexpected HTTP ${r.status}: ${r.body.toString('utf8').slice(0, 160)}`);
        }
      } catch (e) { error = String(e.message || e).slice(0, 300); }
    }
    return { ...r, error };
  };
  let warmupDone = 0;
  try {
    // Warm each worker path (creates all pooled connections) before timing.
    const warmWorkers = Math.min(concurrency, warmup);
    await Promise.all(Array.from({ length: warmWorkers }, async () => {
      while (true) {
        const idx = warmupDone++;
        if (idx >= warmup) break;
        await execute();
      }
    }));
    const results = new Array(samples);
    let next = 0;
    const wallStart = performance.now();
    await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, async () => {
      while (true) {
        const idx = next++;
        if (idx >= samples) break;
        results[idx] = await execute();
      }
    }));
    const wallMs = performance.now() - wallStart;
    const latencies = results.filter((r) => !r.error && r.ms > 0).map((r) => r.ms);
    const errors = results.filter((r) => r.error);
    const statusCounts = {};
    for (const r of results) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    const errorKinds = {};
    for (const e of errors) errorKinds[e.error] = (errorKinds[e.error] || 0) + 1;
    const stats = summarizeLatencies(latencies);
    const totalBytes = results.reduce((sum, r) => sum + (r.error ? 0 : r.bytes), 0);
    const reused = results.filter((r) => r.reused && !r.error).length;
    return {
      name, method, path: reqPath, concurrency, samples, warmup,
      wallMs: round(wallMs),
      rps: round(samples / (wallMs / 1000), 2),
      errorRate: round(errors.length / samples, 5),
      errorCount: errors.length,
      okCount: results.length - errors.length,
      statusCounts,
      errorKinds: Object.keys(errorKinds).length ? errorKinds : null,
      latencyMs: stats,
      bytesTotal: totalBytes,
      avgBodyBytes: round(totalBytes / Math.max(1, results.length - errors.length), 1),
      reusedSocketCount: reused,
      reusedSocketRate: round(reused / Math.max(1, results.length - errors.length), 4),
      notes,
    };
  } finally {
    agent.destroy();
  }
}

export function jsonValidator(check) {
  return ({ status, body }) => {
    if (status !== 200) throw new Error(`expected 200, got ${status}: ${body.toString('utf8').slice(0, 180)}`);
    let json;
    try { json = JSON.parse(body.toString('utf8')); }
    catch (e) { throw new Error(`invalid JSON: ${e.message}`); }
    if (check) check(json);
  };
}

export function expect(cond, message) {
  if (!cond) throw new Error(message);
}

export function writeJson(fileName, data) {
  const file = path.join(SCRATCH, fileName);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  return file;
}
