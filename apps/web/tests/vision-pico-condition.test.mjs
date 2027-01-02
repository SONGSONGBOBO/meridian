import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actionSignature, encodeFrame } from '../src/modules/vision/actions/protocol.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { FactoryRun, budgetProblem, maxActionUses, programBudget } from '../src/modules/vision/factory/run.ts';
import { RunJournal } from '../src/modules/vision/factory/review/journal.ts';
import { originalProgram } from '../src/modules/vision/factory/review/regression.ts';
import {
  HOLD_DEFAULT_DETECTION_HZ, HOLD_MIN_DETECTION_HZ, HOLD_RECOMMENDED_DETECTION_HZ,
  HoldCadencePolicy, holdCadenceBlocked, holdCadenceRequired,
} from '../src/modules/vision/factory/holdCadence.ts';
import { LocalDriver, prepareGrant, stateActionFor } from '../src/modules/vision/pico/driver.ts';
import { baseGesture, loadBindings, problem } from '../src/modules/vision/pico/gestures.ts';
import { v2Limits, v3Limits } from '../src/modules/vision/pico/capabilities.ts';

const SERIAL = '000000000000C0DE';
const V3_CAPS = ['keyTap', 'mouseClick', 'pointClick', 'status', 'heldState'];
const V2_CAPS = ['keyTap', 'mouseClick', 'pointClick', 'status'];
const action = { kind: 'keyTap', key: 'KeyD', holdMs: 60 };
const id = actionSignature(action);
const holdGesture = { ...baseGesture(action), untilChanged: true };
const bindings = { [id]: holdGesture };

function probe(kind = 'v3') {
  return kind === 'v3'
    ? { device: { port: 'COM7', serial: SERIAL, hid: true },
        firmware: 'mrv1-rust-ram-3', latencyMs: 1, capabilities: [...V3_CAPS], limits: { ...v3Limits } }
    : { device: { port: 'COM7', serial: SERIAL, hid: true },
        firmware: 'mrv1-rust-ram-2', latencyMs: 1, capabilities: [...V2_CAPS], limits: { ...v2Limits } };
}

function targetProgram(settings = {}, limits = v3Limits) {
  const classes = ['target', 'result', 'verification_required'];
  const compiled = compile(target, { ...defaultSettings(target, classes), stableFrames: 2, ...settings },
    classes, undefined, undefined, undefined, limits);
  assert.ok(compiled.program, compiled.error);
  return compiled.program;
}

function makeDriver({ probeValue = probe(), limits, gestureBindings = bindings, onInvoke } = {}) {
  const calls = [];
  const lost = [];
  let seq = 0;
  const invoke = async (name, payload) => {
    calls.push({ name, payload });
    const custom = await onInvoke?.(name, payload);
    if (custom !== undefined) return custom;
    if (name === 'vision_pico_probe') return structuredClone(probeValue);
    if (name === 'vision_pico_begin') return 'grant';
    if (name === 'vision_pico_poll') return { ready: true, stopped: false, heartbeat: 1 };
    if (name === 'vision_pico_send') return ++seq;
    if (name === 'vision_pico_renew' || name === 'vision_pico_stop') return undefined;
    throw Error('unexpected native command ' + name);
  };
  const driver = new LocalDriver({
    captureId: 'cap', serial: SERIAL, invoke, bindings: gestureBindings, limits,
  }, (reason) => lost.push(reason), () => {});
  const call = (name) => calls.filter((entry) => entry.name === 'vision_pico_' + name);
  return { driver, calls, call, lost };
}

function runFixture({ program, gestureBindings = bindings, limits = v3Limits, probeValue = probe(), onInvoke,
  sendDelayMs = 0 } = {}) {
  let clock = 10_000;
  let frameId = 0;
  let native = 100;
  let seq = 0;
  const calls = [];
  const invoke = async (name, payload) => {
    calls.push({ name, payload });
    const custom = await onInvoke?.(name, payload);
    if (custom !== undefined) return custom;
    if (name === 'vision_pico_probe') return structuredClone(probeValue);
    if (name === 'vision_pico_begin') return 'grant';
    if (name === 'vision_pico_poll') return { ready: true, stopped: false, heartbeat: 1 };
    if (name === 'vision_pico_send') {
      clock += sendDelayMs;
      return ++seq;
    }
    if (name === 'vision_pico_renew' || name === 'vision_pico_stop') return undefined;
    throw Error('unexpected native command ' + name);
  };
  const run = new FactoryRun(program, 'pico', () => {}, () => clock);
  const frame = (classes = [], options = {}) => {
    clock += options.ms ?? 100;
    frameId++;
    native++;
    const capturedAt = options.capturedAt ?? clock;
    const detections = classes.map((classId, index) => ({
      classId, x: options.x ?? 0.25 + index * 0.08, y: options.y ?? 0.5,
      w: 0.1, h: 0.1, confidence: 0.95,
    }));
    const local = {
      captureId: 'cap', serial: SERIAL, invoke, bindings: gestureBindings, limits,
      ...(options.local ?? {}),
    };
    return {
      local, live: true, running: true, hasLiveTrack: () => true, checkingText: false,
      frameId, image: { frameId, capturedAt, nativeFrame: options.nativeFrame ?? native },
      dimensions: { width: 800, height: 450 },
      observation: { capturedAt, latencyMs: 1, blocked: false, texts: [], detections, ...(options.observation ?? {}) },
      ...(options.patch ?? {}),
    };
  };
  const call = (name) => calls.filter((entry) => entry.name === 'vision_pico_' + name);
  return {
    run, calls, call, frame, local: { captureId: 'cap', serial: SERIAL, invoke, bindings: gestureBindings, limits },
    advance: (ms) => { clock += ms; },
  };
}

function dnfMovementFixture() {
  const labels = ['player', 'enemy', 'skill_ready', 'skill_cooldown'];
  const settings = { ...defaultSettings(dnf, labels), stableFrames: 2, move: true };
  const compiled = compile(dnf, settings, labels, undefined, undefined, undefined, v3Limits);
  assert.ok(compiled.program, compiled.error);
  const movement = { kind: 'keyTap', key: 'KeyD', holdMs: 100 };
  const movementBindings = { [actionSignature(movement)]: { ...baseGesture(movement), untilChanged: true } };
  const fixture = runFixture({ program: compiled.program, gestureBindings: movementBindings });
  let clock = 10_000;
  const classOf = (name) => labels.indexOf(name);
  const battle = (enemyX) => [
    { classId: classOf('player'), x: 0.34, y: 0.55, w: 0.06, h: 0.08, confidence: 0.95 },
    { classId: classOf('enemy'), x: enemyX, y: 0.55, w: 0.06, h: 0.08, confidence: 0.95 },
    { classId: classOf('skill_ready'), x: 0.5, y: 0.9, w: 0.04, h: 0.04, confidence: 0.95 },
  ];
  const frame = (enemyX, ms = 500) => {
    clock += ms;
    const input = fixture.frame([], { ms: 0 });
    input.observation = { ...input.observation, capturedAt: clock, detections: battle(enemyX) };
    input.image = { ...input.image, capturedAt: clock };
    return input;
  };
  const run = new FactoryRun(compiled.program, 'pico', () => {}, () => clock);
  return { run, frame, call: fixture.call };
}

test('untilChanged converts only static non-modifier keys or one mouse button', () => {
  assert.deepEqual(stateActionFor(holdGesture), { kind: 'state', keys: ['KeyD'], button: null });
  const click = { kind: 'mouseClick', button: 'left', holdMs: 60 };
  const buttonGesture = { ...baseGesture(click), untilChanged: true };
  assert.deepEqual(stateActionFor(buttonGesture), { kind: 'state', keys: [], button: 'left' });
  for (const invalid of [
    { ...holdGesture, keys: ['KeyD'], button: 'left' },
    { ...holdGesture, keys: ['ShiftLeft'] },
    { ...holdGesture, held: ['KeyW'] },
    { ...holdGesture, leadMs: 1 },
    { ...holdGesture, twice: true },
    { ...holdGesture, pointer: { kind: 'relative', x: 1, y: 0 } },
    { ...holdGesture, wheel: 1 },
  ]) assert.throws(() => stateActionFor(invalid));
});

test('saved V3 mappings stay recoverable across an unverified V2 fallback', () => {
  const stored = { [id]: holdGesture };
  const storage = { getItem: () => JSON.stringify(stored) };
  assert.equal(loadBindings(storage, 'key', v2Limits), null);
  assert.deepEqual(loadBindings(storage, 'key', v3Limits), stored);
  const panel = readFileSync(new URL('../src/modules/vision/factory/FactoryPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /loadBindings\(window\.localStorage, key, compileLimits\)/);
  assert.match(panel, /loadBindings\(window\.localStorage, key, v3Limits\)/);
  assert.doesNotMatch(panel, /loadBindings\(window\.localStorage, key\)/);
});

test('hold cadence policy boosts the untouched 3 Hz default once and never loops', () => {
  const eligible = { local: true, verifiedV3: true, usesHold: true, modelSelected: true };
  assert.equal(holdCadenceRequired(eligible), true);
  for (const patch of [{ local: false }, { verifiedV3: false }, { usesHold: false }, { modelSelected: false }]) {
    assert.equal(holdCadenceRequired({ ...eligible, ...patch }), false);
  }
  assert.equal(holdCadenceBlocked(true, 3), true);
  assert.equal(holdCadenceBlocked(true, 3.9), true);
  assert.equal(holdCadenceBlocked(true, 4), false);
  assert.equal(holdCadenceBlocked(true, HOLD_RECOMMENDED_DETECTION_HZ), false);
  assert.equal(holdCadenceBlocked(false, 3), false);

  const auto = new HoldCadencePolicy(HOLD_DEFAULT_DETECTION_HZ);
  assert.equal(auto.next({ required: true, busy: false, detectionHz: 3 }), HOLD_RECOMMENDED_DETECTION_HZ);
  assert.equal(auto.next({ required: true, busy: true, detectionHz: 6 }), null);
  assert.equal(auto.next({ required: true, busy: false, detectionHz: 6 }), null);
  assert.equal(auto.next({ required: true, busy: false, detectionHz: 3 }), null);
  assert.equal(auto.next({ required: false, busy: false, detectionHz: 3 }), null);
  assert.equal(auto.next({ required: true, busy: false, detectionHz: 3 }), null);

  const changed = new HoldCadencePolicy(3);
  assert.equal(changed.next({ required: false, busy: false, detectionHz: 5 }), null);
  assert.equal(changed.next({ required: false, busy: false, detectionHz: 3 }), null);
  assert.equal(changed.next({ required: true, busy: false, detectionHz: 3 }), null);

  const custom = new HoldCadencePolicy(5);
  assert.equal(custom.next({ required: false, busy: false, detectionHz: 3 }), null);
  assert.equal(custom.next({ required: true, busy: false, detectionHz: 3 }), null);

  const busy = new HoldCadencePolicy(3);
  assert.equal(busy.next({ required: true, busy: true, detectionHz: 3 }), null);
  assert.equal(busy.next({ required: true, busy: false, detectionHz: 3 }), null);

  assert.equal(holdCadenceRequired({ ...eligible, local: false }), false);
  const panel = readFileSync(new URL('../src/modules/vision/factory/FactoryPanel.tsx', import.meta.url), 'utf8');
  const recognition = readFileSync(new URL('../src/modules/vision/recognition/RecognitionPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /setDetectionHz\(next\)/);
  assert.match(panel, /低于要求不能开始真实授权/);
  assert.match(panel, /HOLD_RECOMMENDED_DETECTION_HZ/);
  assert.match(recognition, /detectionHz=\{config\.rates\.capture\}/);
  assert.match(recognition, /setDetectionHz=\{config\.setDetectionHz\}/);
  assert.equal(HOLD_MIN_DETECTION_HZ, 4);
});

test('low detection cadence blocks local authorization but leaves mock runs intact', async () => {
  const program = targetProgram({ action });
  const input = {
    local: {
      captureId: 'cap', serial: SERIAL, bindings,
      invoke: async () => { throw Error('must not connect'); },
    },
    live: true, running: true, hasLiveTrack: () => true, checkingText: false, frameId: 1,
    image: { frameId: 1, capturedAt: 1000, nativeFrame: 101 },
    observation: {
      capturedAt: 1000, latencyMs: 0, blocked: false, texts: [],
      detections: [{ classId: 0, x: 0.5, y: 0.5, w: 0.1, h: 0.1, confidence: 0.95 }],
    },
    holdCadenceBlocked: true,
  };
  const real = new FactoryRun(program, 'pico', () => {}, () => 1000);
  await real.connect(input);
  assert.equal(real.report.phase, 'stopped');
  assert.match(real.report.detail, /4 Hz/);
  const mock = new FactoryRun(program, 'mock', () => {}, () => 1000);
  try {
    await mock.connect(input);
    assert.equal(mock.report.phase, 'ready', mock.report.detail);
  } finally {
    mock.stop();
  }
  const ready = runFixture({ program });
  try {
    await ready.run.connect(ready.frame([0]));
    await ready.run.observe(ready.frame([0], { patch: { holdCadenceBlocked: true } }));
    await ready.run.requestArm(1);
    assert.equal(ready.run.report.phase, 'stopped');
    assert.match(ready.run.report.detail, /4 Hz/);
    assert.equal(ready.call('begin').length, 0);
  } finally {
    ready.run.stop();
  }
});

test('V3 pools random templates up to the limit and reuses them without re-drawing', () => {
  const variableAction = { kind: 'keyTap', key: 'Space', holdMs: 60 };
  const variableGesture = {
    ...baseGesture(variableAction), holdMs: 30, holdMaxMs: 130, afterMs: 0, afterMaxMs: 5000,
  };
  const variableBindings = { [actionSignature(variableAction)]: variableGesture };
  let draws = 0;
  const draw = () => {
    draws++;
    return ((draws % 97) + 0.5) / 97;
  };
  const pool = prepareGrant([variableAction], variableBindings, 64, draw, v3Limits);
  assert.equal(pool.templates.length, 20);
  assert.equal(pool.reused, true);
  assert.equal(draws, 40);
  const choices = pool.choices.get(actionSignature(variableAction));
  assert.equal(choices.length, 64);
  assert.deepEqual(choices.slice(0, 21).map((entry) => entry.slot),
    [...Array.from({ length: 20 }, (_, i) => i), 0]);
  const before = JSON.stringify(choices[0]);
  assert.equal(JSON.stringify(choices[20]), before);
  assert.notEqual(choices[0].slot, choices[1].slot);
  const legacy = prepareGrant([variableAction], variableBindings, 5, draw, v2Limits);
  assert.equal(legacy.templates.length, 5);
  assert.equal(legacy.reused, false);
});

test('V3 task count stays separate from reachable action templates', () => {
  const actions = ['KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY'].map((key) => ({ kind: 'keyTap', key, holdMs: 60 }));
  const variable = actions.map((item) => [actionSignature(item), {
    ...baseGesture(item), holdMs: 30, holdMaxMs: 130, afterMs: 0, afterMaxMs: 5000,
  }]);
  const maps = Object.fromEntries(variable);
  let drawValue = 0;
  const result = prepareGrant(actions, maps, 64, () => (++drawValue % 97 + 0.5) / 97, v3Limits);
  assert.ok(result.templates.length <= 20);
  assert.ok(result.templates.length > actions.length);
  for (const item of actions) {
    const entries = result.choices.get(actionSignature(item));
    assert.equal(entries.length, 64);
    assert.ok(new Set(entries.map((entry) => entry.slot)).size > 1);
  }
  const uses = Object.fromEntries(actions.map((item) => [actionSignature(item), 1]));
  const capped = prepareGrant(actions, maps, 64, () => 0.5, v3Limits, uses);
  assert.equal(capped.templates.length, actions.length);
  assert.equal(capped.reused, false);
});

test('V2 fixed and random approval limits remain unchanged', () => {
  const key = { kind: 'keyTap', key: 'Space', holdMs: 60 };
  const variable = { ...baseGesture(key), holdMaxMs: 130, afterMs: 125, afterMaxMs: 4000 };
  assert.equal(problem({ ...baseGesture(key), untilChanged: true }, v2Limits), '保持到条件变化需要已握手 V3 设备');
  assert.throws(() => prepareGrant(
    Array.from({ length: 5 }, (_, n) => ({ ...key, key: ['KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY'][n] })),
    Object.fromEntries(Array.from({ length: 5 }, (_, n) => {
      const k = ['KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY'][n];
      return [actionSignature({ ...key, key: k }), variable];
    })), 5, () => 0.5, v2Limits), /模板/);
});

test('V3 connect rechecks the actual handshake and rejects unselected heldState', async () => {
  const v2 = makeDriver({ probeValue: probe('v2'), limits: v2Limits });
  await v2.driver.connect();
  await assert.rejects(v2.driver.authorize([action], 1), /V3|heldState/);
  assert.equal(v2.call('begin').length, 0);
  await v2.driver.close();

  const noSelection = makeDriver({ probeValue: probe('v3'), limits: undefined });
  await noSelection.driver.connect();
  await assert.rejects(noSelection.driver.authorize([action], 1), /V3|heldState/);
  assert.equal(noSelection.call('begin').length, 0);
  await noSelection.driver.close();

  const mismatch = makeDriver({ probeValue: probe('v2'), limits: v3Limits });
  await assert.rejects(mismatch.driver.connect(), /实际|能力/);
  assert.equal(mismatch.call('begin').length, 0);
  await mismatch.driver.close();

  const noStateCapability = makeDriver({
    probeValue: { ...probe('v3'), capabilities: V3_CAPS.filter((item) => item !== 'heldState') },
    limits: v3Limits,
  });
  await assert.rejects(noStateCapability.driver.connect(), /实际|能力/);
  await noStateCapability.driver.close();

  assert.throws(() => encodeFrame('welcome', 1, {
    protocol: 1, session: 'session', nonce: '1'.repeat(32), device: 'device',
    firmware: 'mrv1-rust-ram-3', capabilities: ['heldState'],
  }), /能力/);
});

test('normal V3 hold renews on each fresh valid frame and completes only after result', async () => {
  const program = targetProgram({ action });
  const fixture = runFixture({ program, sendDelayMs: 50 });
  const { run, frame, call } = fixture;
  try {
    await run.connect(frame([0]));
    await run.requestArm(1, 60_000);
    const begin = call('begin')[0].payload.request;
    assert.equal(begin.limit, 1);
    assert.equal(begin.durationMs, 60_000);
    assert.deepEqual(begin.actions, [{ kind: 'state', keys: ['KeyD'], button: null }]);

    await run.observe(frame([0]));
    await run.observe(frame([0]));
    assert.equal(run.report.phase, 'holding');
    assert.equal(call('send').length, 1);
    assert.equal(call('send')[0].payload.action.kind, 'state');
    assert.equal(run.report.verified, 0);
    assert.equal(run.report.acknowledged, 1);

    await run.observe(frame([0], { ms: 0 }));
    assert.equal(call('renew').length, 0);
    const fresh = frame([0]);
    await run.observe(fresh);
    assert.equal(call('renew').length, 1);
    assert.equal(call('renew')[0].payload.frame, fresh.image.nativeFrame);
    await run.observe(fresh);
    assert.equal(call('renew').length, 1);
    assert.equal(run.report.renewals, 1);

    await run.observe(frame([1]));
    assert.equal(run.report.phase, 'complete');
    assert.equal(run.report.verified, 1);
    assert.equal(run.report.sent, 1);
    assert.equal(call('stop').length, 1);
    assert.match(run.report.detail, /请求停止/);
  } finally {
    run.stop();
  }
});

test('old frames, incomplete evidence, lost targets and late messages never renew or revive', async () => {
  const program = targetProgram({ action });
  const fixture = runFixture({ program });
  const { run, frame, call } = fixture;
  try {
    await run.connect(frame([0]));
    await run.requestArm(1);
    await run.observe(frame([0]));
    await run.observe(frame([0]));
    assert.equal(run.report.phase, 'holding');

    const before = call('renew').length;
    await run.observe(frame([0], { patch: { checkingText: true } }));
    assert.equal(run.report.phase, 'stopped');
    assert.equal(run.report.verified, 0);
    assert.equal(call('renew').length, before);
    assert.equal(call('stop').length, 1);
    const terminal = run.report;
    await run.observe(frame([1]));
    assert.equal(run.report, terminal);
  } finally {
    run.stop();
  }

  const lostTarget = runFixture({ program });
  try {
    await lostTarget.run.connect(lostTarget.frame([0]));
    await lostTarget.run.requestArm(1);
    await lostTarget.run.observe(lostTarget.frame([0]));
    await lostTarget.run.observe(lostTarget.frame([0]));
    await lostTarget.run.observe(lostTarget.frame([]));
    assert.equal(lostTarget.run.report.phase, 'stopped');
    assert.equal(lostTarget.run.report.verified, 0);
    assert.equal(lostTarget.call('send').length, 1);
    assert.equal(lostTarget.call('stop').length, 1);
    assert.match(lostTarget.run.report.detail, /未确认结果/);
  } finally {
    lostTarget.run.stop();
  }

  const oldNative = runFixture({ program });
  try {
    await oldNative.run.connect(oldNative.frame([0]));
    await oldNative.run.requestArm(1);
    await oldNative.run.observe(oldNative.frame([0]));
    await oldNative.run.observe(oldNative.frame([0]));
    const used = oldNative.call('send')[0].payload.frame;
    await oldNative.run.observe(oldNative.frame([0], { nativeFrame: used }));
    assert.equal(oldNative.run.report.phase, 'stopped');
    assert.equal(oldNative.call('renew').length, 0);
    assert.equal(oldNative.call('stop').length, 1);
  } finally {
    oldNative.run.stop();
  }

  const staleFrame = runFixture({ program });
  try {
    await staleFrame.run.connect(staleFrame.frame([0]));
    await staleFrame.run.requestArm(1);
    await staleFrame.run.observe(staleFrame.frame([0]));
    await staleFrame.run.observe(staleFrame.frame([0]));
    const stale = staleFrame.frame([0], { ms: 400 });
    stale.observation.capturedAt -= 251;
    stale.image.capturedAt = stale.observation.capturedAt;
    await staleFrame.run.observe(stale);
    assert.equal(staleFrame.run.report.phase, 'stopped');
    assert.equal(staleFrame.call('renew').length, 0);
    assert.match(staleFrame.run.report.detail, /不新鲜/);
  } finally {
    staleFrame.run.stop();
  }
});

test('host 300 ms guard rejects stale renewal, and polls never extend a hold', async () => {
  let clock = 1000;
  const calls = [];
  const lost = [];
  let seq = 0;
  const invoke = async (name, payload) => {
    calls.push({ name, payload });
    if (name === 'vision_pico_probe') return structuredClone(probe());
    if (name === 'vision_pico_begin') return 'grant';
    if (name === 'vision_pico_poll') return { ready: true, stopped: false, heartbeat: 1 };
    if (name === 'vision_pico_send') return ++seq;
    if (name === 'vision_pico_renew' || name === 'vision_pico_stop') return undefined;
    throw Error('unexpected ' + name);
  };
  const driver = new LocalDriver({
    captureId: 'cap', serial: SERIAL, invoke, bindings, limits: v3Limits,
  }, (reason) => lost.push(reason), () => {}, () => clock);
  try {
    await driver.connect();
    await driver.authorize([action], 1, 60_000);
    await driver.send(action, undefined, 10);
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(calls.filter((entry) => entry.name === 'vision_pico_poll').length >= 1, true);
    assert.equal(calls.filter((entry) => entry.name === 'vision_pico_renew').length, 0);
    clock += 100;
    await driver.renew(11);
    assert.equal(calls.filter((entry) => entry.name === 'vision_pico_renew').length, 1);
    clock += 301;
    await assert.rejects(driver.renew(12), /超时/);
    assert.equal(lost.length, 1);
    assert.equal(calls.filter((entry) => entry.name === 'vision_pico_stop').length, 1);
  } finally {
    await driver.close();
  }
});

test('stop wins over an in-flight renewal and a delayed reply cannot reactivate it', async () => {
  let release;
  let started;
  const began = new Promise((resolve) => { started = resolve; });
  const fixture = makeDriver({
    limits: v3Limits,
    onInvoke: (name) => {
      if (name !== 'vision_pico_renew') return undefined;
      started();
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const { driver, call, lost } = fixture;
  try {
    await driver.connect();
    await driver.authorize([action], 1, 60_000);
    await driver.send(action, undefined, 10);
    const renewal = driver.renew(11);
    await began;
    await driver.close();
    release();
    await renewal;
    assert.equal(call('stop').length, 1);
    assert.equal(lost.length, 0);
    await assert.rejects(driver.renew(12));
    await assert.rejects(driver.send(action, undefined, 12));
    await driver.close();
    assert.equal(call('stop').length, 1);
  } finally {
    await driver.close();
  }
});

test('a multi-node flow stops after a held result instead of claiming completion', async () => {
  const labels = ['one', 'two', 'three', 'four'];
  const settings = { ...defaultSettings(target, labels), stableFrames: 2, action };
  const nodes = [0, 1].map((index) => ({
    id: 'n' + (index + 1), title: 'step ' + (index + 1), seconds: 10, next: 'next',
    kind: 'respond', trigger: labels[index], result: labels[index + 1], action: settings.action,
  }));
  const compiled = compile(target, settings, labels, { nodes }, undefined, undefined, v3Limits);
  assert.ok(compiled.program, compiled.error);
  const fixture = runFixture({ program: compiled.program });
  const { run, frame, call } = fixture;
  try {
    await run.connect(frame([0]));
    await run.requestArm(2);
    await run.observe(frame([0]));
    await run.observe(frame([0]));
    assert.equal(run.report.phase, 'holding');
    await run.observe(frame([1]));
    assert.equal(run.report.phase, 'stopped');
    assert.match(run.report.detail, /后续节点未执行/);
    assert.equal(run.report.verified, 1);
    assert.deepEqual(run.report.visited, [0]);
    assert.equal(call('stop').length, 1);
  } finally {
    run.stop();
  }
});

test('the same static key state works through the generic target adapter and DNF movement', async () => {
  const generic = runFixture({ program: targetProgram({ action }) });
  try {
    await generic.run.connect(generic.frame([0]));
    await generic.run.requestArm(1, 60_000);
    await generic.run.observe(generic.frame([0]));
    await generic.run.observe(generic.frame([0]));
    assert.equal(generic.run.report.phase, 'holding');
    assert.deepEqual(generic.call('begin')[0].payload.request.actions,
      [{ kind: 'state', keys: ['KeyD'], button: null }]);
  } finally {
    generic.run.stop();
  }

  const movement = dnfMovementFixture();
  try {
    await movement.run.connect(movement.frame(0.64, 100));
    await movement.run.requestArm(8, 60_000);
    await movement.run.observe(movement.frame(0.64));
    await movement.run.observe(movement.frame(0.64));
    assert.equal(movement.run.report.phase, 'holding');
    assert.deepEqual(movement.call('begin')[0].payload.request.actions
      .filter((item) => item.kind === 'state'), [{ kind: 'state', keys: ['KeyD'], button: null }]);
    assert.equal(movement.call('send')[0].payload.action.kind, 'state');
    const before = movement.call('renew').length;
    await movement.run.observe(movement.frame(0.63));
    assert.equal(movement.run.report.phase, 'holding');
    assert.equal(movement.call('renew').length, before + 1);
    await movement.run.observe(movement.frame(0.10));
    assert.equal(movement.run.report.phase, 'stopped');
    assert.equal(movement.run.report.verified, 0);
  } finally {
    movement.run.stop();
  }
});

test('movement hold resets its progress window on verified direction progress', async () => {
  const movement = dnfMovementFixture();
  const { run, frame, call } = movement;
  try {
    await run.connect(frame(0.64, 100));
    await run.requestArm(8, 60_000);
    await run.observe(frame(0.64));
    await run.observe(frame(0.64));
    assert.equal(run.report.phase, 'holding');
    await run.observe(frame(0.63, 1000));
    assert.equal(run.report.phase, 'holding');
    for (let i = 0; i < 3; i++) await run.observe(frame(0.63, 1000));
    assert.equal(run.report.phase, 'holding');
    await run.observe(frame(0.62, 1000));
    assert.equal(run.report.phase, 'holding');
    for (let i = 0; i < 3; i++) await run.observe(frame(0.62, 1000));
    assert.equal(run.report.phase, 'holding');
    await run.observe(frame(0.62, 1000));
    assert.equal(run.report.phase, 'holding');
    await run.observe(frame(0.62, 1000));
    assert.equal(run.report.phase, 'stopped');
    assert.equal(run.report.verified, 0);
    assert.match(run.report.detail, /没有新的预期进展|超时|达到/);
    assert.equal(call('stop').length, 1);
  } finally {
    run.stop();
  }
});

test('V3 budgets allow 64 actions/120 seconds while V2 keeps 5/30 seconds', () => {
  assert.equal(budgetProblem(v3Limits, 64, 120_000), '');
  assert.ok(budgetProblem(v3Limits, 65, 120_000));
  assert.ok(budgetProblem(v3Limits, 64, 999));
  assert.ok(budgetProblem(v2Limits, 6, 30_000));
  assert.ok(budgetProblem(v2Limits, 5, 30_001));
  assert.ok(budgetProblem(v2Limits, 5, 20_000));
  assert.equal(budgetProblem(v2Limits, 5, 30_000), '');
  assert.deepEqual(programBudget(targetProgram({}, v2Limits)), { limit: 5, durationMs: 30_000, limits: v2Limits });
  const v3Program = targetProgram({}, v3Limits);
  assert.deepEqual(programBudget(v3Program), { limit: 5, durationMs: 30_000, limits: v3Limits });
});

test('six-node generic flows compile only for V3 and action occurrences bound the pool', async () => {
  const labels = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  const settings = { ...defaultSettings(target, labels), stableFrames: 2 };
  const nodes = Array.from({ length: 6 }, (_, index) => ({
    id: 'n' + (index + 1), title: 'step ' + (index + 1), seconds: 10, next: 'next',
    kind: 'respond', trigger: labels[index], result: labels[index + 1], action: settings.action,
  }));
  assert.equal(compile(target, settings, labels, { nodes }).program, null);
  const v3 = compile(target, settings, labels, { nodes }, undefined, undefined, v3Limits);
  assert.ok(v3.program, v3.error);
  assert.equal(v3.program.plan.nodes.length, 6);
  assert.equal(maxActionUses(v3.program)[actionSignature(settings.action)], 6);
  const fixture = runFixture({ program: v3.program });
  try {
    await fixture.run.connect(fixture.frame([0]));
    await fixture.run.requestArm(64, 120_000);
    const begin = fixture.call('begin')[0].payload.request;
    assert.equal(begin.limit, 64);
    assert.equal(begin.durationMs, 120_000);
    assert.ok(begin.actions.length <= 20);
  } finally {
    fixture.run.stop();
  }
});

test('review recordings retain V3 limits and duration for original-config replay', async () => {
  const labels = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  const settings = { ...defaultSettings(target, labels), stableFrames: 2 };
  const nodes = Array.from({ length: 6 }, (_, index) => ({
    id: 'n' + (index + 1), title: 'step ' + (index + 1), seconds: 10, next: 'next',
    kind: 'respond', trigger: labels[index], result: labels[index + 1], action: settings.action,
  }));
  const compiled = compile(target, settings, labels, { nodes }, undefined, undefined, v3Limits);
  assert.ok(compiled.program, compiled.error);
  const records = [];
  const journal = new RunJournal(compiled.program, {
    projectId: 'project', revision: 1, source: 'demo',
    inference: { modelId: '', ocr: false, confidence: 0 },
  }, (record) => records.push(record));
  let now = 1000;
  const run = new FactoryRun(compiled.program, 'mock', () => {}, () => now, journal, v3Limits);
  try {
    await run.connect({
      live: false, running: true, checkingText: false, frameId: 1,
      observation: { capturedAt: 1000, latencyMs: 0, blocked: false, texts: [], detections: [] },
    });
    run.arm(64, 120_000);
    run.stop('用于保存测试');
  } finally {
    run.stop();
  }
  assert.equal(records.length, 1);
  assert.equal(records[0].limit, 64);
  assert.equal(records[0].durationMs, 120_000);
  assert.deepEqual(records[0].limits, v3Limits);
  const restored = originalProgram(records[0]);
  assert.equal(restored.plan.nodes.length, 6);
  assert.deepEqual(restored.limits, v3Limits);
});
