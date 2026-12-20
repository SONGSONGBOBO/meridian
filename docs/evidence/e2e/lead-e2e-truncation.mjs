import fs from 'node:fs';
import path from 'node:path';

const base = 'http://127.0.0.1:8809';
const token = 'leadtest123';
const share = 'D:/workpalce/meridian/.scratch/lead-trunc-share';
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
const system = await call('GET', '/api/system');
if (!system.data.tools.ffmpeg.available) throw new Error('ffmpeg not available');

const enqueued = await call('POST', '/api/parse-items', { urls: ['https://example.com/v/probe'] });
if (enqueued.status !== 200) throw new Error(`enqueue: ${JSON.stringify(enqueued)}`);
const parseId = enqueued.data[0].id;
let ready;
for (let i = 0; i < 200; i++) {
  const res = await call('GET', '/api/parse-items');
  const item = res.data.items.find((x) => x.id === parseId);
  if (item?.status === 'ready') { ready = item; break; }
  if (item?.status === 'error') throw new Error(`parse error: ${item.error}`);
  await sleep(50);
}
if (!ready) throw new Error('parse did not become ready');
if (ready.info?.durationSecs !== 6.5) throw new Error(`unexpected duration ${ready.info?.durationSecs}`);

const started = await call('POST', '/api/downloads/start', { parseId, formatKey: null, downloadDir: 'Downloads', fragmentThreads: 1 });
if (started.status !== 200) throw new Error(`start: ${JSON.stringify(started)}`);
let first;
for (let i = 0; i < 400; i++) {
  const res = await call('GET', '/api/history/downloads?limit=20');
  first = res.data.items.find((x) => x.id === started.data.id);
  if (first && ['done', 'error', 'canceled'].includes(first.status)) break;
  await sleep(100);
}
if (!first) throw new Error('first download did not finish');
const firstPath = first.fileRel ? path.join(share, ...first.fileRel.split('/')) : null;
const firstResult = {
  status: first.status,
  error: first.error,
  fileName: first.fileName,
  fileSize: first.fileSize,
  actualOnDisk: firstPath && fs.existsSync(firstPath) ? fs.statSync(firstPath).size : null,
};
console.log('FIRST', JSON.stringify(firstResult, null, 2));
if (first.status !== 'error' || !first.error?.includes('下载文件不完整') || first.fileSize !== 240197 || !firstPath || fs.statSync(firstPath).size !== 240197) {
  throw new Error('truncated file was not rejected and retained as expected');
}

// Replace the staged payload with a complete 4.0s clip. Expected duration is
// still 6.5s; tolerance is max(3s, 2%) = 3s, so 4.0s now passes (4+3 >= 6.5).
fs.copyFileSync('D:/workpalce/meridian/.scratch/qa-media/source4s.mp4', 'D:/workpalce/meridian/.scratch/lead-retry-payload.mp4');
let retry = await call('POST', `/api/downloads/${first.id}/retry`, {});
let duplicateToken = null;
if (retry.status === 409 && retry.data?.code === 'duplicate_detected') {
  duplicateToken = retry.data.details.token;
  retry = await call('POST', `/api/downloads/${first.id}/retry`, { duplicateToken });
}
if (retry.status !== 200) throw new Error(`retry failed: ${JSON.stringify(retry)}`);
const secondId = retry.data.id;
let second;
for (let i = 0; i < 400; i++) {
  const res = await call('GET', '/api/history/downloads?limit=20');
  second = res.data.items.find((x) => x.id === secondId);
  if (second && ['done', 'error', 'canceled'].includes(second.status)) break;
  await sleep(100);
}
if (!second) throw new Error('retry download did not finish');
const secondPath = second.fileRel ? path.join(share, ...second.fileRel.split('/')) : null;
const leftovers = fs.readdirSync(path.join(share, 'Downloads')).filter((n) => n.startsWith('.meridian-tmp-'));
const secondResult = {
  status: second.status,
  error: second.error ?? null,
  fileName: second.fileName,
  fileSize: second.fileSize,
  actualOnDisk: secondPath && fs.existsSync(secondPath) ? fs.statSync(secondPath).size : null,
  firstFileStillThere: firstPath && fs.existsSync(firstPath) ? fs.statSync(firstPath).size : null,
  temporaryFilesLeft: leftovers,
};
console.log('SECOND', JSON.stringify(secondResult, null, 2));
if (second.status !== 'done' || second.fileSize !== 400329 || !second.fileName.includes(' (2).mp4') || second.fileSize !== fs.statSync(secondPath).size || leftovers.length) {
  throw new Error('retry after replacing with a complete clip did not archive a fresh done file');
}
console.log('TRUNCATION_AND_RETRY_OK');
