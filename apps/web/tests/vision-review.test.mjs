import test from 'node:test';
import assert from 'node:assert/strict';
import { MockPicoChannel } from '../src/modules/vision/actions/serial.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { rehearseTracking } from '../src/modules/vision/factory/demo.ts';
import { starterFlow } from '../src/modules/vision/factory/flow.ts';
import { rehearseFlow } from '../src/modules/vision/factory/flowRehearsal.ts';
import { RunJournal, MAX_FRAMES } from '../src/modules/vision/factory/review/journal.ts';
import { regress, compare, boxesChanged, replay, diagnose, originalProgram } from '../src/modules/vision/factory/review/regression.ts';
import { archiveScope, hideImages } from '../src/modules/vision/factory/review/archive.ts';
import { collectRecorded } from '../src/modules/vision/factory/review/sample.ts';

const labels = ['target', 'result', 'login'];
const base = defaultSettings(target, labels);
const project = { id: 'demo', revision: 4, classes: labels, images: [] };
const meta = { projectId: 'demo', revision: 4, source: 'video', group: 'video-01',
  inference: { modelId: 'model-a', ocr: true, confidence: .3, backend: 'onnx' } };
const box = (classId, x = .5) => ({ classId, x, y: .5, w: .1, h: .1, confidence: .92 });
const signal = () => new AbortController().signal;
const model = (changes = {}) => compile(target, { ...base, ...changes }, labels).program;
const picture = new Blob(['test'], { type: 'image/jpeg' });

async function harness({ keep = false, program = model(), hardware = false } = {}) {
  const records = [];
  let time = 15500;
  const now = () => time;
  const port = new MockPicoChannel({ now });
  const journal = new RunJournal(program, { ...meta, keepImages: keep }, (r) => records.push(r));
  const run = new FactoryRun(program, hardware ? 'pico' : 'mock', () => {}, now, journal);
  const input = (id, boxes = [], patch = {}) => ({
    live: hardware, running: true, hasLiveTrack: () => true, checkingText: false, frameId: id,
    dimensions: { width: 640, height: 360 },
    observation: { detections: boxes, capturedAt: time - 8, latencyMs: 7, reason: 'redact-me', backend: 'onnx',
      texts: [{ text: 'do-not-save-ocr', confidence: .8 }], blocked: false },
    image: { frameId: id, capturedAt: time - 8, blob: picture, ...patch },
  });
  await run.connect(input(10), async () => port);
  run.arm(2);
  function show(id, boxes, patch = {}, elapsed = 100) {
    time += elapsed;
    return run.observe(input(id, boxes, patch));
  }
  return { records, run, port, show, advance: (ms) => { time += ms; } };
}

async function success(keep = false) {
  const h = await harness({ keep });
  await h.show(11, [box(0)]);
  await h.show(12, [box(0)]);
  await h.show(13, [box(1)]);
  assert.equal(h.records.length, 1);
  return h.records[0];
}

test('metadata-only capture is bounded, excludes OCR, images, group names and serial secrets', async () => {
  const h = await harness({ hardware: true });
  await h.show(11, [{ ...box(0), extra: 'drop-extra' }]);
  await h.show(11, [box(0)]);
  await h.show(12, [box(0)]);
  await h.show(13, [box(1)]);
  h.run.stop('late');
  assert.equal(h.records.length, 1);
  const record = h.records[0];
  assert.deepEqual(record.frames.map((f) => f.id), [11, 12, 13]);
  assert.equal(record.imageBytes, 0);
  assert.equal(record.group, undefined);
  assert.equal(record.events.find((e) => e.kind === 'verified').commandFrame, 12);
  for (const text of ['do-not-save-ocr', 'redact-me', 'drop-extra', h.port.session, h.port.nonce, ...h.port.usedTokens]) {
    assert.equal(JSON.stringify(record).includes(text), false);
  }
  assert.equal((await replay(record, originalProgram(record), signal())).mode, 'mock');
});

test('ACK attribution follows its action frame even when newer pictures precede the reply', async () => {
  const h = await harness({ hardware: true });
  let ack;
  const respond = h.port.respond.bind(h.port);
  h.port.respond = (frame) => { ack = respond(frame); return null; };
  await h.show(11, [box(0)]);
  const pending = h.show(12, [box(0)]);
  await h.show(13, [box(1)]);
  h.advance(50);
  for (const fn of h.port.handlers) fn(ack);
  await pending;
  await h.show(14, [box(1)]);
  const record = h.records[0];
  const reply = record.events.find((e) => e.kind === 'ack');
  assert.equal(reply.frame, 12);
  assert.equal(reply.latency, 150);
  assert.equal(record.frames[2].phase, 'sending');
  assert.equal(record.events.find((e) => e.kind === 'verified').frame, 14);
});

test('capture requires opt-in, exact ID, timestamp and JPEG; old pictures yield to recent ones', async () => {
  const h = await harness({ keep: true });
  await h.show(11, [], { frameId: 9 });
  await h.show(12, [], { capturedAt: 1 });
  await h.show(13, [], { blob: new Blob(['wrong']) });
  const blob = new Blob([new Uint8Array(8 * 1024 * 1024)], { type: 'image/jpeg' });
  for (let i = 14; i <= 16; i++) await h.show(i, [], { blob });
  h.run.stop();
  const record = h.records[0];
  assert.deepEqual(record.frames.filter((f) => f.image).map((f) => f.id), [15, 16]);
  assert.equal(record.imageBytes, 16 * 1024 * 1024);
  let calls = 0;
  await assert.rejects(replay(record, model(), signal(), async () => { calls++; }), /每一帧/);
  assert.equal(calls, 0);
});

test('safety events purge retained pictures and disallow regression and annotation', async () => {
  const h = await harness({ keep: true });
  await h.show(11, [box(0)]);
  await h.show(12, [box(2)]);
  const item = h.records[0];
  assert.equal(item.restricted, true);
  assert.equal(item.frames.length, 1);
  assert.equal(item.frames[0].image, undefined);
  assert.equal(item.imageBytes, 0);
  assert.match(diagnose(item).reason, /安全/);
  const [bad, good] = await regress([item, await success()], null, signal());
  assert.equal(bad.status, 'insufficient');
  assert.equal(good.status, 'same');
  await assert.rejects(collectRecorded(item, item.frames[0], project, signal(), {}, () => {}), /缺少/);
});

test('excess frames never report a successful regression with only a prefix', async () => {
  const h = await harness();
  for (let i = 0; i <= MAX_FRAMES; i++) await h.show(i + 20, [], {}, 20);
  h.run.stop();
  const item = h.records[0];
  assert.equal(item.frames.length, MAX_FRAMES);
  assert.ok(item.truncated);
  await assert.rejects(replay(item, model(), signal()), /不完整/);
});

test('original DNF and generic workflow snapshots replay offline, scoped track IDs alone do not trigger differences', async () => {
  const rows = [];
  const record = (p) => new RunJournal(p, { ...meta, source: 'demo', keepImages: true }, (r) => rows.push(r));
  await rehearseTracking(record);
  const flow = starterFlow(target, base);
  const { program } = compile(target, base, labels, flow);
  await rehearseFlow(program, base, new Set(), record);
  flow.nodes[0].title = 'mutated';
  assert.notEqual(rows[1].flow.nodes[0].title, 'mutated');
  const results = await regress(rows, null, signal());
  assert.deepEqual(results.map((r) => r.status), ['same', 'same']);
  assert.deepEqual(results.map((r) => r.verified), [2, 1]);
  const other = structuredClone(rows[0]);
  for (const f of other.frames) {
    f.target += 9;
    for (const t of f.tracks) t.id += 9;
  }
  assert.equal(compare(rows[0], other).status, 'same');
});

test('a configuration change identifies the earliest changed decision; source is untouched', async () => {
  const item = await success();
  const before = JSON.stringify(item);
  const [change] = await regress([item], model({ confidence: .95 }), signal());
  assert.equal(change.status, 'changed');
  assert.equal(change.first, 11);
  assert.equal(change.sent, 0);
  assert.equal(JSON.stringify(item), before);
  const [delay] = await regress([item], model({ stableFrames: 3 }), signal());
  assert.equal(delay.first, 12);
});

test('alternative model comparisons distinguish geometric drift from action differences and stop on takeover', async () => {
  const item = await success(true);
  const predict = (i) => ({ detections: [box(i === 2 ? 1 : 0)], latencyMs: 8, texts: [], blocked: false });
  let i = 0;
  const [same] = await regress([item], null, signal(), async () => predict(i++));
  assert.equal(i, 3);
  assert.equal(same.boxChanges, 0);
  assert.equal(same.status, 'same');
  let n = 0;
  const [shift] = await regress([item], null, signal(), async () => {
    const result = predict(n++);
    result.detections[0].x = .6;
    return result;
  });
  assert.equal(shift.status, 'same');
  assert.equal(shift.boxChanges, 3);
  assert.equal(shift.firstBox, 11);
  let attempts = 0;
  const [unsafe] = await regress([item], null, signal(), async () => {
    attempts++;
    return { ...predict(0), texts: [{ text: '验证码' }] };
  });
  assert.equal(attempts, 1);
  assert.equal(unsafe.status, 'insufficient');
  assert.equal(boxesChanged([box(0), box(1)], [box(1), box(0, .51)]), false);
  assert.equal(boxesChanged([box(0)], [box(1)]), true);
});

test('re-inference cancellation is checked both before and after inference', async () => {
  const item = await success(true);
  const controller = new AbortController();
  let calls = 0;
  const predict = async () => { calls++; controller.abort(); return {}; };
  await assert.rejects(regress([item], null, controller.signal, predict), /abort/i);
  await assert.rejects(regress([item], null, controller.signal, predict), /abort/i);
  assert.equal(calls, 1);
});

test('a failed verification points back to the precise frame which triggered the command', async () => {
  const h = await harness();
  await h.show(11, [box(0)]);
  await h.show(12, [box(0)]);
  for (let i = 13; i < 18; i++) await h.show(i, [box(0)], {}, 1000);
  const item = h.records[0];
  assert.equal(diagnose(item).frame, 12);
  assert.match(diagnose(item).reason, /缺少画面复核/);
  assert.equal((await regress([item], null, signal()))[0].status, 'same');
});

test('pending sample preserves group and checked boxes, does not modify another project or an existing annotation', async () => {
  const item = await success(true);
  const commits = [];
  const image = { id: 'pending', boxes: [], reviewed: false, group: meta.group };
  const api = {
    async addImage(id, revision, blob, name, group) {
      assert.equal(id, project.id);
      assert.equal(revision, project.revision);
      assert.equal(group, meta.group);
      assert.equal(blob, picture);
      return { image, revision: 5 };
    },
    async saveImage(id, imageId, revision, boxes, reviewed) {
      assert.equal(revision, 5);
      assert.equal(reviewed, false);
      assert.equal(imageId, image.id);
      assert.equal('confidence' in boxes[0], false);
      return { image: { ...image, boxes }, revision: 6 };
    },
  };
  const collect = (p = project, a = api) => collectRecorded(item, item.frames[0], p, signal(), a, (v) => commits.push(v));
  await collect();
  assert.deepEqual(commits.map((v) => v.revision), [5, 6]);
  assert.equal(commits[1].images[0].reviewed, false);
  await assert.rejects(collect({ ...project, id: 'other' }), /缺少/);
  await assert.rejects(collect({ ...project, images: [image] }), /已有样本/);
  const partial = await collect(project, { ...api, saveImage: async () => { throw new Error('conflict'); } });
  assert.match(partial.message, /未写入/);
  assert.equal(commits.length, 3);
});

test('archive keys isolate workspace, project and adapter; quarantined views retain no pixels', async () => {
  assert.equal(new Set([archiveScope('w','a','dnf'),archiveScope('z','a','dnf'),
    archiveScope('w','b','dnf'),archiveScope('w','a','target')]).size,4);
  const item = await success(true);
  const safe = hideImages(item);
  assert.equal(safe.restricted,true);
  assert.equal(safe.imageBytes,0);
  assert.equal(safe.frames.some((f) => f.image),false);
  assert.equal(item.frames[0].image, picture);
});
