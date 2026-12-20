'use strict';
// QA-only helpers. Nothing here is imported by the product.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRATCH = path.join(ROOT, '.scratch');
const QA = (...parts) => path.join(SCRATCH, ...parts);
const SERVER_EXE = path.join(ROOT, 'target', 'release', 'meridian-server.exe');
const FAKE_EXE = path.join(ROOT, 'target', 'debug', 'meridian-fake-ytdlp.exe');
const REAL_YTDLP = path.join(ROOT, 'resources', 'bin', 'yt-dlp.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rel(p) {
  return path.relative(ROOT, p).replaceAll('\\', '/');
}

function resetDir(dir) {
  const resolved = path.resolve(dir);
  if (!resolved.toLowerCase().startsWith(path.join(SCRATCH, 'qa-').toLowerCase())) {
    throw new Error('refusing to reset non-QA directory: ' + resolved);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeHttp(base, defaultToken) {
  async function request(method, p, opts = {}) {
    const { body, headers = {}, token = defaultToken, auth = 'bearer', rawBody } = opts;
    const h = { ...headers };
    if (token !== undefined && token !== null) {
      if (auth === 'bearer') h.authorization = 'Bearer ' + token;
      else if (auth === 'x') h['x-meridian-token'] = token;
      else if (auth === 'query') {
        // caller puts the token in the path; do not add a header
      }
    }
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) {
        h['content-type'] = 'application/json';
      }
    }
    let res;
    try {
      res = await fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
    } catch (e) {
      return { status: 0, error: String(e), headers: new Headers(), data: null, text: '' };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, buf, text, data };
  }
  return {
    get: (p, o) => request('GET', p, o),
    post: (p, body, o = {}) => request('POST', p, o.bodyRaw !== undefined || o.rawBody !== undefined ? o : { ...o, body }),
    patch: (p, body, o = {}) => request('PATCH', p, { ...o, body }),
    delete: (p, o) => request('DELETE', p, o),
    raw: (method, p, o) => request(method, p, o),
  };
}

function q(obj) {
  return encodeURIComponent(obj);
}

async function waitFor(fn, { timeout = 20000, interval = 120, desc = 'condition' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`waitFor timeout (${timeout}ms): ${desc}; last=${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

function portListening(port) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Measure-Object).Count`], { encoding: 'utf8', windowsHide: true });
  const n = Number(String(r.stdout || '').trim());
  return n > 0;
}

async function startServer({ name, port, share, dataDir, token, extraArgs = [], env = {}, exe = SERVER_EXE, ytDlp = FAKE_EXE, parseConcurrency = 1, timeoutMs = 25000 }) {
  fs.mkdirSync(QA('qa-logs'), { recursive: true });
  const logFile = QA('qa-logs', `${name}.log`);
  const out = fs.openSync(logFile, 'w');
  const args = [
    '--root', path.resolve(share), '--data-dir', path.resolve(dataDir),
    '--port', String(port), '--host', '127.0.0.1',
    '--yt-dlp', path.resolve(ytDlp), '--parse-concurrency', String(parseConcurrency),
  ];
  if (token) args.push('--token', token);
  args.push(...extraArgs);
  const child = spawn(exe, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', out, out], windowsHide: true });
  let exited = false;
  let exitInfo = null;
  child.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  let healthy = false;
  let foreign = null;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) {
        // Verify this is OUR process (another QA/perf job may race for the same port).
        await sleep(60);
        if (exited) break;
        const sys = await fetch(base + '/api/system', { headers: token ? { authorization: 'Bearer ' + token } : {} });
        if (sys.ok) {
          const d = await sys.json();
          if (path.resolve(String(d.shareRoot || '')) === path.resolve(share) && path.resolve(String(d.dataDir || '')) === path.resolve(dataDir)) { healthy = true; break; }
          foreign = `foreign server answered: share=${d.shareRoot} data=${d.dataDir}`;
        } else {
          foreign = `system probe status=${sys.status} (likely another server on port ${port})`;
        }
      }
    } catch { /* not yet */ }
    await sleep(120);
  }
  if (!healthy) {
    try { child.kill(); } catch {}
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    throw new Error(`server ${name} failed to start on ${port}; exited=${exited} ${JSON.stringify(exitInfo)} foreign=${foreign} log=${rel(logFile)}\n${log.slice(-1500)}`);
  }
  return {
    name, port, base, child, logFile, share: path.resolve(share), dataDir: path.resolve(dataDir),
    get exited() { return exited; },
    async stop() {
      if (!exited) {
        child.kill();
        const stopBy = Date.now() + 5000;
        while (!exited && Date.now() < stopBy) await sleep(100);
        if (!exited) {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
          await sleep(300);
        }
      }
      try { fs.closeSync(out); } catch {}
      return { port: port, pid: child.pid, exited, exitInfo };
    },
  };
}

function ffprobeDuration(file) {
  const r = spawnSync('ffprobe.exe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('ffprobe failed: ' + (r.stderr || r.error));
  return Number(String(r.stdout).trim());
}

function makeRecorder(suiteName, scriptName) {
  const rows = [];
  const resultFile = QA('qa-logs', `${suiteName}-results.json`);
  const evidenceBase = `node ${rel(path.join(__dirname, scriptName))} -> ${rel(resultFile)}`;
  const rec = {
    rows,
    resultFile,
    check(id, area, scenario, expected, pass, actual, evidence = '') {
      const row = { id, area, scenario, expected, actual: pass ? actual : `FAIL: ${actual}`, status: pass ? 'PASS' : 'FAIL', evidence: [evidence, evidenceBase].filter(Boolean).join(' | ') };
      rows.push(row);
      console.log(`${row.status} ${id} ${scenario} :: ${typeof actual === 'string' ? actual : JSON.stringify(actual)}`);
      return pass;
    },
    blocked(id, area, scenario, expected, actual, evidence = '') {
      const row = { id, area, scenario, expected, actual, status: 'BLOCKED', evidence: [evidence, evidenceBase].filter(Boolean).join(' | ') };
      rows.push(row);
      console.log(`BLOCKED ${id} ${scenario} :: ${actual}`);
    },
    finish(extra = {}) {
      const summary = { suite: suiteName, finishedAt: new Date().toISOString(), total: rows.length, pass: rows.filter((r) => r.status === 'PASS').length, fail: rows.filter((r) => r.status === 'FAIL').length, blocked: rows.filter((r) => r.status === 'BLOCKED').length };
      writeJson(resultFile, { summary, ...extra, rows });
      console.log('SUMMARY ' + JSON.stringify(summary));
      return summary;
    },
  };
  return rec;
}

const j = (v) => JSON.stringify(v);

module.exports = { ROOT, SCRATCH, QA, SERVER_EXE, FAKE_EXE, REAL_YTDLP, sleep, rel, resetDir, writeJson, readJson, makeHttp, q, waitFor, portListening, startServer, ffprobeDuration, makeRecorder, j };
