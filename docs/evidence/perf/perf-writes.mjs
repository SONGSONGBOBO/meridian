// Concurrent write / queue / SSE experiments on the 5000-file dataset.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import {
  CWD, isoNow, makeSink, saveSink, runTests, addProc, readFailedTests, withSamplerInfo,
  startOwnServer, round,
} from './perf-common.mjs';
import {
  stopServer, getProcInfo, startSampler, sleep, jsonValidator, expect, summarizeLatencies,
} from './perf-lib.mjs';

const PORTS = [8803, 8807, 8808, 8809, 8802, 8804, 8805, 8806];
const ROOT_REL = '.scratch/perf-share';
const DATA_REL = '.scratch/perf-data';
const token = crypto.randomBytes(24).toString('hex');
const dataset = '5000-file share (fresh DB + concurrent tag writes)';

function rootFileForIndex(idx) {
  const id = String(idx).padStart(5, '0');
  // Generator names every 20th root file with a -scalehit suffix.
  return idx % 20 === 0 ? `file-${id}-scalehit.txt` : `file-${id}.txt`;
}

function rootAbs(rel) {
  const abs = path.resolve(CWD, ROOT_REL, rel);
  const rootPrefix = path.resolve(CWD, ROOT_REL) + path.sep;
  if (!abs.startsWith(rootPrefix)) throw new Error(`refusing path outside perf share: ${rel}`);
  return abs;
}
for (const dir of ['perf-dl-c2', 'perf-dl-c4']) {
  fs.rmSync(rootAbs(dir), { recursive: true, force: true });
}
const dataAbs = path.resolve(CWD, DATA_REL);
if (dataAbs !== path.resolve(CWD, '.scratch/perf-data')) throw new Error('refusing to reset unexpected data dir');
fs.rmSync(dataAbs, { recursive: true, force: true });

const sink = makeSink({
  phase: 'writes-queue-sse',
  rawName: 'perf-raw-writes.json',
  meta: {
    portsAllowed: PORTS, root: ROOT_REL, dataDir: DATA_REL, dataset,
    writeClient: 'Node 24 node:http keepAlive Agent per test, dynamic unique request bodies',
    tokenPolicy: 'random per server start, Authorization Bearer; never recorded',
    fakeYtdlp: 'FAKE_YTDLP_PARSE_DELAY_MS=0, FAKE_YTDLP_DOWNLOAD_DELAY_MS=700; server --yt-dlp target/debug/meridian-fake-ytdlp.exe',
    tagConcurrencyNotes: 'Each add request carries a distinct new tag name; each remove request removes a pre-created distinct tag. Files/indices are rotated to spread writes.',
  },
});

let srv = null;
let sampler = null;
let port = null;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiJson(method, reqPath, body, timeoutMs = 20000) {
  const headers = { Authorization: `Bearer ${token}` };
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const t0 = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, init);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, text, ms: round(performance.now() - t0, 3) };
  } catch (e) {
    return { status: 0, json: null, text: String(e?.message || e), ms: round(performance.now() - t0, 3) };
  }
}

function readDbAudit() {
  const dbPath = path.join(CWD, DATA_REL, 'meridian.sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const tagCount = db.prepare('SELECT COUNT(*) AS c FROM tags').get().c;
    const fileTagCount = db.prepare('SELECT COUNT(*) AS c FROM file_tags').get().c;
    const over = db.prepare('SELECT file_key AS fileKey, COUNT(*) AS c FROM file_tags GROUP BY file_key HAVING c > 20 ORDER BY c DESC').all();
    const maxRow = db.prepare('SELECT COALESCE(MAX(c), 0) AS m FROM (SELECT COUNT(*) AS c FROM file_tags GROUP BY file_key)').get();
    const dist = db.prepare('SELECT c, COUNT(*) AS files FROM (SELECT COUNT(*) AS c FROM file_tags GROUP BY file_key) GROUP BY c ORDER BY c').all();
    return {
      tags: tagCount, fileTags: fileTagCount, maxTagsOnOneFile: maxRow.m, filesOver20: over,
      distribution: dist.map((r) => ({ tagsOnFile: r.c, files: r.files })),
    };
  } finally { db.close(); }
}

function tagsOnFile(rel) {
  const dbPath = path.join(CWD, DATA_REL, 'meridian.sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const rows = db.prepare(
      'SELECT t.name AS name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_key = ? ORDER BY t.key COLLATE NOCASE ASC',
    ).all(rel.toLowerCase());
    return rows.map((r) => r.name);
  } finally { db.close(); }
}

/**
 * Dynamic-body benchmark: specs = warmup specs followed by timed specs.
 * Each spec: { method, path, body, check(json,status,headers) }.
 */
async function dynamicBench({ id, group, concurrency, specs, warmup, notes = null, timeoutMs = 30000 }) {
  if (specs.length <= warmup) throw new Error('dynamicBench expects specs = warmup + samples');
  const samples = specs.length - warmup;
  const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: concurrency, maxFreeSockets: concurrency, scheduling: 'lifo' });
  const execute = (spec) => new Promise((resolve) => {
    const payload = spec.body === undefined ? null : Buffer.from(JSON.stringify(spec.body));
    const headers = { Accept: 'application/json', Connection: 'keep-alive', Authorization: `Bearer ${token}`, ...(spec.headers || {}) };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(payload.length); }
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const t0Big = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, path: spec.path, method: spec.method || 'GET', headers, agent }, (res) => {
      const reused = req.reusedSocket === true;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0Big) / 1e6;
        const body = Buffer.concat(chunks);
        let error = null; let json = null;
        try {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new Error(`HTTP ${res.statusCode}: ${body.toString('utf8').slice(0, 180)}`);
          }
          json = body.length ? JSON.parse(body.toString('utf8')) : null;
          if (spec.check) spec.check(json, res.statusCode, res.headers);
        } catch (e) { error = String(e?.message || e).slice(0, 260); }
        finish({ ms, status: res.statusCode, error, reused, bytes: body.length, json });
      });
      res.on('error', (e) => finish({ ms: Number(process.hrtime.bigint() - t0Big) / 1e6, status: 0, error: `network: ${String(e?.message || e).slice(0, 160)}`, reused, bytes: 0 }));
    });
    const timer = setTimeout(() => { req.destroy(new Error(`request timeout after ${timeoutMs}ms`)); }, timeoutMs);
    req.on('error', (e) => finish({ ms: Number(process.hrtime.bigint() - t0Big) / 1e6, status: 0, error: `network: ${String(e?.message || e).slice(0, 160)}`, reused: false, bytes: 0 }));
    if (payload) req.write(payload);
    req.end();
  });
  try {
    // Warm-up connections and the write path with distinct requests, excluded from timing.
    const warmResults = new Array(warmup);
    let wi = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, warmup)) }, async () => {
      while (true) {
        const idx = wi++;
        if (idx >= warmup) break;
        warmResults[idx] = await execute(specs[idx]);
      }
    }));
    const warmErrors = warmResults.filter((r) => r && r.error);
    const timedSpecs = specs.slice(warmup);
    const results = new Array(samples);
    let next = 0;
    const wallStart = performance.now();
    await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, async () => {
      while (true) {
        const idx = next++;
        if (idx >= samples) break;
        results[idx] = await execute(timedSpecs[idx]);
      }
    }));
    const wallMs = round(performance.now() - wallStart, 3);
    const successes = results.filter((r) => !r.error);
    const errors = results.filter((r) => r.error);
    const latencies = successes.map((r) => r.ms).filter((ms) => ms > 0);
    const statusCounts = {};
    for (const r of results) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    const errorKinds = {};
    for (const e of errors) {
      const key = e.error.startsWith('HTTP ') ? e.error.split(':').slice(0, 1)[0] : e.error.split(':')[0];
      errorKinds[key] = (errorKinds[key] || 0) + 1;
    }
    const errorSamples = [];
    const seen = new Set();
    for (const e of errors) {
      const key = `${e.error}|${e.status}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errorSamples.push({ status: e.status, error: e.error });
      if (errorSamples.length >= 4) break;
    }
    const totalBytes = results.reduce((s, r) => s + r.bytes, 0);
    const record = {
      id, group, dataset, endpoint: `${specs[warmup]?.method || 'GET'} ${specs[warmup]?.path || ''} (unique body per request)`,
      requestMethod: specs[warmup]?.method || 'GET',
      concurrency, samples, warmup, wallMs,
      rps: wallMs > 0 ? round(samples / (wallMs / 1000), 2) : null,
      errorRate: round(errors.length / samples, 5), errorCount: errors.length, okCount: successes.length,
      statusCounts, errorKinds: Object.keys(errorKinds).length ? errorKinds : null,
      errorSamples: errorSamples.length ? errorSamples : null,
      latencyMs: summarizeLatencies(latencies),
      errorLatencyMs: errors.length ? summarizeLatencies(errors.map((r) => r.ms)) : null,
      bytesTotal: totalBytes, avgBodyBytes: round(totalBytes / Math.max(1, successes.length), 1),
      reusedSocketCount: successes.filter((r) => r.reused).length,
      reusedSocketRate: round(successes.filter((r) => r.reused).length / Math.max(1, successes.length), 4),
      warmupErrors: warmErrors.length, warmupErrorSamples: warmErrors.slice(0, 3).map((r) => ({ status: r.status, error: r.error })),
      notes, name: id, measuredAt: isoNow(), status: errors.length === 0 ? 'OK' : 'ERRORS',
    };
    if (notes) record.notes = notes;
    return record;
  } finally {
    agent.destroy();
  }
}

async function pushDynamic(cfg) {
  const record = await dynamicBench(cfg);
  sink.tests.push(record);
  saveSink(sink);
  const l = record.latencyMs;
  console.log(`writes | ${record.id} | c=${record.concurrency} n=${record.samples} | ok=${record.okCount} err=${record.errorCount} status=${JSON.stringify(record.statusCounts)} | p50=${l.p50} p95=${l.p95} p99=${l.p99} ms | rps=${record.rps}` +
    (record.errorSamples ? ` | sample=${JSON.stringify(record.errorSamples[0])}` : ''));
  return record;
}

const tagAddCheck = (tagName, rel) => (json) => {
  expect(json && json.path === rel, `unexpected path ${json?.path}`);
  expect(Array.isArray(json.tags) && json.tags.some((t) => t.name === tagName), `tag ${tagName} missing after add`);
};
const tagRemoveCheck = (tagName, rel) => (json) => {
  expect(json && json.path === rel, `unexpected path ${json?.path}`);
  expect(Array.isArray(json.tags) && !json.tags.some((t) => t.name === tagName), `tag ${tagName} still present after remove`);
};

async function sseExperiment() {
  const N = 40;
  const sseBefore = getProcInfo(srv.pid);
  const conns = [];
  const open = (index) => new Promise((resolve) => {
    let resolved = false;
    const finish = (c) => { if (!resolved) { resolved = true; resolve(c); } };
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/events', method: 'GET', agent: false,
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', Connection: 'keep-alive' },
    }, (res) => {
      const c = { index, status: res.statusCode, contentType: res.headers['content-type'] || null, cacheControl: res.headers['cache-control'] || null, events: 0, kinds: {}, keepalives: 0, buffer: '', closed: false, req, res };
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        c.buffer += chunk.replace(/\r\n/g, '\n');
        let idx;
        while ((idx = c.buffer.indexOf('\n\n')) >= 0) {
          const block = c.buffer.slice(0, idx);
          c.buffer = c.buffer.slice(idx + 2);
          if (/^:/m.test(block) || block.includes('keepalive')) c.keepalives++;
          if (/^event:\s*change/m.test(block)) {
            c.events++;
            const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
            let kind = 'unparsed';
            if (dataLine) {
              try { kind = JSON.parse(dataLine.slice(5).trim()).kind || 'unknown'; } catch { kind = 'bad-json'; }
            }
            c.kinds[kind] = (c.kinds[kind] || 0) + 1;
          }
        }
      });
      res.on('end', () => { c.closed = true; });
      res.on('error', () => { c.closed = true; });
      finish(c);
      req.on('close', () => { c.closed = true; });
    });
    req.on('error', (e) => finish({ index, status: 0, error: String(e?.message || e), events: 0, kinds: {}, keepalives: 0, closed: true, req, res: null }));
    req.end();
  });
  try {
    const opened = await Promise.all(Array.from({ length: N }, (_, i) => open(i)));
    conns.push(...opened);
    // Wait for headers/initial flush on every stream.
    const tOpen = Date.now();
    while (Date.now() - tOpen < 2000 && conns.some((c) => c.status === 0)) await sleepMs(20);
    await sleepMs(150);
    const afterOpen = getProcInfo(srv.pid);
    const triggerStart = Date.now();
    const triggers = [];
    for (let i = 0; i < 8; i++) {
      const value = i % 2 === 0 ? 1 : 4;
      const r = await apiJson('PATCH', '/api/settings', { maxConcurrentDownloads: value });
      triggers.push({ i, value, status: r.status, ms: r.ms });
    }
    await sleepMs(1800);
    const afterEvents = getProcInfo(srv.pid);
    const openDurationMs = Date.now() - triggerStart;
    const per = conns.map((c) => c.events);
    const okConns = conns.filter((c) => c.status === 200);
    const result = {
      requestedConnections: N,
      connected200: okConns.length,
      failedConnections: conns.filter((c) => c.status !== 200).map((c) => ({ status: c.status, error: c.error || null })),
      contentType: okConns[0]?.contentType || null,
      cacheControl: okConns[0]?.cacheControl || null,
      triggerPatches: triggers,
      triggersSent: triggers.filter((t) => t.status === 200).length,
      expectedEventsPerConnection: triggers.filter((t) => t.status === 200).length,
      observationWindowMs: openDurationMs,
      eventsTotal: per.reduce((a, b) => a + b, 0),
      eventsPerConnection: { min: per.length ? Math.min(...per) : null, max: per.length ? Math.max(...per) : null, avg: per.length ? round(per.reduce((a, b) => a + b, 0) / per.length, 2) : null, distribution: per.reduce((acc, v) => { acc[v] = (acc[v] || 0) + 1; return acc; }, {}) },
      kinds: conns.reduce((acc, c) => { for (const [k, v] of Object.entries(c.kinds)) acc[k] = (acc[k] || 0) + v; return acc; }, {}),
      keepaliveCommentsObserved: conns.reduce((s, c) => s + (c.keepalives || 0), 0),
      memory: {
        workingSetMBBefore: sseBefore.workingSetMB, workingSetMBAfterOpen: afterOpen.workingSetMB,
        privateMBBefore: sseBefore.privateMB, privateMBAfterOpen: afterOpen.privateMB,
        workingSetMBAfterEvents: afterEvents.workingSetMB, privateMBAfterEvents: afterEvents.privateMB,
        peakWorkingSetMBAfterEvents: afterEvents.peakWorkingSetMB, threadsAfterEvents: afterEvents.threads, handlesAfterEvents: afterEvents.handles,
      },
      notes: '40 raw HTTP SSE streams; 8 PATCH /api/settings triggers (alternating 1 and 4, ending at 4). Each successful PATCH publishes one settings event.',
    };
    return result;
  } finally {
    for (const c of conns) {
      try { c.req?.destroy(); } catch {}
      try { c.res?.destroy(); } catch {}
    }
    await sleepMs(500);
    sink.sseClosedProc = getProcInfo(srv.pid);
  }
}

async function runDownloadRound({ limit, count, dir, prefix }) {
  const directoryAbs = rootAbs(dir);
  fs.rmSync(directoryAbs, { recursive: true, force: true });
  const patchRes = await apiJson('PATCH', '/api/settings', { maxConcurrentDownloads: limit });
  const getRes = await apiJson('GET', '/api/settings');
  const histBefore = await apiJson('GET', '/api/history/downloads?limit=1');
  const baselineTotal = histBefore.json?.total ?? 0;
  const urls = Array.from({ length: count }, (_, i) => `http://example.test/${prefix}-${String(i + 1).padStart(2, '0')}`);
  const enqueueRes = await apiJson('POST', '/api/parse-items', { urls });
  const enqueueStatus = enqueueRes.status;
  // Wait for all these URLs to become ready.
  const tReady0 = Date.now();
  let readyMap = new Map();
  while (Date.now() - tReady0 < 15000) {
    const list = await apiJson('GET', '/api/parse-items');
    const items = list.json?.items || [];
    readyMap = new Map(items.filter((it) => urls.includes(it.url) && it.status === 'ready').map((it) => [it.url, it.id]));
    if (readyMap.size === count) break;
    await sleepMs(20);
  }
  const parseReadyMs = Date.now() - tReady0;
  const startCalls = [];
  for (const url of urls) {
    const id = readyMap.get(url);
    if (!id) { startCalls.push({ url, status: 0, error: 'parse not ready' }); continue; }
    const t0 = performance.now();
    const r = await apiJson('POST', '/api/downloads/start', { parseId: id, formatKey: 'best-mp4', downloadDir: dir, fragmentThreads: 4 });
    startCalls.push({ url, status: r.status, ms: round(performance.now() - t0, 2), jobId: r.json?.id || null, error: r.status >= 300 ? r.text.slice(0, 200) : null });
  }
  // Poll active queue until empty twice in a row.
  const pollStart = Date.now();
  const polls = [];
  let maxActive = 0; let maxQueued = 0; let maxTotal = 0; let emptyStreak = 0; let peakStatuses = {};
  while (Date.now() - pollStart < 25000) {
    const r = await apiJson('GET', '/api/downloads');
    const items = r.json?.items || [];
    const statuses = { queued: 0, downloading: 0, processing: 0, verifying: 0, other: 0 };
    for (const it of items) {
      if (it.status in statuses) statuses[it.status]++; else statuses.other++;
    }
    const active = statuses.downloading + statuses.processing + statuses.verifying;
    if (active > maxActive) { maxActive = active; peakStatuses = { ...statuses }; }
    if (statuses.queued > maxQueued) maxQueued = statuses.queued;
    if (items.length > maxTotal) maxTotal = items.length;
    polls.push({ tMs: Date.now() - pollStart, total: items.length, ...statuses, active });
    if (items.length === 0) { emptyStreak++; if (emptyStreak >= 2) break; } else emptyStreak = 0;
    await sleepMs(25);
  }
  const queueDrainMs = Date.now() - pollStart;
  // Wait until history contains all finished jobs.
  const tHist0 = Date.now();
  let historyTotal = baselineTotal;
  let historyItems = [];
  while (Date.now() - tHist0 < 15000) {
    const h = await apiJson('GET', '/api/history/downloads?limit=500');
    historyItems = h.json?.items || [];
    historyTotal = h.json?.total ?? historyItems.length;
    if (historyTotal >= baselineTotal + count) break;
    await sleepMs(40);
  }
  const roundItems = historyItems.filter((h) => urls.includes(h.url));
  const statuses = {};
  for (const h of roundItems) statuses[h.status] = (statuses[h.status] || 0) + 1;
  const durations = roundItems.filter((h) => h.startedAt && h.finishedAt).map((h) => h.finishedAt - h.startedAt);
  // Active sample transitions: compact consecutive duplicate status tuples.
  const compact = [];
  let prevKey = null;
  for (const p of polls) {
    const key = `${p.total}|${p.queued}|${p.downloading}|${p.processing}|${p.verifying}`;
    if (key === prevKey) { compact[compact.length - 1].repeat++; continue; }
    compact.push({ ...p, repeat: 1 });
    prevKey = key;
  }
  const result = {
    limitRequested: limit, count,
    settingsPatchStatus: patchRes.status, settingsPatchMs: patchRes.ms, settingsAfter: getRes.json || null,
    downloadDir: dir,
    historyTotalBefore: baselineTotal,
    enqueueStatus, parseReadyMs, readyCount: readyMap.size,
    startCalls,
    startedOk: startCalls.filter((c) => c.status === 200).length,
    pollIntervalMs: 25, queueDrainMs,
    maxActive, maxQueued, maxTotal, peakStatuses,
    observedOverLimit: maxActive > limit, reachedLimit: maxActive === limit,
    pollsCount: polls.length,
    compactTimeline: compact.slice(0, 40),
    historyTotalAfterWait: historyTotal, historyItemsFound: roundItems.length,
    finalHistoryStatuses: statuses, historyStatusesSample: roundItems.slice(0, 2).map((h) => ({ status: h.status, error: h.error || null, fileName: h.fileName || null, fileSize: h.fileSize ?? null, durationMs: h.finishedAt && h.startedAt ? h.finishedAt - h.startedAt : null })),
    jobDurationsMs: durations.length ? { min: Math.min(...durations), max: Math.max(...durations), avg: round(durations.reduce((a, b) => a + b, 0) / durations.length, 1) } : null,
    finishedWithinDrain: roundItems.filter((h) => h.status === 'done' || h.status === 'error' || h.status === 'canceled').length,
    notes: `fake yt-dlp download delay 700ms; ${count} unique URLs; poll /api/downloads every ~25ms; active=downloading+processing+verifying`,
  };
  console.log(`QUEUE round limit=${limit} count=${count} patch=${patchRes.status} started=${result.startedOk}/${count} maxActive=${maxActive} maxQueued=${maxQueued} overLimit=${result.observedOverLimit} drain=${queueDrainMs}ms statuses=${JSON.stringify(statuses)} history=${historyTotal} (was ${baselineTotal})`);
  return result;
}

const wallScriptStart = Date.now();
try {
  srv = await startOwnServer({
    ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL, logBase: 'perf-server-writes',
    extraArgs: ['--token', token],
    env: { FAKE_YTDLP_PARSE_DELAY_MS: '0', FAKE_YTDLP_DOWNLOAD_DELAY_MS: '700' },
  });
  port = srv.port;
  sink.meta.server = { pid: srv.pid, port, verifiedOwner: srv.verifiedOwner, log: srv.logRel, readyMs: srv.readyMs, wallReadyMs: srv.wallReadyMs, health: srv.health };
  saveSink(sink);
  console.log(`server started pid=${srv.pid} port=${port} attempts=${JSON.stringify(srv.attempts)}`);
  const before = getProcInfo(srv.pid);
  sampler = await startSampler(srv.pid, 'perf-mem-writes.csv', 100);
  const wallStart = Date.now();

  // 1. Settings read baseline.
  await runTests({
    port, token, sink, label: 'writes',
    tests: [
      { id: 'settings-get', group: 'settings', dataset, path: '/api/settings', concurrency: 1, samples: 150, warmup: 10, validate: jsonValidator((j) => expect(typeof j.maxConcurrentDownloads === 'number' && typeof j.defaultDownloadDir === 'string', 'settings shape')) },
      { id: 'settings-get', group: 'settings', dataset, path: '/api/settings', concurrency: 8, samples: 150, warmup: 16, validate: jsonValidator((j) => expect(typeof j.maxConcurrentDownloads === 'number', 'settings shape')) },
      { id: 'settings-get', group: 'settings', dataset, path: '/api/settings', concurrency: 10, samples: 150, warmup: 16, validate: jsonValidator((j) => expect(typeof j.maxConcurrentDownloads === 'number', 'settings shape')) },
    ],
  });

  // 2. Concurrent add: unique new tag per request, rotating file.
  for (const c of [1, 8, 10]) {
    const warmup = c === 1 ? 8 : 16; const samples = 120; const specs = [];
    for (let j = 0; j < warmup + samples; j++) {
      const fileIdx = (j * 37 + c * 211) % 5000;
      const rel = rootFileForIndex(fileIdx);
      const tagName = `pa-c${c}-${j}`;
      specs.push({ method: 'POST', path: '/api/files/tags/add', body: { path: rel, name: tagName }, check: tagAddCheck(tagName, rel) });
    }
    await pushDynamic({ id: 'tags-add', group: 'tags-write', dataset, concurrency: c, specs, warmup, notes: 'POST /api/files/tags/add; each request adds a distinct new tag to a rotated file; warmup uses distinct tags too' });
  }

  // 3. Concurrent remove: pre-create distinct tags sequentially, then remove them.
  for (const c of [1, 8, 10]) {
    const warmup = c === 1 ? 8 : 16; const samples = 120; const specs = [];
    let precreateOk = 0; const precreateFail = [];
    for (let j = 0; j < warmup + samples; j++) {
      const fileIdx = (j * 53 + 4000 + c * 17) % 5000;
      const rel = rootFileForIndex(fileIdx);
      const tagName = `pr-c${c}-${j}`;
      const pre = await apiJson('POST', '/api/files/tags/add', { path: rel, name: tagName });
      if (pre.status === 200) precreateOk++; else if (precreateFail.length < 3) precreateFail.push({ status: pre.status, text: pre.text.slice(0, 160) });
      specs.push({ method: 'POST', path: '/api/files/tags/remove', body: { path: rel, name: tagName }, check: tagRemoveCheck(tagName, rel) });
    }
    console.log(`precreate remove tags c=${c}: ${precreateOk}/${warmup + samples} ok`);
    const rec = await pushDynamic({ id: 'tags-remove', group: 'tags-write', dataset, concurrency: c, specs, warmup, notes: 'POST /api/files/tags/remove; distinct pre-created tag per request; pre-creation excluded from timing' });
    rec.precreate = { requested: warmup + samples, ok: precreateOk, failures: precreateFail };
    saveSink(sink);
  }

  // 4. 20-tag limit under concurrency + sequential control.
  const limitExperiments = [];
  async function resetTagsOn(rel) {
    const existing = tagsOnFile(rel);
    for (const name of existing) {
      await apiJson('POST', '/api/files/tags/remove', { path: rel, name });
    }
    return existing;
  }
  async function limitTrial({ name, rel, baseCount, waveCount, concurrency }) {
    const removedBefore = await resetTagsOn(rel);
    const baseAdds = [];
    for (let i = 0; i < baseCount; i++) {
      const r = await apiJson('POST', '/api/files/tags/add', { path: rel, name: `${name}-base-${String(i).padStart(2, '0')}` });
      baseAdds.push(r.status);
    }
    const before = tagsOnFile(rel);
    const specs = [];
    for (let i = 0; i < waveCount; i++) {
      const tagName = `${name}-race-${String(i).padStart(2, '0')}`;
      specs.push({ method: 'POST', path: '/api/files/tags/add', body: { path: rel, name: tagName }, check: tagAddCheck(tagName, rel) });
    }
    const agent = new http.Agent({ keepAlive: false });
    const waveStart = performance.now();
    const wave = await Promise.all(specs.map((spec) => new Promise((resolve) => {
      const payload = Buffer.from(JSON.stringify(spec.body));
      const req = http.request({ host: '127.0.0.1', port, path: spec.path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(payload.length), Authorization: `Bearer ${token}` }, agent }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body = null; try { body = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, ok: res.statusCode === 200, error: res.statusCode === 200 ? null : (body?.message || text.slice(0, 120)), tags: body?.tags?.length ?? null });
        });
      });
      req.on('error', (e) => resolve({ status: 0, ok: false, error: String(e?.message || e) }));
      req.end(payload);
    })));
    agent.destroy();
    const waveMs = round(performance.now() - waveStart, 1);
    await sleepMs(80);
    const after = tagsOnFile(rel);
    const statusCounts = {};
    for (const w of wave) statusCounts[w.status] = (statusCounts[w.status] || 0) + 1;
    const errorMessages = [...new Set(wave.filter((w) => !w.ok).map((w) => `${w.status}:${w.error}`))].slice(0, 6);
    const entry = {
      name, rel, concurrency, baseCount, waveCount,
      removedBeforeCount: removedBefore.length,
      baseAddStatuses: baseAdds.reduce((acc, s) => { acc[s] = (acc[s] || 0) + 1; return acc; }, {}),
      tagsBeforeWave: before.length, waveMs, statusCounts,
      waveOk: wave.filter((w) => w.ok).length,
      waveFailed: wave.filter((w) => !w.ok).length,
      errorMessages,
      tagsAfterWave: after.length,
      over20: after.length > 20,
      tagNamesAfter: after,
      notes: `base tags added sequentially, then ${waveCount} distinct tags submitted concurrently to the same file`,
    };
    limitExperiments.push(entry);
    console.log(`LIMIT ${name}: before=${before.length} wave c=${concurrency} statuses=${JSON.stringify(statusCounts)} after=${after.length} over20=${entry.over20}` + (errorMessages.length ? ` errors=${JSON.stringify(errorMessages)}` : ''));
    return entry;
  }
  await limitTrial({ name: 'lima', rel: 'special/small.txt', baseCount: 15, waveCount: 20, concurrency: 20 });
  sink.limitExperiments = limitExperiments; saveSink(sink);
  await limitTrial({ name: 'limb', rel: 'nested/l1/l2/medium-b.md', baseCount: 18, waveCount: 8, concurrency: 8 });
  sink.limitExperiments = limitExperiments; saveSink(sink);
  // Sequential control: 20 existing tags, one extra add must be rejected with 400.
  const ctrlRel = 'nested/top-c.json';
  await resetTagsOn(ctrlRel);
  const ctrlBase = [];
  for (let i = 0; i < 20; i++) ctrlBase.push((await apiJson('POST', '/api/files/tags/add', { path: ctrlRel, name: `limc-base-${String(i).padStart(2, '0')}` })).status);
  const ctrlOver = await apiJson('POST', '/api/files/tags/add', { path: ctrlRel, name: 'limc-over-20' });
  const ctrlAfter = tagsOnFile(ctrlRel);
  limitExperiments.push({
    name: 'limc-sequential-control', rel: ctrlRel, baseCount: 20, waveCount: 1, concurrency: 1,
    baseAddStatuses: ctrlBase.reduce((acc, s) => { acc[s] = (acc[s] || 0) + 1; return acc; }, {}),
    overStatus: ctrlOver.status, overBody: ctrlOver.json || ctrlOver.text.slice(0, 200),
    waveOk: ctrlOver.status === 200 ? 1 : 0, waveFailed: ctrlOver.status === 400 ? 1 : 0,
    tagsAfterWave: ctrlAfter.length, over20: ctrlAfter.length > 20,
    notes: 'sequential control: 20 tags added one by one, then 1 extra add',
  });
  sink.limitExperiments = limitExperiments; saveSink(sink);
  console.log(`LIMIT ctrl: base=${JSON.stringify(ctrlAfter.length)} extraStatus=${ctrlOver.status} message=${ctrlOver.json?.message || ''}`);
  sink.tagDbAudit = readDbAudit();
  saveSink(sink);
  console.log('TAG_AUDIT ' + JSON.stringify({ tags: sink.tagDbAudit.tags, fileTags: sink.tagDbAudit.fileTags, max: sink.tagDbAudit.maxTagsOnOneFile, over20: sink.tagDbAudit.filesOver20.length }));

  // 5. Duplicate-check endpoint: needs a ready parse item.
  const checkUrl = 'http://example.test/perf-check-ready';
  const enqCheck = await apiJson('POST', '/api/parse-items', { urls: [checkUrl] });
  let checkParseId = null;
  const checkWait0 = Date.now();
  while (Date.now() - checkWait0 < 10000) {
    const list = await apiJson('GET', '/api/parse-items');
    const it = (list.json?.items || []).find((x) => x.url === checkUrl && x.status === 'ready');
    if (it) { checkParseId = it.id; break; }
    await sleepMs(20);
  }
  sink.duplicateCheckSetup = { enqueueStatus: enqCheck.status, parseIdFound: !!checkParseId, waitMs: Date.now() - checkWait0 };
  saveSink(sink);
  if (!checkParseId) throw new Error('ready parse item for /api/downloads/check was not created');
  const checkValidate = jsonValidator((j) => {
    expect(typeof j.token === 'string' && j.token.length > 0, 'report token missing');
    expect(Array.isArray(j.items), 'report items missing');
    expect(j.checkedFiles === 500, `expected checkedFiles=500 got ${j.checkedFiles}`);
    expect(j.probeAvailable === true, 'expected ffprobe available');
  });
  await runTests({
    port, token, sink, label: 'writes',
    tests: [1, 8, 10].map((c) => ({
      id: 'downloads-check-dupe-scan-500', group: 'duplicate-check', dataset,
      path: '/api/downloads/check', method: 'POST', body: { parseId: checkParseId, downloadDir: 'dupe-scan' },
      concurrency: c, samples: 100, warmup: Math.max(10, c), validate: checkValidate,
      notes: 'POST duplicate check against dupe-scan/ with 500 unrelated .mp4 files; report checkedFiles=500, token present',
    })),
  });

  // 6. Download queue concurrency limits via fake yt-dlp.
  sink.queueRounds = [];
  sink.queueRounds.push(await runDownloadRound({ limit: 2, count: 5, dir: 'perf-dl-c2', prefix: 'perf-dl-c2' }));
  saveSink(sink);
  sink.queueRounds.push(await runDownloadRound({ limit: 4, count: 8, dir: 'perf-dl-c4', prefix: 'perf-dl-c4' }));
  saveSink(sink);
  const finalDownloads = await apiJson('GET', '/api/downloads');
  sink.queueFinalActive = finalDownloads.json?.items?.length ?? null;
  sink.queueFinalSettings = (await apiJson('GET', '/api/settings')).json;
  saveSink(sink);

  // 7. SSE 40 connections + 8 setting-change events.
  console.log('SSE experiment starting...');
  sink.sse = await sseExperiment();
  sink.sse.memoryAfterClose = {
    workingSetMB: sink.sseClosedProc?.workingSetMB ?? null, privateMB: sink.sseClosedProc?.privateMB ?? null,
    peakWorkingSetMB: sink.sseClosedProc?.peakWorkingSetMB ?? null, threads: sink.sseClosedProc?.threads ?? null, handles: sink.sseClosedProc?.handles ?? null,
  };
  saveSink(sink);
  console.log('SSE ' + JSON.stringify({ connected: sink.sse.connected200, triggers: sink.sse.triggersSent, eventsTotal: sink.sse.eventsTotal, perConn: sink.sse.eventsPerConnection, memBefore: sink.sse.memory.workingSetMBBefore, memAfterOpen: sink.sse.memory.workingSetMBAfterOpen, memAfterEvents: sink.sse.memory.workingSetMBAfterEvents, memAfterClose: sink.sse.memoryAfterClose.workingSetMB }));

  const wallEnd = Date.now();
  const afterAll = getProcInfo(srv.pid);
  const sampleResult = await sampler.stop();
  sampler = null;
  sink.sampler = withSamplerInfo(sampleResult);
  sink.process = addProc(before, afterAll, wallStart, wallEnd);
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('FAILED_TESTS ' + JSON.stringify(readFailedTests(sink)));
  console.log('SAMPLER ' + JSON.stringify(sink.sampler));
  console.log('PROCESS ' + JSON.stringify({ before: { ws: before.workingSetMB, priv: before.privateMB, cpu: before.cpuSeconds }, after: { ws: afterAll.workingSetMB, priv: afterAll.privateMB, peakWs: afterAll.peakWorkingSetMB, peakPriv: afterAll.peakPrivateMB, cpu: afterAll.cpuSeconds, threads: afterAll.threads, handles: afterAll.handles }, cpuPct: sink.process.avgCpuPercentOfOneCore }));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1800), at: isoNow() });
  saveSink(sink);
  console.error('WRITES FAILED', e);
  process.exitCode = 1;
} finally {
  if (sampler) {
    try { sink.samplerPartial = withSamplerInfo(await sampler.stop()); saveSink(sink); } catch {}
  }
  if (srv) {
    const stopped = await stopServer(srv);
    sink.stop = stopped;
    saveSink(sink);
    console.log(`STOP ${JSON.stringify(stopped)} elapsed=${((Date.now() - wallScriptStart) / 1000).toFixed(1)}s`);
  }
}
