#!/usr/bin/env node
// Smoke-test the actual release, including the embedded frontend (no Vite server).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.argv[2], '用法 node scripts/check-server-package.mjs "<解压出的包目录>"');
const dir = path.resolve(process.argv[2]);
const plan = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));
assert.ok(plan.targets.includes('server'));
const has = feature => plan.features.includes(feature);
assert.equal(plan.everything === true, has('everything'), 'release.json everything mismatch');
const ext = process.platform === 'win32' ? '.exe' : '';
assert.equal(fs.existsSync(path.join(dir, 'resources/bin/yt-dlp' + ext)), plan.bundledYtDlp);
for (const line of fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/)) {
  const hash = createHash('sha256').update(fs.readFileSync(path.join(dir, line.slice(66)))).digest('hex');
  assert.equal(hash, line.slice(0, 64), line);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-package-'));
const env = { ...process.env, MERIDIAN_DISABLE_LEGACY_IMPORT: '1' };
delete env.MERIDIAN_TOKEN;
delete env.MERIDIAN_LEGACY_DB;
delete env.MERIDIAN_EVERYTHING_DLL;
const child = spawn(path.join(dir, 'meridian-server' + ext),
  ['--root', 'share', '--data-dir', 'data', '--host', '127.0.0.1', '--port', '0'],
  {
    cwd: tmp,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
const closed = once(child, 'close');
let output = '';
child.stdout.on('data', chunk => { output += chunk; });
try {
  for (let i = 0; i < 200 && !output.includes('http://127.0.0.1:') && child.exitCode === null; i++) {
    await delay(50);
  }
  const base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, output);
  const get = uri => fetch(base + uri, { signal: AbortSignal.timeout(10000) });
  const index = await (await get('/')).text();
  const entry = index.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(entry, 'missing embedded entry point');
  assert.equal((await get(entry)).status, 200);
  assert.equal((await get('/favicon.svg')).status, 200);
  assert.equal((await get('/demo/covers/cover-01.jpg')).status, 404);
  assert.equal((await get('/pdf-assets/cmaps/78-H.bcmap')).status, has('books') ? 200 : 404);
  const mediaSources = await get('/api/media/sources');
  assert.equal(mediaSources.status, has('library') || has('videos') ? 200 : 404, 'media/sources');
  if (mediaSources.status === 200) {
    const sources = await mediaSources.json();
    assert.equal(sources.scan?.runId, 0, '新库默认 scan.runId 应为 0');
  }
  const fileIndex = await get('/api/search/index');
  assert.equal(fileIndex.status, 200, 'search/index');
  const fileIndexStatus = await fileIndex.json();
  assert.equal(
    fileIndexStatus.everythingCompiled,
    has('everything') && process.platform === 'win32',
    'search/index everythingCompiled',
  );
  assert.equal(
    fileIndexStatus.everythingAvailable,
    false,
    'search/index 未显式提供 MERIDIAN_EVERYTHING_DLL 时不得自动加载 Everything',
  );
  const everythingSearch = await get('/api/files/search?q=meridian&engine=everything&limit=5');
  assert.equal(everythingSearch.status, 200, 'files/search engine=everything');
  const everythingResult = await everythingSearch.json();
  assert.equal(everythingResult.engine, 'none', 'Everything 不可用时不得回退目录扫描');
  assert.deepEqual(everythingResult.items, [], 'Everything 不可用时应返回空结果');
  assert.equal(everythingResult.total, 0);
  assert.equal(everythingResult.truncated, false);
  assert.ok(everythingResult.notice, 'Everything 不可用时应给出替代提示');
  for (const [route, feature] of Object.entries({
    files: 'files', 'media/videos': 'videos', 'media/folder?path=': 'videos',
    downloads: 'downloads', 'parse-items': 'downloads', 'library/scan': 'library',
    clipboard: 'clipboard', books: 'books',
  })) {
    assert.equal((await get('/api/' + route)).status, has(feature) ? 200 : 404, route);
  }
  console.log(plan.name + ' OK');
} finally {
  child.kill();
  await closed;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
