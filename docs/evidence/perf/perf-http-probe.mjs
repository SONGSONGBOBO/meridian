// Small correctness/header probe: static asset headers, initial payload bytes, token enforcement.
import crypto from 'node:crypto';
import { isoNow, makeSink, saveSink, startOwnServer, readRaw } from './perf-common.mjs';
import { stopServer } from './perf-lib.mjs';

const token = crypto.randomBytes(24).toString('hex');
const PORTS = [8807, 8808, 8809, 8802, 8803, 8804, 8805, 8806];
const sink = makeSink({
  phase: 'http-probe',
  rawName: 'perf-raw-http-probe.json',
  meta: {
    root: '.scratch/perf-share-500', dataDir: '.scratch/perf-data-500',
    purpose: 'Check static assets served uncompressed, initial payload math, and Bearer enforcement on /api.',
    tokenPolicy: 'random per server, not recorded',
  },
});
const frontend = readRaw('perf-raw-frontend.json');
let srv = null;
try {
  srv = await startOwnServer({ ports: PORTS, rootRel: '.scratch/perf-share-500', dataRel: '.scratch/perf-data-500', logBase: 'perf-server-http-probe', extraArgs: ['--token', token] });
  const port = srv.port;
  sink.meta.server = { port, verifiedOwner: srv.verifiedOwner, readyMs: srv.readyMs };
  saveSink(sink);
  const origin = `http://127.0.0.1:${port}`;
  const pickHeaders = (res, names) => Object.fromEntries(names.map((n) => [n, res.headers.get(n)]));
  const nodeHeaders = ['content-type', 'content-length', 'content-encoding', 'cache-control', 'content-security-policy', 'x-content-type-options', 'vary', 'etag'];
  const staticPaths = ['/', `/assets/${frontend.largestJs.name}`, `/assets/${frontend.largestCss.name}`, '/assets/rolldown-runtime-Dl_DZoUm.js'];
  const staticResults = [];
  for (const p of staticPaths) {
    const res = await fetch(origin + p);
    const buf = Buffer.from(await res.arrayBuffer());
    staticResults.push({
      path: p, status: res.status, receivedBytes: buf.length,
      headers: pickHeaders(res, nodeHeaders),
    });
  }
  sink.staticAssets = staticResults;
  const noAuth = await fetch(`${origin}/api/files?path=`);
  const noAuthText = await noAuth.text();
  const wrongToken = await fetch(`${origin}/api/files?path=`, { headers: { Authorization: `Bearer ${'0'.repeat(48)}` } });
  const withAuth = await fetch(`${origin}/api/system`, { headers: { Authorization: `Bearer ${token}` } });
  const withAuthJson = await withAuth.json();
  const healthNoAuth = await fetch(`${origin}/api/health`);
  sink.auth = {
    apiFilesNoAuth: { status: noAuth.status, body: noAuthText.slice(0, 200) },
    apiFilesWrongToken: { status: wrongToken.status },
    apiSystemWithBearer: { status: withAuth.status, version: withAuthJson.version, shareRootName: withAuthJson.shareRootName, tools: { ytDlp: withAuthJson.tools?.ytDlp?.available, ffmpeg: withAuthJson.tools?.ffmpeg?.available, ffprobe: withAuthJson.tools?.ffprobe?.available }, parseConcurrency: withAuthJson.parseConcurrency, maxConcurrentDownloads: withAuthJson.maxConcurrentDownloads, server: withAuthJson.server ? { host: withAuthJson.server.host, port: withAuthJson.server.port, tokenRequired: withAuthJson.server.tokenRequired } : null },
    healthNoAuth: { status: healthNoAuth.status, body: await healthNoAuth.json() },
  };
  // Initial document graph from dist/index.html: HTML + main module JS + modulepreload runtime + CSS.
  const byPath = new Map(frontend.all.map((a) => [`/${a.path}`, a]));
  const initialRefs = ['/index.html', ...frontend.indexHtml.referenced.moduleScripts, ...frontend.indexHtml.referenced.modulePreloads, ...frontend.indexHtml.referenced.stylesheets];
  const initial = initialRefs.map((ref) => {
    const a = byPath.get(ref);
    return a ? { ref, rawBytes: a.rawBytes, gzip6Bytes: a.gzip6Bytes, brotli5Bytes: a.brotli5Bytes, brotli11Bytes: a.brotli11Bytes } : { ref, missing: true };
  });
  const sum = (k) => initial.reduce((s, x) => s + (x[k] || 0), 0);
  sink.initialPayload = { refs: initial, rawBytes: sum('rawBytes'), gzip6Bytes: sum('gzip6Bytes'), brotli5Bytes: sum('brotli5Bytes'), brotli11Bytes: sum('brotli11Bytes') };
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('STATIC ' + JSON.stringify(staticResults));
  console.log('AUTH ' + JSON.stringify(sink.auth));
  console.log('INITIAL ' + JSON.stringify(sink.initialPayload));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1600), at: isoNow() });
  saveSink(sink);
  process.exitCode = 1;
  console.error(e);
} finally {
  if (srv) {
    const stopped = await stopServer(srv);
    sink.stop = stopped;
    saveSink(sink);
    console.log('STOP ' + JSON.stringify(stopped));
  }
}
