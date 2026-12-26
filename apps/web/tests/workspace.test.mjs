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
