import test from 'node:test';
import assert from 'node:assert/strict';
import { MockPicoChannel } from '../src/modules/vision/actions/serial.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { rehearseTracking } from '../src/modules/vision/factory/demo.ts';
import { EnemyTracker, TRACK_LIMIT } from '../src/modules/vision/factory/tracking.ts';
import { compile, defaultSettings, readSettings, storageKey } from '../src/modules/vision/factory/program.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { skillList } from '../src/modules/vision/factory/skills.ts';

const classes = ['player', 'enemy', 'skill_ready', 'skill_cooldown', 'facing_left', 'facing_right',
  'scene_dungeon', 'scene_result', 'alt_ready', 'alt_cooldown', 'verification_required'];
const base = defaultSettings(dnf, classes);
const box = (classId, x, y, w = .06, h = .1) => ({ classId, x, y, w, h, confidence: .95 });
const actor = (x = .35) => box(0, x, .5);
const enemy = (x = .5, y = .5) => box(1, x, y);
const left = box(4, .34, .49, .02, .02);
const right = box(5, .36, .49, .02, .02);
const room = box(6, .05, .07);
const q = box(2, .4, .9);
const e = box(2, .5, .9);
const cd = (icon) => ({ ...icon, classId: 3 });
const qSkill = { ...skillList(base)[0], name: '斩击', slot: { x: q.x, y: q.y }, directional: true };
const eSkill = { ...qSkill, name: '突刺', slot: { x: e.x, y: e.y }, action: { ...qSkill.action, key: 'KeyE' } };
const make = (patch = {}) => {
  const result = compile(dnf, { ...base, ...patch }, classes);
  assert.ok(result.program, result.error);
  return result.program;
};
const image = (detections, capturedAt = 0) => ({ detections, texts: [], latencyMs: 10, blocked: false, capturedAt });
const visible = (...boxes) => [room, actor(), ...boxes];

async function runWith(settings, limit = 5) {
  let frameId = 0;
  let now = 1_000;
  const clock = () => now;
  const channel = new MockPicoChannel({ now: clock });
  const run = new FactoryRun(make(settings), 'pico', () => {}, clock);
  const input = (boxes) => ({ observation: image(boxes, now), frameId: ++frameId,
    live: true, running: true, hasLiveTrack: () => true, checkingText: false });
  await run.connect(input(visible(q, left, enemy(.14))), async () => channel);
  run.arm(limit);
  const send = async (...boxes) => {
    now += 200;
    await run.observe(input(visible(...boxes)));
  };
  return { run, channel, send, keys: () => channel.acceptedActions.map((a) => a.key) };
}

test('one-to-one, order-independent IDs survive a crossing and a merged detection', () => {
  const tracker = new EnemyTracker();
  for (const [i, pair] of [[.26, .74], [.34, .66], [.42, .58], [.5], [.58, .42], [.66, .34]].entries()) {
    const detections = pair.map((x) => enemy(x));
    const tracks = tracker.update(i % 2 ? detections.reverse() : detections, i * 200);
    assert.equal(tracks.length, 2);
    if (i === 3) {
      assert.ok(tracks.every((t) => t.state === 'ambiguous'));
    } else {
      assert.deepEqual(tracks.sort((a, b) => a.id - b.id).map((t) => t.box.x), pair);
      assert.ok(tracks.every((t) => t.state === 'visible'));
    }
  }
});

test('a lock survives brief occlusion, expires after two missed frames and never authorizes predicted positions', () => {
  const program = make();
  const inspect = program.openStream();
  let time = 400;
  const read = (...boxes) => inspect(image(visible(q, ...boxes), time += 150));
  const id = read(enemy(.49), enemy(.8)).view.combat.target.id;
  assert.equal(read(enemy(.5), enemy(.7)).view.combat.target.id, id);
  for (const x of [.65, .6]) {
    const frame = read(enemy(x));
    assert.equal(frame.view.combat.target.id, id);
    assert.equal(frame.view.combat.target.state, 'missing');
    assert.equal(frame.decision.kind, 'wait');
  }
  const reacquired = read(enemy(.53), enemy(.42));
  assert.equal(reacquired.view.combat.target.id, id);
  assert.equal(reacquired.view.combat.target.box.x, .53);
  assert.equal(read().decision.kind, 'wait');
  read(); read();
  const fresh = read(enemy(.53)).view.combat.target.id;
  assert.notEqual(fresh, id);
  time += 2_100;
  assert.notEqual(read(enemy(.53)).view.combat.target.id, fresh);
  assert.equal(program.inspect(image(visible(q, enemy(.8)))).view.combat.target.id, 1);
  assert.equal(program.openStream()(image(visible(q, enemy(.8)))).view.combat.target.id, 1);
  assert.equal(read(...Array.from({ length: TRACK_LIMIT + 1 }, () => enemy())).decision.kind, 'stop');
});

test('global association avoids consuming a shared match needed by the second track', () => {
  const tracker = new EnemyTracker();
  tracker.update([enemy(.31), enemy(.49)], 100);
  const next = tracker.update([enemy(.17), enemy(.36)], 300);
  assert.deepEqual(next.map(({ id, box }) => [id, box.x]), [[1, .17], [2, .36]]);
});

test('a split into two equally likely boxes suspends the old lock, and a nearer enemy behind loses initial selection', () => {
  const stream = make({ skills: [qSkill] }).openStream();
  const first = stream(image(visible(q, right, enemy(.5)), 100));
  const split = stream(image(visible(q, right, enemy(.46), enemy(.54)), 300));
  assert.equal(split.view.combat.target.id, first.view.combat.target.id);
  assert.equal(split.view.combat.target.state, 'ambiguous');
  assert.equal(split.decision.kind, 'wait');
  const facing = make({ skills: [qSkill] }).inspect(image(visible(q, right, enemy(.3), enemy(.5))));
  assert.equal(facing.view.combat.target.box.x, .5);
  assert.equal(facing.decision.step.kind, 'cast');
});

test('two nearby unpinned icons cannot jointly satisfy the stable-frame requirement', async () => {
  const { run, send, keys } = await runWith({});
  await send({ ...q, w: .03 }, enemy());
  await send({ ...q, w: .03, x: .44 }, enemy());
  assert.deepEqual(keys(), []);
  await send({ ...q, w: .03, x: .44 }, enemy());
  assert.deepEqual(keys(), ['KeyQ']);
  run.stop();
});

test('the interactive rehearsal shows the locked enemy emerging on the other side, turning, then casting E', async () => {
  const { report, frames } = await rehearseTracking();
  assert.equal(report.phase, 'complete');
  assert.equal(report.verified, 2);
  assert.equal(frames.length, 10);
  assert.ok(frames.every(({ combat }) => combat.target.id === 1));
  assert.equal(frames[3].combat.target.state, 'ambiguous');
  assert.equal(frames[4].combat.target.box.x, .56);
  assert.equal(frames[5].combat.facing.side, 'left');
  assert.equal(frames[6].combat.facing.side, 'right');
  assert.deepEqual(report.history.filter((item) => item.detail.includes('轻触')).map((item) =>
    [item.frame, item.detail.match(/轻触 (.)/)[1]]), [[7, 'D'], [10, 'E']]);
});

test('a momentarily nearer enemy cannot take the lock or confirm another target’s approach', async () => {
  const { send, keys, run } = await runWith({ move: true });
  await send(q, enemy(.68), enemy(.92));
  await send(q, enemy(.92), enemy(.68));
  assert.deepEqual(keys(), ['KeyD']);
  await send(q, enemy(.68), enemy(.43));
  assert.equal(run.report.verified, 0);
  await send(q, enemy(.43));
  await send(q, enemy(.43));
  await send(q, enemy(.43));
  assert.equal(run.report.phase, 'stopped');
  assert.equal(run.report.verified, 0);
  assert.match(run.report.detail, /失去原目标/);
});

test('partial and conflicting markers, markers on an enemy, and movement hints cannot authorize a forward skill', () => {
  const { inspect } = make({ skills: [qSkill], turn: true });
  for (const markers of [[], [left, right], [box(5, .5, .5)], [{ ...right, confidence: .3 }]]) {
    const result = inspect(image(visible(q, enemy(), ...markers)));
    assert.equal(result.decision.kind, 'wait');
    assert.equal(result.view.combat.facing.side, null);
  }
  const byBody = make({ bindings: { ...base.bindings, player: '' }, skills: [qSkill] });
  assert.equal(byBody.inspect(image([room, box(5, .35, .5), enemy(), q])).decision.step.kind, 'cast');
  assert.equal(byBody.inspect(image([room, box(4, .35, .5), enemy(), q])).decision.kind, 'wait');
  const noLabels = { ...base.bindings, left: '', right: '' };
  const stream = make({ bindings: noLabels }).openStream();
  const motion = [.29, .32, .35].map((x, i) =>
    stream(image([room, actor(x), q, enemy()], 200 * i)).view.combat.facing);
  assert.deepEqual(motion[2], { side: 'right', source: 'motion' });
  assert.equal(stream(image(visible(q, enemy()), 600)).view.combat.facing.side, null);
  assert.equal(compile(dnf, { ...base, bindings: noLabels, skills: [qSkill] }, classes).program, null);
});

test('reversing direction requires new visual evidence and fresh stable frames after the turn', async () => {
  const { send, keys, run } = await runWith({ skills: [qSkill], turn: true });
  for (let i = 0; i < 2; i++) await send(q, left, enemy());
  assert.deepEqual(keys(), ['KeyD']);
  await send(q, left, enemy());
  await send(q, enemy());
  assert.equal(run.report.verified, 0);
  await send(q, right, enemy());
  assert.equal(run.report.verified, 1);
  await send(q, right, enemy());
  assert.deepEqual(keys(), ['KeyD']);
  await send(q, right, enemy());
  assert.deepEqual(keys(), ['KeyD', 'KeyQ']);
  await send(cd(q));
  assert.equal(run.report.phase, 'complete');
  assert.equal(run.report.verified, 2);
});

test('priority never overrides readiness, facing, minimum range or lane, and only the issued slot verifies', async () => {
  const back = { ...eSkill, directional: false };
  const patch = { skills: [qSkill, back], turn: true, move: true };
  const choose = (settings, ...boxes) => make(settings).inspect(image(visible(...boxes))).decision.step.action.key;
  assert.equal(choose(patch, q, e, right, enemy()), 'KeyQ');
  assert.equal(choose(patch, cd(q), e, right, enemy()), 'KeyE');
  assert.equal(choose(patch, q, e, left, enemy()), 'KeyE');
  assert.equal(choose({ skills: [back, qSkill] }, q, e, right, enemy()), 'KeyE');
  for (const change of [{ reach: 12 }, { lane: 1 }, { minReach: 17 }]) {
    assert.equal(choose({ ...patch, skills: [{ ...qSkill, ...change }, back] }, q, e, right, enemy(.5, .53)), 'KeyE');
  }
  const { send, keys, run } = await runWith(patch);
  await send(q, e, right, enemy());
  await send(cd(q), e, right, enemy());
  assert.deepEqual(keys(), []);
  await send(cd(q), e, right, enemy());
  assert.deepEqual(keys(), ['KeyE']);
  await send(cd(q), e, enemy());
  await send(cd(q), enemy());
  assert.equal(run.report.phase, 'verify');
  await send(q, cd(e), enemy());
  assert.equal(run.report.phase, 'complete');
  assert.match(run.report.history.map((item) => item.detail).join(' '), /突刺/);
});

test('individual classes need no pins, duplicate icons and a box spanning two slots are ambiguous', () => {
  const shared = make({ skills: [qSkill, eSkill] });
  const wide = box(2, .45, .9, .19, .12);
  const frame = shared.inspect(image(visible(wide, enemy(), right)));
  assert.deepEqual(frame.view.combat.skills.map((s) => s.state), ['conflict', 'conflict']);
  assert.equal(frame.decision.kind, 'wait');
  assert.equal(shared.inspect(image(visible(q, cd(q), enemy(), right))).decision.kind, 'wait');
  const other = { ...eSkill, slot: null, ready: 'alt_ready', cooldown: 'alt_cooldown' };
  const split = make({ skills: [{ ...qSkill, slot: null }, other] });
  const inspect = (...items) => split.inspect(image(visible(enemy(), right, ...items)));
  const step = inspect(cd(q), { ...e, classId: 8 }).decision.step;
  assert.equal(step.action.key, 'KeyE');
  assert.equal(step.verify(inspect(cd(e)).view), false);
  assert.equal(step.verify(inspect({ ...e, classId: 9 }).view), true);
});

test('invalid and disabled skills are never granted; storage and compiled action lists remain isolated', () => {
  for (const changes of [
    { skills: [] }, { skills: [{ ...qSkill, enabled: false }] },
    { skills: [qSkill, { ...eSkill, slot: qSkill.slot }] },
    { skills: [qSkill, { ...eSkill, slot: null }] },
    { skills: [qSkill, { ...eSkill, action: qSkill.action }] },
    { skills: [{ ...qSkill, ready: 'verification_required' }] },
    { skills: [{ ...qSkill, ready: 'player' }] },
    { skills: [{ ...qSkill, action: { ...qSkill.action, key: 'Control' } }] },
    { skills: [{ ...qSkill, action: { ...qSkill.action, key: 'KeyD' } }], turn: true },
    { skills: [{ ...qSkill, minReach: 40, reach: 25 }] },
    { bindings: { ...base.bindings, left: '' } },
  ]) assert.equal(compile(dnf, { ...base, ...changes }, classes).program, null);
  const settings = structuredClone({ ...base, skills: [qSkill, { ...eSkill, enabled: false }] });
  const program = make(settings);
  assert.deepEqual(program.actions.map((a) => a.key), ['KeyQ']);
  settings.skills[0].slot.x = .8;
  settings.skills[0].action.key = 'KeyR';
  assert.equal(program.inspect(image(visible(right, enemy(), q))).decision.step.action.key, 'KeyQ');
  const old = { ...base, bindings: { ...base.bindings }, action: { ...base.action, key: 'KeyF' }, reach: 31, slot: { x: .3, y: .8 } };
  delete old.bindings.left;
  delete old.bindings.right;
  const store = new Map([['meridian.vision.factory.v1:project:dnf', JSON.stringify(old)]]);
  const read = () => readSettings('project', dnf, classes, { getItem: (k) => store.get(k) ?? null });
  const [migrated] = skillList(read());
  assert.deepEqual(migrated.slot, old.slot);
  assert.equal(migrated.action.key, 'KeyF');
  assert.equal(migrated.reach, 31);
  assert.equal(migrated.directional, false);
  store.set(storageKey('project', dnf), JSON.stringify({ ...base, skills: [eSkill, qSkill], armed: true }));
  assert.deepEqual(read().skills, [eSkill, qSkill]);
  assert.equal('armed' in read(), false);
});
