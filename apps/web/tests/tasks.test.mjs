import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytes, diskRate, identity, listTasks, point, rate, ROW_HEIGHT, rowWindow,
} from '../src/modules/tasks/model.ts';

const processes = [
  { name: 'Editor.EXE', pid: 220, birth: '134212345678901234', app: true, session: 1, cpu: 4, io: { read: 0, write: 110 } },
  { name: 'Worker', pid: 240, birth: '134212345678901235', app: false, session: 1, cpu: 20, io: { read: 12, write: 5 } },
  { name: 'System', pid: 4, birth: '0', app: false, session: 0, cpu: null, io: null },
];

test('sorting leaves the snapshot intact and keeps missing counters last', () => {
  const sorted = (key, desc) => listTasks(processes, 'all', '', { key, desc }).items.map(p => p.pid);
  assert.deepEqual(sorted('cpu', true), [240, 220, 4]);
  assert.deepEqual(sorted('cpu', false), [220, 240, 4]);
  assert.deepEqual(sorted('write', true), [220, 240, 4]);
  assert.deepEqual(sorted('read', true), [240, 220, 4]);
  assert.deepEqual(processes.map(p => p.pid), [220, 240, 4]);
});

test('search by name or PID within a category and preserve exact process identity', () => {
  const find = (group, word) => listTasks(processes, group, word, { key: 'pid', desc: false });
  assert.deepEqual(find('app', ' ediTor ').items, [processes[0]]);
  assert.deepEqual(find('background', '240').items, [processes[1]]);
  assert.deepEqual(find('system', '240').items, []);
  assert.deepEqual(find('system', '240').counts, { all: 3, app: 1, background: 1, system: 1 });
  assert.notEqual(identity(processes[0]), identity({ ...processes[0], birth: processes[1].birth }));
});

test('virtual window has bounded rows and preserves total scroll height', () => {
  for (const count of [0, 5, 12000]) {
    for (const scroll of [0, 290, 14530, 12000 * ROW_HEIGHT]) {
      const { start, end, before, after } = rowWindow(count, scroll, 510);
      assert.ok(start >= 0 && end >= start && end <= count);
      assert.ok(end - start <= Math.ceil(510 / ROW_HEIGHT) + 11);
      assert.equal(before + after + (end - start) * ROW_HEIGHT, count * ROW_HEIGHT);
    }
  }
});

test('unavailable throughput stays distinct from zero, and only known volumes are summed', () => {
  const s = { disks: [{ rate: null }], cpu: null, totalMemory: 200, availableMemory: 40, network: null };
  assert.deepEqual(point(s), { cpu: null, memory: 80, disk: null, network: null });
  s.disks.push({ rate: { read: 200, write: 5 } }, { rate: { read: 0, write: 22 } });
  assert.deepEqual(diskRate(s), { read: 200, write: 27 });
  assert.equal(rate(null), '—');
  assert.equal(rate(0), '0 B/s');
  assert.equal(bytes(2 ** 30), '1.0 GB');
});
