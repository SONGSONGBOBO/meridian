import fs from 'node:fs';
import path from 'node:path';

const base = process.argv[2] ?? 'http://127.0.0.1:8808';
const token = process.argv[3] ?? 'leadtest123';
const share = process.argv[4] ?? 'D:/workpalce/meridian/.scratch/lead-final-share';
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, route, body) {
  const response = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
  await sleep(100);
}
const url = 'http://127.0.0.1:8899/real-test/clip.mp4';
const enqueued = await call('POST', '/api/parse-items', { urls: [url] });
if (enqueued.status !== 200) throw new Error(`enqueue ${enqueued.status}: ${JSON.stringify(enqueued.data)}`);
const parseId = enqueued.data[0].id;
let ready;
for (let i = 0; i < 300; i++) {
  const list = await call('GET', '/api/parse-items');
  const item = list.data.items.find((x) => x.id === parseId);
  if (item?.status === 'ready') { ready = item; break; }
  if (item?.status === 'error') throw new Error(`parse error: ${item.error}`);
  await sleep(100);
}
if (!ready) throw new Error('parse did not become ready');
const report = await call('POST', '/api/downloads/check', { parseId, formatKey: null, downloadDir: 'Downloads' });
if (report.status !== 200) throw new Error(`check failed: ${JSON.stringify(report)}`);
if (!report.data.items.length) throw new Error('expected existing bad file to be detected as duplicate');
const started = await call('POST', '/api/downloads/start', { parseId, formatKey: null, downloadDir: 'Downloads', fragmentThreads: 2, duplicateToken: report.data.token });
if (started.status !== 200) throw new Error(`start failed: ${JSON.stringify(started)}`);
let history;
for (let i = 0; i < 600; i++) {
  const res = await call('GET', '/api/history/downloads?limit=20');
  const job = res.data.items.find((x) => x.id === started.data.id);
  if (job && ['done', 'error', 'canceled'].includes(job.status)) { history = job; break; }
  await sleep(100);
}
if (!history) throw new Error('download did not finish');
const oldPath = path.join(share, 'Downloads', 'clip [clip].mp4');
const oldContent = fs.readFileSync(oldPath, 'utf8');
const finalPath = history.fileRel ? path.join(share, ...history.fileRel.split('/')) : null;
const leftovers = fs.readdirSync(path.join(share, 'Downloads')).filter((n) => n.startsWith('.meridian-tmp-'));
const result = {
  parse: { id: parseId, status: ready.status, duration: ready.info?.durationSecs, extractor: ready.info?.extractor, sourceId: ready.info?.sourceId },
  duplicateItems: report.data.items.map((x) => ({ kind: x.kind, confidence: x.confidence, fileName: x.fileName, reason: x.reason })),
  history: { id: history.id, status: history.status, error: history.error ?? null, fileName: history.fileName, fileRel: history.fileRel, fileSize: history.fileSize },
  checks: {
    oldFilePreserved: oldContent === 'OLD-BROKEN-BYTES',
    newFileExists: Boolean(finalPath && fs.existsSync(finalPath)),
    newFileNameHasSuffix: Boolean(history.fileName && history.fileName.includes(' (2).mp4')),
    newFileSize: finalPath && fs.existsSync(finalPath) ? fs.statSync(finalPath).size : null,
    temporaryFilesLeft: leftovers,
    oldEqualToNewPath: finalPath === oldPath,
  },
};
console.log(JSON.stringify(result, null, 2));
if (history.status !== 'done' || !result.checks.oldFilePreserved || !result.checks.newFileExists || !result.checks.newFileNameHasSuffix || leftovers.length) {
  process.exitCode = 1;
}
