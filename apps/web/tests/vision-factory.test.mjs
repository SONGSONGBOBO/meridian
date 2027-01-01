import test from 'node:test';
import assert from 'node:assert/strict';
import { MockPicoChannel, SerialProtocolSession } from '../src/modules/vision/actions/serial.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { compile, defaultSettings, readSettings, storageKey } from '../src/modules/vision/factory/program.ts';
import { FactoryRun, RUN_MS, VERIFY_MS } from '../src/modules/vision/factory/run.ts';
import { rehearseDnf } from '../src/modules/vision/factory/demo.ts';

const classes = ['enemy', 'skill_cooldown', 'player', 'skill_ready', 'verification_required',
  'scene_dungeon', 'scene_result', 'target', 'result'];
const base = defaultSettings(dnf, classes);
const box = (id, x, y, h = 0.1, confidence = 0.93) => ({ classId: id, x, y, w: 0.06, h, confidence });
const room = box(5, 0.5, 0.5);
const player = box(2, 0.4, 0.5, 0.2);
const enemy = box(0, 0.56, 0.55);
const ready = box(3, 0.7, 0.9);
const cooldown = box(1, 0.7, 0.9);
const good = [player, enemy, ready, room];
const after = [player, enemy, cooldown, room];
const obs = (detections = good, extra = {}) => ({
  detections, texts: [], blocked: false, latencyMs: 5, ...extra,
});

function makeProgram(partial = {}, adapter = dnf) {
  const result = compile(adapter, { ...defaultSettings(adapter, classes), ...partial }, classes);
  assert.ok(result.program, result.error);
  return result.program;
}

function harness(options = {}) {
  let clock = 10_000;
  let frame = 0;
  const channel = new MockPicoChannel({ now: () => clock });
  const reports = [];
  const run = new FactoryRun(options.program ?? makeProgram(), options.mode ?? 'pico',
    (report) => reports.push(report), () => clock);
  const input = (detections, patch = {}) => ({
    running: true, live: true, hasLiveTrack: () => true, checkingText: false,
    frameId: ++frame, observation: obs(detections, { capturedAt: clock }), ...patch,
  });
  const observe = async (detections, patch, ms = 200) => {
    clock += ms;
    await run.observe(input(detections, patch));
  };
  const start = async (limit = 3) => {
    await run.connect(input(), async () => channel);
    assert.equal(run.report.phase, 'ready');
    run.arm(limit);
  };
  return { channel, run, reports, start, input, observe, advance: (ms) => { clock += ms; } };
}

test('recipe binds by name, rejects ambiguous or unsafe edits and never restores run state', () => {
  assert.equal(base.bindings.player, 'player');
  assert.equal(defaultSettings(dnf, ['主角', '玩家']).bindings.player, '');
  assert.equal(defaultSettings(dnf, ['主角', '怪物']).bindings.enemy, '怪物');
  assert.notEqual(storageKey('a', dnf), storageKey('b', dnf));
  assert.notEqual(storageKey('a', dnf), storageKey('a', target));
  for (const patch of [
    { bindings: { ...base.bindings, ready: 'verification_required' } },
    { bindings: { ...base.bindings, ready: 'player' } },
    { bindings: { ...base.bindings, ready: 'missing' } },
    { stableFrames: 1 }, { confidence: NaN }, { slot: { x: -1, y: 0.3 } },
    { action: { kind: 'keyTap', key: 'KeyD', holdMs: 60 }, move: true },
    { action: { ...base.action, extra: 'script' } },
    { action: { kind: 'mouseClick', button: 'left', holdMs: 60 } },
  ]) assert.equal(compile(dnf, { ...base, ...patch }, classes).program, null);
  const restored = readSettings('a', dnf, classes, {
    getItem: () => JSON.stringify({ ...base, limit: 80, armed: true, token: 'discard' }),
  });
  assert.deepEqual(restored, base);
  assert.deepEqual(readSettings('a', dnf, classes, { getItem: () => 'broken' }), base);
});

test('DNF uses foot position, prefers same lane, rejects ambiguous slots, verifies the exact skill', () => {
  const { inspect } = makeProgram({ move: true });
  const decision = (boxes) => inspect(obs(boxes)).decision;
  assert.equal(decision(good).step.action.key, 'KeyQ');
  assert.equal(decision([...good, box(0, 0.41, 0.3)]).step.action.key, 'KeyQ');
  assert.equal(decision([player, box(0, 0.67, 0.55), ready, room]).step.action.key, 'KeyD');
  assert.equal(decision([player, box(0, 0.1, 0.55), ready, room]).step.action.key, 'KeyA');
  assert.equal(decision([player, box(0, 0.1, 0.28), ready, room]).step.action.key, 'KeyW');
  assert.equal(decision([player, box(0, 0.88, 0.72), ready, room]).step.action.key, 'KeyS');
  for (const boxes of [good.slice(0, 3), [...good, player], after, [...good, cooldown],
    [...good, box(3, 0.8, 0.9)], [player, enemy, { ...ready, confidence: 0.65 }, room]]) {
    assert.equal(decision(boxes).kind, 'wait');
  }
  for (const box of [{ ...player, x: NaN }, { ...enemy, y: 1 }, { ...ready, classId: 100 }]) {
    assert.equal(decision([...good, box]).kind, 'stop');
  }
  const pinned = makeProgram({ slot: { x: 0.7, y: 0.9 } });
  const step = pinned.inspect(obs([...good, box(1, 0.8, 0.9)])).decision.step;
  assert.equal(step.verify(pinned.inspect(obs([room, box(1, 0.8, 0.9)])).view), false);
  assert.equal(step.verify(pinned.inspect(obs([...after, box(3, 0.8, 0.9)])).view), true);
  assert.equal(step.verify(pinned.inspect(obs([...after, ready])).view), false);
  assert.equal(decision([...good, box(6, 0.5, 0.5)]).kind, 'stop');
  assert.equal(inspect(obs(good, { texts: [{ text: '返回 城镇' }] })).decision.kind, 'stop');
});

test('the built-in ten-frame rehearsal uses three verified mock actions', async () => {
  const result = await rehearseDnf();
  assert.equal(result.mode, 'mock');
  assert.equal(result.phase, 'complete');
  assert.equal(result.sent, 3);
  assert.equal(result.verified, 3);
  assert.deepEqual(result.history.map((entry) => entry.detail.match(/轻触 (.)/)?.[1]).filter(Boolean),
    ['S', 'D', 'Q']);
});

test('authorization is isolated from subsequent edits to the same configuration and labels', async () => {
  const labels = [...classes];
  const settings = defaultSettings(dnf, labels);
  const { program } = compile(dnf, settings, labels);
  const { start, observe, channel, run } = harness({ program });
  await start(1);
  settings.action.key = 'KeyR';
  settings.confidence = 0.95;
  labels[2] = 'verification_required';
  await observe();
  await observe();
  assert.deepEqual(channel.acceptedActions, [base.action]);
  run.stop();
});

test('one device action after authorization and distinct stable frames, ACK alone never completes', async () => {
  const { run, observe, channel, input, advance } = harness();
  await run.connect(input(), async () => channel);
  await observe();
  await observe();
  assert.equal(channel.acceptedActions.length, 0);
  run.arm(1);
  advance(100);
  const first = input();
  await run.observe(first);
  await run.observe(first);
  await observe(good, { checkingText: true });
  assert.equal(channel.acceptedActions.length, 0);
  await observe([]);
  await observe();
  await observe([player, { ...enemy, x: 0.28 }, ready, room]);
  assert.equal(channel.acceptedActions.length, 0);
  await observe();
  await observe();
  assert.equal(run.report.phase, 'verify');
  assert.equal(run.report.verified, 0);
  assert.deepEqual(channel.acceptedActions, [base.action]);
  await observe(good);
  await observe([player, enemy, box(1, 0.4, 0.9), room]);
  assert.equal(run.report.phase, 'verify');
  await observe(after);
  assert.equal(run.report.phase, 'complete');
  assert.equal(run.report.verified, 1);
  assert.equal(channel.closed, true);
  await observe(good);
  await observe(good);
  assert.equal(channel.acceptedActions.length, 1);
});

test('generic adapter accepts an allowlisted mouse click, waits for a real transition', async () => {
  const action = { kind: 'mouseClick', button: 'left', holdMs: 45 };
  const { run, start, observe, channel } = harness({ program: makeProgram({ action }, target) });
  const trigger = box(7, 0.3, 0.4);
  const result = box(8, 0.4, 0.4);
  await start();
  await observe([trigger, result]);
  await observe([trigger]);
  await observe([trigger]);
  assert.deepEqual(channel.acceptedActions, [action]);
  await observe([trigger, result]);
  assert.equal(run.report.phase, 'verify');
  await observe([result]);
  assert.equal(run.report.phase, 'complete');
});

test('no real port on replay or simulated runs, cannot reuse arming or exceed the budget', async () => {
  let ports = 0;
  for (const mode of ['pico', 'mock']) {
    const { run, input } = harness({ mode });
    await run.connect(input(good, { live: false }), async () => { ports++; throw Error(); });
    assert.equal(run.report.phase, mode === 'mock' ? 'ready' : 'stopped');
    run.arm(6);
    assert.equal(run.report.phase, 'stopped');
  }
  assert.equal(ports, 0);
  const { run, start, observe, channel } = harness({ program: makeProgram({ move: true }) });
  await start(1);
  const far = [player, box(0, 0.69, 0.55), ready, room];
  await observe(far);
  await observe(far);
  run.arm(5);
  await observe(far);
  assert.equal(run.report.verified, 0);
  await observe(good);
  assert.equal(run.report.phase, 'stopped');
  assert.equal(run.report.verified, 1);
  assert.equal(channel.acceptedActions.length, 1);
});

test('time limits, lost visibility, stale, missing, reordered and blocked evidence disarm without retries', async () => {
  for (const patch of [
    { running: false }, { live: false }, { hasLiveTrack: () => false }, { observation: null }, { frameId: 0 },
    { observation: obs(good, { capturedAt: 1 }) }, { observation: obs() },
    { observation: obs(good, { capturedAt: 10_199, blocked: true }) },
    { observation: obs([...good, box(4, 0.7, 0.8, 0.1, 0.01)], { capturedAt: 10_199 }) },
    { observation: obs(good, { capturedAt: 10_199, texts: [{ text: '登录 sensitive' }] }) },
  ]) {
    const { run, channel, start, observe } = harness();
    await start();
    await observe(good, patch);
    assert.equal(run.report.phase, 'stopped');
    assert.equal(channel.closed, true);
    assert.equal(JSON.stringify(run.report).includes('sensitive'), false);
  }
  const quiet = harness();
  await quiet.start();
  quiet.advance(2_001);
  assert.equal(quiet.run.check(), false);
  const timeout = harness();
  await timeout.start();
  for (let i = 0; i < RUN_MS / 1_000; i++) await timeout.observe([], {}, 1_000);
  assert.match(timeout.run.report.detail, /时限/);
  const unverified = harness();
  await unverified.start();
  await unverified.observe();
  await unverified.observe();
  for (let i = 0; i < VERIFY_MS / 1_000; i++) await unverified.observe(good, {}, 1_000);
  assert.match(unverified.run.report.detail, /不会重试/);
  assert.equal(unverified.channel.acceptedActions.length, 1);
});

test('stop wins over a late port selection, in-flight ACK and disconnected write', async () => {
  const pending = harness();
  let resolve;
  const open = pending.run.connect(pending.input(), () => new Promise((done) => { resolve = done; }));
  pending.run.stop('急停');
  resolve(pending.channel);
  await open;
  assert.equal(pending.channel.closed, true);
  assert.equal(pending.channel.framesReceived.length, 0);

  const { run, channel, start, observe } = harness();
  await start();
  await observe();
  const sending = observe();
  assert.equal(run.report.phase, 'sending');
  run.stop('急停');
  await sending;
  assert.equal(run.report.detail, '急停');
  assert.equal(run.report.verified, 0);
  const dropped = harness();
  await dropped.start();
  await dropped.channel.close();
  await dropped.observe();
  await dropped.observe();
  assert.equal(dropped.run.report.phase, 'stopped');
  assert.equal(dropped.channel.acceptedActions.length, 0);
});

test('an observation captured before the ACK cannot confirm a skill or become a second action', async () => {
  const { run, start, observe, advance, channel } = harness();
  await start();
  const write = channel.write.bind(channel);
  let deliver;
  channel.write = async (bytes) => {
    await new Promise((resolve) => { deliver = resolve; });
    return write(bytes);
  };
  await observe();
  const sending = observe();
  await observe(good);
  await observe(after);
  advance(200);
  deliver();
  await sending;
  assert.equal(run.report.phase, 'verify');
  await observe(after, { observation: obs(after, { capturedAt: 10_900 }) });
  assert.equal(run.report.phase, 'verify');
  await observe(after);
  assert.equal(run.report.phase, 'complete');
  assert.equal(channel.acceptedActions.length, 1);
});

test('no stale authorization or input after the capture track goes away', async () => {
  const { run, channel, input, advance, observe } = harness();
  await run.connect(input(), async () => channel);
  advance(400);
  run.arm(3);
  await observe(good, { observation: obs(good, { capturedAt: 10_300 }) });
  await observe();
  assert.equal(channel.acceptedActions.length, 0);
  await observe(good, { hasLiveTrack: () => false });
  assert.equal(channel.acceptedActions.length, 0);
  assert.equal(channel.closed, true);
  assert.equal(run.report.phase, 'stopped');
});

test('timeouts release a stalled Web Serial write even before the writer settles', { timeout: 1500 }, async () => {
  const stall = () => new Promise(() => {});
  const first = new MockPicoChannel();
  const connect = new SerialProtocolSession(first, { handshakeTimeoutMs: 20 });
  first.write = stall;
  await assert.rejects(connect.handshake(), /握手超时/);
  await connect.disconnect();
  const second = new MockPicoChannel();
  const send = new SerialProtocolSession(second, { ackTimeoutMs: 20 });
  await send.handshake();
  second.write = stall;
  await assert.rejects(send.sendAction(base.action), /ACK 超时/);
  assert.equal(send.ready, false);
  await send.disconnect();
});
