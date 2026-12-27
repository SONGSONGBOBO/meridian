import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashFile } from '../src/modules/media-vault/files/hash.ts';
import { transfer } from '../src/modules/media-vault/files/transfer.ts';

test('file fingerprint uses bounded slices, including the last short block', async () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 3, 0x82);
  bytes[bytes.length - 1] = 0x7f;
  const file = new Blob([bytes]);
  const progress = [];
  file.arrayBuffer = () => assert.fail('read the entire file');
  const digest = await hashFile(file, i => progress.push(i));
  assert.equal(digest, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(progress, [49, 99, 100]);
});

test('after losing a response, resume from server offset, with no duplicate bytes', async () => {
  const file = new Blob(['abcdefghijk']);
  const calls = [];
  const status = { id: 'session', offset: 4, chunkBytes: 4 };
  let reconnects = 0;
  let finished = false;
  await transfer(file, {
    open: async () => ({ ...status }),
    async put(id, offset, bytes) {
      assert.equal(id, status.id);
      calls.push([offset, await bytes.text()]);
      status.offset += bytes.size;
      if (offset === 4) throw new Error('response lost');
      return { ...status };
    },
    async reconnect() { reconnects++; },
    async finish() { finished = true; },
    progress() {},
  }, new AbortController().signal);
  assert.deepEqual(calls, [[4, 'efgh'], [8, 'ijk']]);
  assert.equal(reconnects, 1);
  assert.equal(finished, true);
});

test('pause and invalid acknowledgements stop before publication', async () => {
  const file = new Blob(['abcdef']);
  const controller = new AbortController();
  const io = {
    open: async () => ({ id: 'one', offset: 0, chunkBytes: 4 }),
    put: async () => ({ id: 'one', offset: 3, chunkBytes: 4 }),
    finish: () => assert.fail('unexpected finish'),
    progress() {},
    reconnect(e) { throw e; },
  };
  await assert.rejects(transfer(file, io, controller.signal), /未确认/);
  io.progress = () => controller.abort();
  await assert.rejects(transfer(file, io, controller.signal), { name: 'AbortError' });
});

test('retrying a lost completion is idempotent and offline retries are bounded', async () => {
  let tries = 0;
  const io = {
    open: async () => { tries++; throw new Error('network'); },
    reconnect() {}, progress() {},
  };
  const file = new Blob(['a']);
  await assert.rejects(transfer(file, io, new AbortController().signal), /network/);
  assert.equal(tries, 4);
  io.open = async () => ({ id: 'one', offset: 1, chunkBytes: 4, result: { size: 1 } });
  await transfer(file, io, new AbortController().signal);
});
