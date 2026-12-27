import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { invalidation } from '../src/hooks/eventPolicy.ts';
import { canSubmitFile, scopeUnavailable } from '../src/modules/media-vault/files/fileEditPolicy.ts';

test('progress refreshes the queue without running any of eight active duplicate checks', async () => {
  const client = new QueryClient();
  let queue = 0;
  let checks = 0;
  const observe = (queryKey, queryFn) => {
    client.setQueryData(queryKey, 0);
    const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: 30000 });
    return observer.subscribe(() => {});
  };
  const dispose = [observe(['downloads'], async () => ++queue)];
  try {
    for (let i = 0; i < 8; i++) {
      dispose.push(observe(['downloads', 'check', i, 'best', 'Downloads'], async () => ++checks));
    }
    for (let i = 0; i < 10; i++) {
      await client.invalidateQueries(invalidation('download', ['downloads']));
    }
    assert.equal(queue, 10);
    assert.equal(checks, 0);
    await client.invalidateQueries(invalidation('dedup', ['downloads', 'check']));
    assert.equal(checks, 8);
  } finally {
    dispose.forEach(fn => fn());
    client.clear();
  }
});

test('an edit needs a successful read, including when the draft is empty', () => {
  const state = { busy: false, loadingContent: false, isDelete: false, isEdit: true, version: null, name: 'a.txt' };
  assert.equal(canSubmitFile(state), false);
  assert.equal(canSubmitFile({ ...state, loadingContent: true, version: 'old' }), false);
  assert.equal(canSubmitFile({ ...state, version: 'valid' }), true);
  assert.equal(canSubmitFile({ ...state, isEdit: false }), true);
  assert.equal(canSubmitFile({ ...state, isEdit: false, name: '  ' }), false);
  assert.equal(canSubmitFile({ ...state, busy: true, isDelete: true }), false);
});

test('a revoked or missing directory must not render cached rows or write controls', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryKey = ['files', 'list', '@root/old'];
  client.setQueryData(queryKey, { entries: ['old.txt'], writable: true });
  try {
    await assert.rejects(client.fetchQuery({ queryKey, queryFn: async () => { throw Object.assign(new Error(), { status: 404 }); } }));
    const state = client.getQueryState(queryKey);
    assert.equal(state.data.writable, true);
    assert.equal(scopeUnavailable(state.error.status), true);
    assert.equal(scopeUnavailable(403), true);
    assert.equal(scopeUnavailable(500), false);
  } finally {
    client.clear();
  }
});

import { explainError, waitSeconds } from '../src/modules/media-vault/downloads/parsePolicy.ts';

test('parse countdown respects the site cooldown and never shows negative seconds', () => {
  assert.equal(waitSeconds(1000, 2001), 2);
  assert.equal(waitSeconds(1000, 3000, 31000), 30);
  assert.equal(waitSeconds(3000, 2000, null), 0);
  assert.equal(waitSeconds(0), 0);
});

test('diagnostics distinguish missing helpers from network errors and preserve older errors', () => {
  assert.equal(explainError('network_timeout')[0], '获取网页超时');
  assert.equal(explainError(null, 'ERROR: PhantomJS not found')[0], '缺少 PhantomJS');
  assert.equal(explainError('missing_dependency', 'missing engine')[0], '缺少解析依赖');
  assert.equal(explainError('unknown-kind')[0], '解析失败');
});

import { canPause, canResume, hasCheckpoint, isRunning } from '../src/modules/media-vault/downloads/downloadPolicy.ts';

test('download controls distinguish active work, backoff, retained checkpoints and incompatible data', () => {
  for (const status of ['queued', 'processing', 'verifying', 'resuming', 'downloading', 'retry_wait']) assert.ok(canPause({status}));
  for (const status of ['paused','interrupted','retry_wait']) {
    assert.ok(canResume({status}));
    assert.ok(!isRunning({status}));
    assert.ok(hasCheckpoint({status, engine:'yt-dlp', downloadedBytes:123}));
  }
  for (const status of ['restart_required', 'canceled', 'done', 'pausing']) assert.ok(!canResume({status}));
  assert.ok(!hasCheckpoint({status:'paused',engine:'lux',downloadedBytes:100}));
  assert.ok(!hasCheckpoint({status:'paused',engine:'yt-dlp',downloadedBytes:0}));
});

import { latestScan, scanLabel, scanPercentage } from '../src/modules/media-vault/library/scanPolicy.ts';

test('library scan progress uses real counts and never shows completion before commit', () => {
  const walk = { running: true, revision: 2, visited: 320, indexed: 100, totalFiles: null };
  const indexing = { ...walk, totalFiles: 400, revision: 3 };
  const done = { ...indexing, indexed: 400, revision: 4, running: false, lastResult: { files:400 } };
  assert.equal(scanPercentage(walk), null);
  assert.match(scanLabel(walk), /320/);
  assert.equal(scanPercentage(indexing), 25);
  assert.equal(scanPercentage({...indexing, indexed:400}), 99);
  assert.equal(scanPercentage(done), 100);
  assert.equal(scanPercentage({...done, error:'failed'}), null);
  assert.equal(latestScan(done, walk), done);
  assert.equal(latestScan(undefined, indexing), indexing);
});
