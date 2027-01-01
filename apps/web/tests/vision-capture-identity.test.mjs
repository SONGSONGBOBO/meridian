import test from 'node:test';
import assert from 'node:assert/strict';
import { Sampler, hardReason, WIDTH, HEIGHT } from '../src/modules/vision/capture/sampling.ts';
import { associate, makePattern, similarity } from '../src/modules/vision/identity/matching.ts';
import { careerFor, clearProfiles, draftProfile, emptyBook, parsePanel, readBook, upsert, writeBook } from '../src/modules/vision/identity/profiles.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { RunJournal } from '../src/modules/vision/factory/review/journal.ts';
import { originalProgram, replay } from '../src/modules/vision/factory/review/regression.ts';

const classes = ['character', 'nameplate', 'enemy', 'skill_ready', 'skill_cooldown', 'facing_left', 'facing_right'];
const profile = { ...draftProfile(), id: 'p1', server: '测试区', name: 'AB明月', profession: '剑士' };
const box = (classId, x, y, h = .2, w = .08) => ({ classId, x, y, h, w, confidence: .94 });
const plate = box(1, .4, .38, .04);
const player = box(0, .4, .5);
const friend = box(0, .82, .5);
const text = { ...plate, text: 'ＡＢ明月' };
const frame = (patch = {}) => ({
  texts: [text], blocked: false, latencyMs: 10,
  detections: [friend, player, plate, box(2, .54, .5), box(3, .9, .9, .06),
    box(6, .4, .49, .01), box(5, .82, .49, .01)],
  ...patch,
});
const resolve = (patch, profiles = [profile], read) =>
  associate(frame(patch), classes, 'character', .7, profiles, read);

test('sampling skips near-duplicates across alternating scenes and keeps small changed tiles', () => {
  const smart = new Sampler('smart', 500);
  const blank = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  const hud = blank.slice();
  for (let y = 0; y < 3; y++) hud.fill(220, y * WIDTH * 4, (y * WIDTH + 6) * 4);
  assert.equal(smart.take(0, () => blank), 'keep');
  assert.equal(smart.take(100, assert.fail), 'skip');
  assert.equal(smart.take(500, () => hud), 'keep');
  assert.equal(smart.take(1000, () => blank.map(() => 3)), 'similar');
  assert.equal(new Sampler('interval', 1).take(0, assert.fail), 'keep');
  assert.equal(new Sampler('none', 1).take(0, assert.fail), 'skip');
});

test('hard examples separate expected-class absence from borderline detections', () => {
  assert.equal(hardReason(frame(), 0), '');
  assert.equal(hardReason(frame(), 4), 'missing');
  assert.equal(hardReason(frame({ detections: [] }), -1), 'missing');
  assert.equal(hardReason(frame({ detections: [{ ...player, confidence: .54 }] }), 0), 'uncertain');
});

test('panel fields are suggestions only, accept split labels and avoid ambiguous or weak values', () => {
  const line = (value, x, y) => ({ ...text, text: value, x, y });
  assert.deepEqual(parsePanel([line('角色名称：小白', .3, .1), line('职业', .3, .2),
    line('剑士', .48, .2), line('Lv.110', .4, .4), { ...line('服务器：甲', .2, .8), confidence: .2 }]),
  { name: '小白', profession: '剑士', level: '110' });
  assert.deepEqual(parsePanel([line('角色名：甲', .2, .1), line('角色名：乙', .2, .2)]), {});
});

test('server + name is unique, careers are canonical and profile overrides clear on profession change', () => {
  const first = upsert(emptyBook(), profile, '测试剑士，剑士别名', 'p1');
  assert.equal(careerFor(first, '剑士别名').name, '剑士');
  const alt = { ...profile, id: '', profession: '剑士别名' };
  assert.throws(() => upsert(first, alt, '', 'p2'), /同名/);
  const next = upsert(first, { ...alt, server: '乙区' }, '测试剑士，剑士别名', 'p2');
  assert.equal(next.careers.length, 1);
  assert.equal(next.profiles[1].profession, '剑士');
  assert.throws(() => upsert(next, { ...alt, profession: '法师', name: '乙' }, '测试剑士', 'p3'), /唯一/);
  const changed = upsert(next, { ...profile, skills: [{}], profession: '法师' }, '', 'p1');
  assert.equal(changed.profiles[0].skills, undefined);
});

test('local book rejects stale writes, malformed skills and cross-workspace access', () => {
  const values = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: (k) => values.delete(k),
  } });
  try {
    const first = upsert(emptyBook(), profile, '', profile.id);
    const saved = writeBook('local', 'a', first);
    assert.deepEqual(readBook('local', 'a'), saved);
    assert.deepEqual(readBook('other', 'a'), emptyBook());
    assert.deepEqual(readBook('local', 'b'), emptyBook());
    assert.throws(() => writeBook('local', 'a', first), /其他页面/);
    assert.throws(() => writeBook('local', 'a', { ...saved, profiles: [{ ...profile, skills: [{}] }] }));
    clearProfiles('local', 'a');
    assert.equal(values.size, 0);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  }
});

test('same-frame geometry associates the right body, including below-body mode, without partial matches', () => {
  assert.deepEqual(resolve({}, [profile], assert.fail), { state: 'matched', id: 'p1', index: 1, via: 'ocr' });
  for (const word of [{ ...text, text: 'AB明月2' }, { ...text, x: .13 }, { ...text, y: .1 }, { ...text, confidence: .75 }]) {
    assert.equal(resolve({ texts: [word] }).state, 'missing');
  }
  assert.equal(resolve({ texts: [{ ...text, y: .62 }] }, [{ ...profile, placement: 'below' }]).state, 'matched');
  assert.equal(resolve({ detections: [player], texts: [] }).state, 'missing');
  assert.equal(resolve({ blocked: true }).state, 'missing');
  assert.equal(resolve({ detections: [player, { ...friend, x: .41 }] }).state, 'ambiguous');
  assert.equal(resolve({}, [profile, { ...profile, server: '乙区', id: 'p2' }]).state, 'ambiguous');
  assert.equal(resolve({ detections: Array(17).fill(player) }).state, 'overflow');
});

test('template readbacks are bounded, batched, and vetoed by conflicting OCR and same-name profiles', () => {
  const pixels = Array.from({ length: 576 }, (_, i) => i % 4 === 0 ? 200 : 20);
  const pat = makePattern(() => pixels, plate);
  const p = { ...profile, pattern: pat };
  assert.throws(() => makePattern(() => Array(576).fill(120), plate));
  assert.ok(similarity(pixels, pixels.map((v) => v + 10)) > .999);
  let reads = 0;
  const read = Object.assign(() => assert.fail(), { batch: (regions) => {
    reads++;
    assert.equal(regions.length, 1);
    return [pixels];
  } });
  assert.deepEqual(resolve({ texts: [] }, [p], read), { state: 'matched', via: 'template', index: 1, id: profile.id });
  assert.equal(reads, 1);
  assert.equal(resolve({ texts: [{ ...text, text: '另一个名字' }] }, [p], read).state, 'ambiguous');
  assert.equal(resolve({ texts: [] }, [p, { ...profile, id: 'p2' }], read).state, 'ambiguous');
  const crowded = Array.from({ length: 6 }, (_, i) => ({ ...p, id: 'test' + i, pattern: { ...pat, w: pat.w + i / 1000 } }));
  assert.equal(resolve({ texts: [], detections: Array.from({ length: 10 }, (_, i) => box(0, (i + 1) / 12, .5)) },
    crowded, assert.fail).state, 'overflow');
});

const base = defaultSettings(dnf, classes);
const recipe = { ...base, bindings: { ...base.bindings, player: 'character' } };
const program = compile(dnf, { ...recipe, requireIdentity: true }, classes).program;

test('generic single body never bypasses identity, facing only uses owned marker', () => {
  assert.equal(compile(dnf, recipe, classes).program, null);
  assert.equal(compile(dnf, base, classes).program, null);
  assert.ok(program);
  for (const selfIndex of [undefined, -1, .5, 2, 100]) assert.equal(program.inspect(frame({ selfIndex })).decision.kind, 'stop');
  const current = program.inspect(frame({ selfIndex: 1 }));
  assert.equal(current.view.combat.player, player);
  assert.equal(current.view.combat.facing.side, 'right');
  assert.equal(current.decision.kind, 'action');
});

test('losing identity stops an armed round, journal and replay retain only the associated box index', async () => {
  let now = 10000;
  const records = [];
  const journal = new RunJournal(program, { projectId: 'a', revision: 1, source: 'video',
    inference: { modelId: 'detector', backend: 'auto', ocr: true, confidence: .3 } }, (v) => records.push(v));
  const run = new FactoryRun(program, 'mock', () => {}, () => now, journal);
  const input = (frameId, selfIndex) => ({ running: true, live: false, frameId, checkingText: false,
    observation: frame({ capturedAt: now += 150, selfIndex }) });
  await run.connect(input(1, 1));
  run.arm(2);
  await run.observe(input(2, 1));
  await run.observe(input(3, undefined));
  assert.equal(run.report.phase, 'stopped');
  assert.equal(run.report.sent, 0);
  assert.match(run.report.detail, /身份/);
  const rec = records[0];
  assert.equal(rec.frames[0].selfIndex, 1);
  assert.equal(JSON.stringify(rec).includes('明月'), false);
  const opts = originalProgram(rec);
  const signal = new AbortController().signal;
  const replayed = await replay(rec, opts, signal);
  assert.equal(replayed.frames[0].selfIndex, 1);
  await assert.rejects(replay(rec, opts, signal, async () => frame()), /无法复用原身份/);
});
