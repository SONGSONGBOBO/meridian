import test from 'node:test';
import assert from 'node:assert/strict';
import { actionSignature } from '../src/modules/vision/actions/protocol.ts';
import { v2Limits, v3Limits, limitsFor } from '../src/modules/vision/pico/capabilities.ts';
import {
  baseGesture, holdCeiling, loadBindings, mapped, problem, resolveGesture,
} from '../src/modules/vision/pico/gestures.ts';
import {
  applyStateOperation, compileTrial, heldStateForStatus, planError, readTrial, readTrialDuration,
  requestFor, sampleSteps, TrialSession, trialStates,
} from '../src/modules/vision/pico/trial.ts';

const serial = '000000000000F7E7';
const key = (name = 'KeyX', holdMs = 60) => ({ kind: 'keyTap', key: name, holdMs });
const tap = (name = 'KeyX', holdMs = 60) => baseGesture(key(name, holdMs));
const press = (waitMs, keys = [], button = null) => ({ waitMs, action: { kind: 'press', keys, button } });
const release = (waitMs, keys = [], button = null) => ({
  waitMs, action: { kind: 'release', keys, button },
});
const releaseAll = (waitMs = 0) => ({ waitMs, action: { kind: 'releaseAll', keys: [], button: null } });
const hi = 1 - Number.EPSILON;
const draws = (values) => () => {
  assert(values.length, 'unexpected extra random draw');
  return values.shift();
};

function stateFixture() {
  return [
    press(0, ['ArrowRight']),
    { waitMs: 3100, action: tap('KeyX', 80) },
    press(120, ['KeyW']),
    press(80, [], 'left'),
    release(160, [], 'left'),
    release(100, ['KeyW']),
    releaseAll(500),
  ];
}

test('V3 requires the exact firmware, complete capabilities and fixed limits', () => {
  assert.deepEqual(v2Limits, {
    maxActions: 5, maxRunMs: 30000, maxHoldMs: 3000, maxPatterns: 20, stateLeaseMs: 0,
  });
  assert.deepEqual(v3Limits, {
    maxActions: 64, maxRunMs: 120000, maxHoldMs: 30000, maxPatterns: 20, stateLeaseMs: 450,
  });
  const capabilities = ['keyTap', 'mouseClick', 'pointClick', 'status', 'heldState'];
  for (const firmware of ['mrv1-rust-ram-3', 'mrv1-rust-flash-3']) {
    assert.deepEqual(limitsFor({ firmware, capabilities, limits: { ...v3Limits } }), v3Limits);
  }
  for (const probe of [
    null, undefined,
    { firmware: 'mrv1-rust-ram-2', capabilities, limits: { ...v3Limits } },
    { firmware: 'mrv1-rust-ram-3', capabilities: capabilities.slice(0, 4), limits: { ...v3Limits } },
    { firmware: 'mrv1-rust-ram-3', capabilities },
    { firmware: 'mrv1-rust-ram-3', capabilities, limits: { ...v3Limits, stateLeaseMs: 0 } },
    { firmware: 'mrv1-rust-ram-3', capabilities, limits: { ...v3Limits, maxActions: 63 } },
    { firmware: 'fixture', capabilities, limits: { ...v3Limits } },
  ]) assert.deepEqual(limitsFor(probe), v2Limits);
});

test('untilChanged is V3-only, exclusive between keys and one mouse button, and hidden-data safe', () => {
  const validKeys = { ...tap('KeyX'), keys: ['KeyX', 'KeyW'], untilChanged: true };
  const validButton = { ...tap('KeyX'), keys: [], button: 'left', untilChanged: true };
  assert.equal(problem(validKeys, v3Limits), '');
  assert.equal(problem(validButton, v3Limits), '');
  assert.equal(problem({ ...validKeys, afterMs: 0 }, v3Limits), '');
  assert.equal(problem({ ...validKeys, holdMs: 30000 }, v3Limits), '');
  assert.ok(problem(validKeys, v2Limits));
  for (const invalid of [
    { ...validKeys, keys: [], button: null },
    { ...validKeys, button: 'left' },
    { ...validKeys, keys: ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG'] },
    { ...validKeys, keys: ['ControlLeft'] },
    { ...validKeys, keys: ['KeyX', 'KeyX'] },
    { ...validKeys, held: ['ArrowRight'], leadMs: 100, tailMs: 100 },
    { ...validKeys, twice: true },
    { ...validKeys, wheel: 1 },
    { ...validKeys, pointer: { kind: 'relative', x: 1, y: 0 } },
    { ...validKeys, pointer: { kind: 'client', x: 1, y: 0 } },
    { ...validButton, pointer: { kind: 'recognition' } },
    { ...validKeys, holdMaxMs: 100 },
    { ...validKeys, afterMaxMs: 100 },
    { ...validKeys, afterMs: 1 },
    { ...validKeys, holdMs: 29 },
    { ...validKeys, holdMs: 30001 },
    { ...validKeys, untilChanged: 'yes' },
  ]) assert.ok(problem(invalid, v3Limits), JSON.stringify(invalid));
  assert.equal(holdCeiling(validKeys, v3Limits), 30000);
  assert.equal(holdCeiling(validKeys, v2Limits), 3000);
});

test('mapped keeps untilChanged, resolveGesture strips editor fields, and loads use verified limits', () => {
  const action = key('KeyX', 60);
  const id = actionSignature(action);
  const held = {
    ...baseGesture(action), keys: ['KeyX'], holdMaxMs: 200, afterMs: 100, afterMaxMs: 300,
    untilChanged: false,
  };
  assert.deepEqual(mapped({ [id]: held }, action, v3Limits), held);
  const until = { ...tap('KeyX'), keys: ['KeyX', 'KeyW'], untilChanged: true };
  const preserved = mapped({ [id]: until }, action, v3Limits);
  assert.equal(preserved.untilChanged, true);
  assert.throws(() => mapped({ [id]: until }, action, v2Limits));
  const resolved = resolveGesture(until, undefined, v3Limits);
  assert.equal(resolved.intervalMs, 0);
  assert.equal('untilChanged' in resolved.action, false);
  assert.deepEqual(Object.keys(resolved.action).sort(),
    ['button', 'held', 'holdMs', 'keys', 'kind', 'leadMs', 'pointer', 'tailMs', 'twice', 'wheel']);

  const storage = (value) => ({ getItem: () => JSON.stringify(value) });
  assert.equal(loadBindings(storage({ [id]: until }), 'k'), null);
  assert.deepEqual(loadBindings(storage({ [id]: until }), 'k', v3Limits), { [id]: until });
  const longRange = { ...tap('KeyX'), holdMaxMs: 30000, afterMs: 0, afterMaxMs: 10000 };
  assert.equal(loadBindings(storage({ [id]: longRange }), 'k'), null);
  assert.deepEqual(loadBindings(storage({ [id]: longRange }), 'k', v3Limits), { [id]: longRange });
  assert.equal(problem({ ...tap('KeyX'), holdMs: 30000 }, v3Limits), '');
  assert.ok(problem({ ...tap('KeyX'), holdMs: 5000 }, v2Limits));
  assert.ok(problem({ ...tap('KeyX'), holdMs: 3001 }, v2Limits));
  assert.ok(problem({ ...tap('KeyX'), holdMs: 30001 }, v3Limits));
  assert.deepEqual(mapped(undefined, action, v3Limits), action);
});

test('editor state operations fold to the complete absolute state and order keys canonically', () => {
  let state = { keys: [], button: null };
  state = applyStateOperation(state, { kind: 'press', keys: ['KeyW', 'ArrowRight'], button: 'left' });
  assert.deepEqual(state, { kind: 'state', keys: ['KeyW', 'ArrowRight'], button: 'left' });
  state = applyStateOperation(state, { kind: 'release', keys: ['KeyW'], button: null });
  assert.deepEqual(state, { kind: 'state', keys: ['ArrowRight'], button: 'left' });
  state = applyStateOperation(state, { kind: 'release', keys: [], button: 'left' });
  assert.deepEqual(state, { kind: 'state', keys: ['ArrowRight'], button: null });
  state = applyStateOperation(state, { kind: 'releaseAll', keys: [], button: null });
  assert.deepEqual(state, { kind: 'state', keys: [], button: null });
  for (const operation of [
    { kind: 'press', keys: ['KeyX'], button: null },
    { kind: 'press', keys: ['ControlLeft'], button: null },
    { kind: 'press', keys: ['KeyX', 'KeyX'], button: null },
    { kind: 'release', keys: ['KeyA'], button: null },
    { kind: 'press', keys: [], button: null },
  ]) assert.throws(() => applyStateOperation({ keys: ['KeyX'], button: null }, operation));
  assert.throws(() => applyStateOperation({ keys: [], button: null },
    { kind: 'releaseAll', keys: [], button: null }));
  assert.throws(() => applyStateOperation({ keys: [], button: null },
    { kind: 'press', keys: ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG'], button: null }));
  assert.throws(() => applyStateOperation({ keys: [], button: 'left' },
    { kind: 'press', keys: [], button: 'right' }));
});

test('the seven-step fixture compiles once and keeps >3s hold, overlay tap, releases and default 30s', () => {
  const steps = stateFixture();
  assert.equal(planError(steps, v3Limits), '');
  assert.match(planError(steps, v2Limits), /1–5/);
  assert.deepEqual(compileTrial(steps, v3Limits).states.map((state) =>
    state.keys.join('+') + ':' + (state.button ?? '')), [
    'ArrowRight:', 'ArrowRight:', 'KeyW+ArrowRight:',
    'KeyW+ArrowRight:left', 'KeyW+ArrowRight:', 'ArrowRight:', ':',
  ]);
  const request = requestFor(serial, steps, false, undefined, undefined, v3Limits, 30000);
  assert.equal(request.durationMs, 30000);
  assert.equal(request.steps.length, 7);
  assert.deepEqual(request.steps.map((step) => step.action.kind),
    ['state', 'stroke', 'state', 'state', 'state', 'state', 'state']);
  assert.deepEqual(request.steps[0], { waitMs: 0, action: { kind: 'state', keys: ['ArrowRight'], button: null } });
  assert.equal(request.steps[1].waitMs, 3100);
  assert.deepEqual(request.steps[1].action.keys, ['KeyX']);
  assert.deepEqual(request.steps[3].action, {
    kind: 'state', keys: ['KeyW', 'ArrowRight'], button: 'left',
  });
  assert.deepEqual(request.steps[4].action, {
    kind: 'state', keys: ['KeyW', 'ArrowRight'], button: null,
  });
  assert.deepEqual(request.steps[5].action, { kind: 'state', keys: ['ArrowRight'], button: null });
  assert.deepEqual(request.steps[6].action, { kind: 'state', keys: [], button: null });
  assert.doesNotMatch(JSON.stringify(request), /MaxMs|untilChanged|holdMaxMs|afterMs/);
  const defaulted = requestFor(serial, steps, false, undefined, undefined, v3Limits);
  assert.equal(defaulted.durationMs, 30000);
  assert.equal('durationMs' in requestFor(serial, sampleSteps(), false), false);
});

test('30s insurance runs from empty to empty and never resets on key switches', () => {
  const boundary = [
    press(0, ['ArrowRight']),
    { waitMs: 10000, action: tap('KeyX', 500) },
    press(10000, ['KeyW']),
    releaseAll(9500),
  ];
  assert.equal(planError(boundary, v3Limits, 120000), '');
  assert.match(planError([...boundary.slice(0, 3), releaseAll(9501)], v3Limits, 120000), /30001|30 秒|30000/);
  const switchExact = [
    press(0, ['ArrowRight']), press(10000, ['KeyW']), release(10000, ['KeyW']),
    press(10000, ['KeyX']), releaseAll(0),
  ];
  assert.equal(planError(switchExact, v3Limits, 120000), '');
  const switchOver = [...switchExact.slice(0, 4), releaseAll(1)];
  assert.match(planError(switchOver, v3Limits, 120000), /30001/);
  assert.match(planError([
    press(0, ['ArrowRight']), { waitMs: 100, action: tap('KeyX', 60) },
  ], v3Limits, 30000), /最后仍有按住/);
});

test('V3 duration, waits, random maxima and one-second reserve are checked before dispatch', () => {
  const oneTap = [{ waitMs: 0, action: tap('KeyX', 1000) }];
  assert.equal(planError(oneTap, v3Limits, 2000), '');
  assert.match(planError(oneTap, v3Limits, 1999), /预算|超过/);
  for (const bad of [999, 120001, 2000.5, NaN]) assert.ok(planError(oneTap, v3Limits, bad));
  const ranged = [{
    waitMs: 0, waitMaxMs: 10000,
    action: { ...tap('KeyX', 30), holdMaxMs: 30000 },
  }];
  assert.equal(planError(ranged, v3Limits, 41000), '');
  assert.match(planError(ranged, v3Limits, 40999), /预算|超过/);
  const maxRequest = requestFor(serial, ranged, false, undefined, draws([hi, hi]), v3Limits, 41000);
  assert.equal(maxRequest.steps[0].waitMs, 10000);
  assert.equal(maxRequest.steps[0].action.holdMs, 30000);
  assert(!('holdMaxMs' in maxRequest.steps[0].action));
  const minRequest = requestFor(serial, ranged, false, undefined, draws([0, 0]), v3Limits, 41000);
  assert.equal(minRequest.steps[0].waitMs, 0);
  assert.equal(minRequest.steps[0].action.holdMs, 30);
  for (const waitMs of [-1, 10001, 1.5, NaN]) {
    assert.ok(planError([{ waitMs, action: tap('KeyX', 60) }], v3Limits, 30000));
  }
});

test('V3 accepts 64 repeated templates but enforces 20 distinct action encodings', () => {
  const repeated = [];
  for (let i = 0; i < 32; i++) {
    repeated.push(press(0, ['ArrowRight']), releaseAll(0));
  }
  assert.equal(repeated.length, 64);
  assert.equal(planError(repeated, v3Limits, 30000), '');
  const compiled = compileTrial(repeated, v3Limits);
  assert.equal(compiled.steps.length, 64);
  assert.ok(planError([...repeated, press(0, ['KeyA']), releaseAll(0)], v3Limits, 30000));
  assert.ok(planError(repeated, v2Limits, 30000));

  const keys = ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyI', 'KeyJ',
    'KeyK', 'KeyL', 'KeyM', 'KeyN', 'KeyO', 'KeyP', 'KeyQ', 'KeyR', 'KeyS', 'KeyT', 'KeyU'];
  const distinct = (count) => keys.slice(0, count).flatMap((name) => [press(0, [name]), releaseAll(0)]);
  assert.equal(planError(distinct(19), v3Limits, 30000), '');
  assert.match(planError(distinct(20), v3Limits, 30000), /模板/);
});

test('state trajectory validates conflicts, mouse rules and overlay compatibility', () => {
  const validOverlays = [
    [press(0, ['ArrowRight']), { waitMs: 100, action: tap('KeyX', 60) }, releaseAll(100)],
    [press(0, [], 'left'), { waitMs: 100, action: tap('KeyX', 60) }, release(100, [], 'left')],
    [press(0, ['ArrowRight']), { waitMs: 100, action: { ...tap('KeyX', 60), keys: [], wheel: 1 } }, releaseAll(100)],
  ];
  for (const plan of validOverlays) assert.equal(planError(plan, v3Limits, 30000), '', JSON.stringify(plan));
  const comboOverlay = [
    press(0, ['ArrowRight']),
    {
      waitMs: 100,
      action: { ...baseGesture(key('KeyC', 60)), held: ['KeyZ'], leadMs: 50, tailMs: 50 },
    },
    releaseAll(100),
  ];
  assert.equal(planError(comboOverlay, v3Limits, 30000), '');
  const clickOverlay = [
    press(0, ['ArrowRight']),
    { waitMs: 100, action: baseGesture({ kind: 'mouseClick', button: 'left', holdMs: 60 }) },
    releaseAll(100),
  ];
  assert.equal(planError(clickOverlay, v3Limits, 30000), '');

  const bad = [
    [releaseAll(0)],
    [press(0, ['KeyW']), press(10, ['KeyW']), releaseAll(10)],
    [press(0, ['KeyW']), release(10, ['KeyX']), releaseAll(0)],
    [press(0, ['KeyW']), releaseAll(10), releaseAll(10)],
    [press(0, ['ControlLeft']), releaseAll(10)],
    [press(0, ['KeyW', 'KeyW']), releaseAll(10)],
    [press(0, ['KeyW']), press(10, [], 'left'), press(10, [], 'left'), releaseAll(0)],
    [press(0, [], 'left'), press(10, [], 'right'), releaseAll(0)],
    [press(0, [], 'left'), release(10, [], 'right'), releaseAll(0)],
    [press(0, ['ArrowRight']), { waitMs: 10, action: tap('ArrowRight', 60) }, releaseAll(10)],
    [press(0, ['ArrowRight']), { waitMs: 10, action: { ...tap('ShiftLeft', 60), keys: ['ShiftLeft', 'KeyX'] } }, releaseAll(10)],
    [press(0, [], 'left'), { waitMs: 10, action: baseGesture({ kind: 'mouseClick', button: 'left', holdMs: 60 }) }, releaseAll(10)],
    [press(0, [], 'left'), { waitMs: 10, action: { ...tap('KeyX', 60), keys: [], pointer: { kind: 'relative', x: 1, y: 0 } } }, releaseAll(10)],
    [press(0, [], 'left'), { waitMs: 10, action: { ...tap('KeyX', 60), keys: [], wheel: 1 } }, releaseAll(10)],
    [press(0, ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE']), { waitMs: 10, action: { ...tap('KeyX', 60), keys: ['KeyF', 'KeyG'] } }, releaseAll(10)],
    [press(0, ['ArrowRight']), { waitMs: 10, action: { ...tap('KeyX', 60), untilChanged: true } }, releaseAll(10)],
  ];
  for (const plan of bad) assert.ok(planError(plan, v3Limits, 30000), JSON.stringify(plan));
  const absolute = [
    { waitMs: 0, action: { kind: 'state', keys: ['ArrowRight'], button: null } },
    { waitMs: 100, action: { kind: 'state', keys: ['ArrowRight'], button: null } },
  ];
  assert.ok(planError(absolute, v3Limits, 30000));
  const badAbsolute = [
    { waitMs: 0, action: { kind: 'state', keys: ['ArrowRight'], button: null } },
    { waitMs: 100, action: { kind: 'state', keys: [], button: null } },
  ];
  assert.equal(planError(badAbsolute, v3Limits, 30000), '');
});

test('V2 stays on 5 steps, 3s hold and 29s budget with no V3 duration field', () => {
  const five = Array.from({ length: 5 }, () => ({ waitMs: 0, action: tap('Space', 3000) }));
  assert.equal(planError(five, v2Limits), '');
  assert.ok(planError([...five, { waitMs: 0, action: tap('Space', 60) }], v2Limits));
  const request = requestFor(serial, five, false);
  assert.equal('durationMs' in request, false);
  const stateOnV2 = [press(0, ['KeyW']), releaseAll(10)];
  assert.match(planError(stateOnV2, v2Limits), /V3/);
  const v2State = [press(0, ['KeyW']), release(10, ['KeyW'])];
  assert.match(planError(v2State, v2Limits), /V3/);
  assert.ok(planError([{ waitMs: 0, action: tap('Space', 3001) }], v2Limits));
});

test('saved trial parsing defaults to V2 and accepts V3 only with verified limits', () => {
  const fixture = stateFixture();
  const storage = (value, extra = {}) => ({
    getItem: (name) => name === 'steps' ? JSON.stringify(value) : (extra[name] ?? null),
  });
  assert.equal(readTrial(storage(fixture), 'steps'), null);
  assert.deepEqual(readTrial(storage(fixture), 'steps', v3Limits), fixture);
  assert.equal(readTrialDuration(storage([]), 'steps'), 30000);
  assert.equal(readTrialDuration(storage([], { 'steps:duration': JSON.stringify(120000) }), 'steps', v3Limits), 120000);
  assert.equal(readTrialDuration(storage([], { 'steps:duration': JSON.stringify(999) }), 'steps', v3Limits), 30000);
  assert.deepEqual(readTrial(storage(sampleSteps()), 'steps'), sampleSteps());
  assert.deepEqual(trialStates(fixture, v3Limits).at(-1), { keys: [], button: null });
});

test('status state feedback follows compiled transitions and native state overrides it', () => {
  const steps = compileTrial(stateFixture(), v3Limits).steps;
  assert.deepEqual(heldStateForStatus(steps, { phase: 'waiting', step: 1 }), { keys: [], button: null });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'waiting', step: 2 }), { keys: ['ArrowRight'], button: null });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'running', step: 4 }), {
    keys: ['KeyW', 'ArrowRight'], button: 'left',
  });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'waiting', step: 5 }), {
    keys: ['KeyW', 'ArrowRight'], button: 'left',
  });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'waiting', step: 6 }), {
    keys: ['KeyW', 'ArrowRight'], button: null,
  });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'completed', step: 0 }), { keys: [], button: null });
  assert.deepEqual(heldStateForStatus(steps, {
    phase: 'running', step: 2, state: { keys: ['ArrowRight', 'KeyX'], button: null },
  }), { keys: ['KeyX', 'ArrowRight'], button: null });
  assert.deepEqual(heldStateForStatus(steps, { phase: 'stopped', step: 3 }), { keys: [], button: null });
});

test('an expired trial session stops through cancellation and never retries a start', async () => {
  const calls = [];
  const session = new TrialSession(async (name, payload) => {
    calls.push([name, payload]);
    if (name === 'vision_pico_trial_start') return 'expired';
    if (payload.cancel) return { phase: 'stopped', step: 0, detail: '已取消', done: true, rows: [] };
    throw Error('本轮测试已失效');
  });
  const request = requestFor(serial, sampleSteps(), false);
  await assert.rejects(session.run(request, () => {}), /失效/);
  assert.equal(calls.filter(([name]) => name === 'vision_pico_trial_start').length, 1);
  assert.deepEqual(calls.at(-1), ['vision_pico_trial_status', { id: 'expired', cancel: true }]);
});

test('requests reject an unknown serial and an initial all-release without a hold', () => {
  assert.throws(() => requestFor('COM1', sampleSteps(), false), /开发板/);
  assert.throws(() => requestFor(serial, [releaseAll(0)], false, undefined, undefined, v3Limits, 30000));
});
