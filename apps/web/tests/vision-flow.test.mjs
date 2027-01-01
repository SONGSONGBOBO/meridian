import test from 'node:test';
import assert from 'node:assert/strict';
import { MockPicoChannel } from '../src/modules/vision/actions/serial.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { MAX_NODES, flowKey, loadDraft, newNode, starterFlow } from '../src/modules/vision/factory/flow.ts';
import { rehearseFlow } from '../src/modules/vision/factory/flowRehearsal.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { skillList } from '../src/modules/vision/factory/skills.ts';

const labels = ['player', 'enemy', 'skill_ready', 'skill_cooldown', 'one', 'two', 'three', 'login', 'scene_result'];
const base = defaultSettings(dnf, labels);
const q = { ...skillList(base)[0], name: '斩击', slot: { x: .4, y: .9 } };
const e = { ...q, name: '突刺', slot: { x: .52, y: .9 }, action: { ...q.action, key: 'KeyE' } };
const game = { ...base, skills: [q, e] };
const generic = defaultSettings(target, labels);
const click = { kind: 'mouseClick', button: 'left', holdMs: 80 };
const gate = (n, kind, params) => ({ id: 'n' + n, title: 'node ' + n, kind, seconds: 8, next: 'next', ...params });
const first = gate(1, 'respond', { trigger: 'one', result: 'two', action: generic.action });
const second = gate(2, 'respond', { trigger: 'two', result: 'three', action: click });
const combo = [
  gate(1, 'availability', { key: 'KeyQ', otherwise: 'n3' }),
  gate(2, 'cast', { key: 'KeyQ' }), gate(3, 'cast', { key: 'KeyE' }),
];
const box = (name, x = .5, y = .5) => ({ classId: labels.indexOf(name), x, y, w: .06, h: .08, confidence: .94 });
const one = box('one'), two = box('two'), three = box('three');
function battle(readyQ = true, readyE = true, x = .46) {
  return [box('player', .34), box('enemy', x), box(readyQ ? 'skill_ready' : 'skill_cooldown', .4, .9),
    box(readyE ? 'skill_ready' : 'skill_cooldown', .52, .9)];
}

function build(nodes, adapter = target, settings = adapter === dnf ? game : generic) {
  const compiled = compile(adapter, settings, labels, { nodes });
  assert.ok(compiled.program, compiled.error);
  return compiled.program;
}

async function start(program, limit = 5) {
  let now = 10_000;
  let frame = 0;
  const clock = () => now;
  const device = new MockPicoChannel({ now: clock });
  const run = new FactoryRun(program, 'pico', () => {}, clock);
  const input = (detections, capturedAt = now) => ({
    running: true, live: true, hasLiveTrack: () => true, checkingText: false, frameId: ++frame,
    observation: { capturedAt, detections, texts: [], blocked: false, latencyMs: 0 },
  });
  await run.connect(input([]), async () => device);
  run.arm(limit);
  async function show(boxes, { count = 1, advance = 100, lag = 0, patch = {} } = {}) {
    for (let i = 0; i < count; i++) {
      now += advance;
      await run.observe({ ...input(boxes, now - lag), ...patch });
    }
  }
  return { show, run, device, actions: device.acceptedActions };
}

test('forward graph compilation rejects invalid, unsafe, ambiguous or unreachable states', () => {
  for (const nodes of [
    [], [first, first], [{ ...first, seconds: 31 }], [{ ...first, seconds: 0 }], [{ ...first, next: 'n1' }],
    [first, { ...second, next: 'n1' }], [{ ...first, next: 'n4' }], [{ ...first, next: 'finish' }, second],
    [{ ...first, trigger: 'login' }], [{ ...first, trigger: 'missing' }], [{ ...first, result: 'one' }],
    [{ ...first, action: { ...click, x: 500 } }], [{ ...first, kind: 'script' }], [combo[1]],
    [gate(3, 'branch', { yes: 'one', no: 'two', otherwise: 'n1' }), first],
    [gate(3, 'branch', { yes: 'one', no: 'one', otherwise: 'stop' }), first],
    [gate(3, 'wait', { category: 'login' }), first],
    Array.from({ length: 6 }, (_, i) => ({ ...first, id: 'n' + (i + 1) })),
    [...Array.from({ length: MAX_NODES }, (_, i) => gate(i + 2, 'wait', { category: 'one' })), first],
  ]) assert.equal(compile(target, generic, labels, { nodes }).program, null);
  assert.equal(compile(dnf, game, labels, { nodes: [first] }).program, null);
  assert.equal(compile(dnf, game, labels, { nodes: [{ ...combo[1], key: 'KeyR' }] }).program, null);
  assert.equal(compile(dnf, { ...game, skills: [q, { ...e, enabled: false }] }, labels, { nodes: combo }).program, null);
});

test('longest path and action list include reachable alternatives, never unused skills or global defaults', () => {
  assert.deepEqual(build([combo[2]], dnf).actions, [e.action]);
  assert.deepEqual(build([second]).actions, [click]);
  const fork = gate(3, 'branch', { yes: 'one', no: 'two', otherwise: 'n2' });
  const program = build([fork, { ...first, next: 'finish' }, second]);
  assert.equal(program.plan.longest, 1);
  assert.deepEqual(program.actions, [generic.action, click]);
  assert.equal(build([first, second]).plan.longest, 2);
});

test('rehearsal compiles the editable DNF sequence, honors both branches and keeps project settings separate', async () => {
  const program = build(combo, dnf);
  const main = await rehearseFlow(program, game, new Set());
  const fallback = await rehearseFlow(program, game, new Set(['n1']));
  assert.deepEqual(main.visited, [0, 1, 2]);
  assert.deepEqual(fallback.visited, [0, 2]);
  assert.equal(main.verified, 2);
  assert.equal(fallback.verified, 1);
  assert.match(fallback.history.map((e) => e.detail).join(' '), /突刺/);
  assert.equal(main.mode, 'mock');
  assert.equal(main.phase, 'complete');
  const starter = starterFlow(dnf, game);
  assert.deepEqual(starter.nodes.slice(1).map((n) => n.key), ['KeyQ', 'KeyE']);
  assert.equal((await rehearseFlow(build(starter.nodes, dnf), game, new Set())).phase, 'complete');
  assert.equal((await rehearseFlow(build([first, second]), generic, new Set())).verified, 2);
});

test('image evidence must be exclusive, stable and new when passing a branch or wait', async () => {
  const fork = gate(3, 'branch', { yes: 'one', no: 'two', otherwise: 'n2' });
  const { run, show, actions } = await start(build([fork, { ...first, next: 'finish' }, second]));
  await show([one, two], { count: 2 });
  await show([], { count: 2 });
  await show([one]); await show([two]);
  await show([two], { patch: { checkingText: true } });
  assert.equal(run.report.index, 0);
  await show([two], { lag: 50 });
  assert.equal(run.report.index, 2);
  await show([two], { lag: 120 });
  await show([two]);
  assert.equal(actions.length, 0);
  await show([two]);
  assert.deepEqual(actions, [click]);
  await show([three]);
  assert.equal(run.report.phase, 'complete');
  assert.deepEqual(run.report.visited, [0, 2]);
});

test('a verified step cannot satisfy the next trigger, an ACK is not a verified transition', async () => {
  const source = structuredClone([first, second]);
  const { run, show, actions } = await start(build(source));
  source[0].next = 'stop';
  source[1].action.button = 'right';
  await show([one], { count: 2 });
  assert.equal(run.report.index, 0);
  await show([one], { count: 3 });
  assert.equal(actions.length, 1);
  await show([two]);
  assert.equal(run.report.index, 1);
  await show([two]);
  assert.equal(actions.length, 1);
  await show([two]);
  assert.deepEqual(actions, [generic.action, click]);
  await show([three]);
  assert.equal(run.report.verified, 2);
  assert.equal(run.report.phase, 'complete');
});

test('the budget blocks later actions but permits trailing observation-only confirmation', async () => {
  const limited = await start(build([first, second]), 1);
  await limited.show([one], { count: 2 });
  await limited.show([two], { count: 4 });
  assert.equal(limited.actions.length, 1);
  assert.equal(limited.run.report.phase, 'stopped');
  assert.match(limited.run.report.detail, /次数已用完/);
  const trailing = await start(build([first, gate(2, 'wait', { category: 'three' })]), 1);
  await trailing.show([one], { count: 2 });
  await trailing.show([two]);
  await trailing.show([three], { count: 2 });
  assert.equal(trailing.run.report.phase, 'complete');
  assert.equal(trailing.run.report.verified, 1);
});

test('timeouts, explicit stop, and challenge signals halt the flow without fall-through', async () => {
  const slow = await start(build([{ ...first, seconds: 1 }, second]));
  await slow.show([one], { count: 2 });
  await slow.show([two], { advance: 800 });
  assert.match(slow.run.report.detail, /超时/);
  assert.equal(slow.run.report.verified, 0);
  assert.equal(slow.device.closed, true);
  const halt = await start(build([gate(3, 'branch', { yes: 'one', no: 'three', otherwise: 'stop' }), first]));
  await halt.show([three], { count: 2 });
  assert.equal(halt.run.report.phase, 'stopped');
  assert.equal(halt.actions.length, 0);
  const danger = await start(build([first, second]));
  await danger.show([one], { count: 2 });
  await danger.show([two, box('login')]);
  assert.equal(danger.run.report.phase, 'stopped');
  assert.equal(danger.run.report.verified, 0);
});

test('skill branches wait on missing evidence; a selected cast cannot use another ready skill', async () => {
  const { run, show, actions } = await start(build(combo, dnf));
  await show(battle().slice(0, 2), { count: 2 });
  await show([...battle(), box('skill_cooldown', .4, .9)], { count: 2 });
  assert.equal(run.report.index, 0);
  await show(battle(), { count: 2 });
  await show(battle(false), { count: 2 });
  assert.equal(actions.length, 0);
  await show(battle(), { count: 2 });
  assert.deepEqual(actions, [q.action]);
  await show(battle(false));
  await show(battle(false), { count: 2 });
  assert.deepEqual(actions, [q.action, e.action]);
  await show(battle(false, false));
  assert.equal(run.report.phase, 'complete');
});

test('a replacement enemy cannot inherit the remaining combo', async () => {
  const { run, show, actions } = await start(build(combo.slice(1), dnf));
  await show(battle(), { count: 2 });
  await show(battle(false));
  await show(battle(false, true, .19), { count: 5 });
  assert.match(run.report.detail, /原目标/);
  assert.equal(run.report.phase, 'stopped');
  assert.equal(actions.length, 1);
});

test('the first named skill acquires by its own range after a gate, without a premature lock', () => {
  const settings = { ...game, skills: [q, { ...e, minReach: 25, reach: 40 }] };
  const stream = build([gate(1, 'wait', { category: 'enemy' }), combo[2]], dnf, settings).openStream();
  const observation = { detections: [...battle(), box('enemy', .65)], texts: [], blocked: false, latencyMs: 0 };
  assert.equal(stream({ ...observation, capturedAt: 100 }, 0).view.combat.target, null);
  const cast = stream({ ...observation, capturedAt: 200 }, 1);
  assert.equal(cast.view.combat.target.box.x, .65);
  assert.equal(cast.decision.step.action.key, 'KeyE');
});

test('movement consumes the shared budget and verifies without advancing the skill node', async () => {
  const program = build(combo.slice(1), dnf, { ...game, move: true });
  const { show, actions, run } = await start(program, 2);
  await show(battle(true, true, .64), { count: 2 });
  assert.deepEqual(actions.map((action) => action.key), ['KeyD']);
  await show(battle(true, true, .54));
  assert.equal(run.report.index, 0);
  assert.equal(run.report.verified, 1);
  await show(battle(true, true, .54), { count: 2 });
  await show(battle(false, true, .54));
  assert.deepEqual(actions.map((action) => action.key), ['KeyD', 'KeyQ']);
  assert.equal(run.report.phase, 'stopped');
  assert.match(run.report.detail, /次数已用完/);
  assert.deepEqual(run.report.visited, [0]);
});

test('draft storage drops runtime fields, separates adapters and never reconnects a deleted ID', () => {
  const raw = JSON.stringify({ enabled: true, token: 'discard', flow: {
    nodes: [{ ...first, pending: true }, second], visited: [0] } });
  const storage = { getItem: (key) => key === flowKey('a', target) ? raw : null };
  assert.deepEqual(loadDraft('a', target, storage), { enabled: true, flow: { nodes: [first, second] } });
  assert.equal(loadDraft('b', target, storage), null);
  assert.equal(loadDraft('a', dnf, storage), null);
  assert.equal(loadDraft('a', target, { getItem: () => '{' }), null);
  assert.notEqual(newNode('wait', [{ ...first, next: 'n2' }], generic).id, 'n2');
});
