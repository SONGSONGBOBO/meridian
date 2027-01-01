import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ABSOLUTE_MAX, MockPicoChannel, SerialProtocolSession, WebSerialChannel, decodeFrame,
  encodeFrame, validatePointClick, validateSafeGameAction,
} from '../src/modules/vision/actions/serial.ts';
import {
  aimAt, calibrationError, calibrationKey, fullCalibration, readCalibration, stableAim,
} from '../src/modules/vision/factory/calibration.ts';
import { requiredCapabilities } from '../src/modules/vision/factory/driver.ts';
import { FactoryRun } from '../src/modules/vision/factory/run.ts';
import { compile, defaultSettings } from '../src/modules/vision/factory/program.ts';
import { target } from '../src/modules/vision/factory/workflow.ts';
import { dnf } from '../src/modules/vision/factory/dnf.ts';
import { starterFlow } from '../src/modules/vision/factory/flow.ts';
import { rehearseFlow } from '../src/modules/vision/factory/flowRehearsal.ts';

const classes = ['target', 'result', 'login', 'player', 'enemy', 'skill_ready', 'skill_cooldown'];
const click = { kind: 'mouseClick', button: 'left', holdMs: 60 };
const setting = { ...defaultSettings(target, classes), action: click };
const source = { width: 800, height: 450 };
const map = {
  source, crop: { x: 80, y: 45, width: 640, height: 360 },
  screen: { width: 1920, height: 1080 }, region: { x: 150, y: 250, width: 1000, height: 600 },
};
const mark = (x = .5, y = .5, classId = 0) => ({ x, y, classId, w: .04, h: .06, confidence: .95 });
const result = mark(.5, .5, 1);
const point = { kind: 'pointClick', button: 'left', holdMs: 60,
  x: Math.round(650 * ABSOLUTE_MAX / 1919), y: Math.round(550 * ABSOLUTE_MAX / 1079) };
const makeProgram = (mapping = map, flow) => {
  const compiled = compile(target, setting, classes, flow, mapping);
  assert.ok(compiled.program, compiled.error);
  return compiled.program;
};

function fixture(program = makeProgram(), capabilities) {
  let time = 10_000;
  let frameId = 0;
  const now = () => time;
  const port = new MockPicoChannel({ now, capabilities });
  const reports = [];
  const run = new FactoryRun(program, 'pico', (report) => reports.push(report), now);
  const input = (detections = [mark()], dimensions = source) => ({
    live: true, running: true, checkingText: false, frameId: ++frameId, dimensions, hasLiveTrack: () => true,
    observation: { detections, texts: [], capturedAt: time, latencyMs: 1, blocked: false },
  });
  async function connect() { await run.connect(input(), async () => port); }
  async function observe(detections, dimensions, ms = 150) {
    time += ms;
    await run.observe(input(detections, dimensions));
  }
  return { run, port, reports, connect, observe, advance: (ms) => { time += ms; } };
}

test('black bars and a scaled, offset target window map to physical pixel and absolute HID space', () => {
  assert.deepEqual(aimAt(map, mark()), {
    center: { x: .5, y: .5 }, pixel: { x: 650, y: 550 }, absolute: { x: point.x, y: point.y },
  });
  const corner = aimAt(map, mark(.3, .7));
  assert.deepEqual(corner.pixel, { x: 400, y: 699 });
  const max = fullCalibration({ width: 32768, height: 32768 });
  assert.deepEqual(aimAt(max, mark()).absolute, { x: 16384, y: 16384 });
  for (const a of [map, fullCalibration(source), max]) {
    for (let i = 0; i <= 100; i++) {
      const p = .04 + i * .0092;
      const aim = aimAt(a, mark((a.crop.x + p * a.crop.width) / a.source.width,
        (a.crop.y + (1 - p) * a.crop.height) / a.source.height));
      for (const [axis, dimension] of [['x', 'width'], ['y', 'height']]) {
        const px = aim.pixel[axis];
        assert.equal(Math.round(aim.absolute[axis] / ABSOLUTE_MAX * (a.screen[dimension] - 1)), px);
        assert.ok(px >= a.region[axis] && px < a.region[axis] + a.region[dimension]);
      }
    }
  }
});

test('invalid, partially cropped and off-screen geometry is never clamped into a click', () => {
  for (const bad of [
    { ...map, source: null }, { ...map, crop: { ...map.crop, x: -1 } },
    { ...map, region: { ...map.region, height: 900 } }, { ...map, screen: { width: 32769, height: 1080 } },
    { ...map, region: { ...map.region, width: 8 } }, { ...map, crop: { ...map.crop, y: .1 } },
  ]) {
    assert.ok(calibrationError(bad));
    assert.equal(aimAt(bad, mark()), null);
    assert.equal(compile(target, setting, classes, undefined, bad).program, null);
  }
  for (const box of [mark(.11), mark(.9), mark(.5, .1), mark(.5, NaN), mark(1.1)]) assert.equal(aimAt(map, box), null);
  assert.equal(stableAim(aimAt(map, mark()), aimAt(map, mark(.51))), false);
});

test('a damaged saved calibration blocks aiming, and a compiled run keeps its own geometry', () => {
  const saved = new Map([[calibrationKey('a'), JSON.stringify({ ...map, token: 'discard' })],
    [calibrationKey('bad'), 'broken']]);
  const storage = { getItem: (key) => saved.get(key) ?? null };
  const profile = readCalibration('a', storage);
  assert.deepEqual(profile, map);
  assert.equal(readCalibration('b', storage), null);
  assert.ok(calibrationError(readCalibration('bad', storage)));
  const program = makeProgram(profile);
  profile.crop.width = 123;
  profile.region.x = 3;
  assert.deepEqual(program.calibration, map);
  assert.equal(compile(dnf, defaultSettings(dnf, classes), classes, undefined, map).program.calibration, undefined);
});

test('coordinate commands require their own negotiated frame and cannot be placed in rule or workflow data', () => {
  assert.equal(validateSafeGameAction(point), null);
  for (const invalid of [{ ...point, x: 32768 }, { ...point, y: -1 }, { ...point, x: .5 },
    { ...point, extra: true }, { ...point, button: 'other' }, { ...point, holdMs: 201 }]) {
    assert.equal(validatePointClick(invalid), null);
  }
  const payload = { protocol: 1, session: 'qa', seq: 1, issuedAt: 500, notAfter: 1500, token: '1'.repeat(32), action: point };
  const frame = encodeFrame('point', 1, payload);
  assert.equal(decodeFrame(frame).type, 'point');
  assert.throws(() => encodeFrame('action', 1, payload));
  assert.throws(() => encodeFrame('point', 1, { ...payload, action: click }));
  const flow = starterFlow(target, setting);
  flow.nodes[1].action = point;
  assert.equal(compile(target, setting, classes, flow, map).program, null);
  assert.deepEqual(requiredCapabilities([click, click, { kind: 'keyTap' }], true), ['pointClick', 'keyTap']);
});

test('legacy device preserves the original click and refuses positioning without a pointer fallback', async () => {
  const legacy = ['keyTap', 'mouseClick'];
  const old = fixture(makeProgram(null), legacy);
  await old.connect();
  assert.deepEqual(old.port.framesReceived[0].payload.capabilities, legacy);
  old.run.arm(1);
  await old.observe(); await old.observe();
  assert.deepEqual(old.port.acceptedActions, [click]);
  old.run.stop();
  const unsupported = fixture(makeProgram(), legacy);
  await unsupported.connect();
  assert.match(unsupported.run.report.detail, /缺少.*定位点击/);
  assert.equal(unsupported.port.closed, true);
  assert.deepEqual(unsupported.port.acceptedActions, []);
  const session = new SerialProtocolSession(new MockPicoChannel());
  await session.handshake();
  await assert.rejects(session.sendPointClick(point), /未启用/);
  await assert.rejects(session.sendAction(point), /白名单/);
  await session.disconnect();
});

test('only a stable unique marker is sent; ACK, attempted action and result verification stay separate', async () => {
  const { port, connect, run, observe, reports } = fixture();
  await connect();
  run.arm(1);
  await observe();
  await observe([mark(.51)]);
  await observe([mark(), mark(.35)]);
  await observe();
  assert.equal(port.acceptedActions.length, 0);
  await observe();
  assert.deepEqual(port.acceptedActions, [point]);
  assert.equal(port.framesReceived.at(-1).type, 'point');
  assert.equal(run.report.acknowledged, 1);
  assert.equal(run.report.verified, 0);
  assert.equal(run.report.lastAck.seq, 1);
  assert.deepEqual(run.report.lastAim.pixel, { x: 650, y: 550 });
  await observe([result]);
  assert.equal(run.report.phase, 'complete');
  assert.equal(run.report.verified, 1);
  assert.equal(run.report.device.connected, false);
  assert.equal(JSON.stringify(reports).includes(port.session), false);
  assert.equal(JSON.stringify(reports).includes(port.nonce), false);
  const program = makeProgram(map, starterFlow(target, setting));
  const trial = await rehearseFlow(program, setting, new Set());
  assert.equal(trial.verified, 1);
  assert.deepEqual(trial.lastAim.pixel, { x: 650, y: 550 });
});

test('changed resolution, invalid crop and challenge stop before any output', async () => {
  for (const [boxes, size] of [[[mark()], { width: 801, height: 450 }], [[mark(.105)], source],
    [[mark(), mark(.5, .5, 2)], source]]) {
    const f = fixture();
    await f.connect(); f.run.arm(1);
    await f.observe(); await f.observe(boxes, size);
    assert.equal(f.run.report.phase, 'stopped');
    assert.equal(f.port.closed, true);
    assert.equal(f.port.acceptedActions.length, 0);
  }
});

test('idle disconnect and firmware busy or fault immediately disarm; no late event can reopen', async () => {
  for (const state of ['busy', 'fault', 'disconnect']) {
    const f = fixture(makeProgram(), ['status', 'pointClick']);
    await f.connect();
    f.run.arm(1);
    await f.observe();
    if (state === 'disconnect') await f.port.close();
    else f.port.status(state, 1);
    assert.equal(f.run.report.phase, 'stopped');
    assert.equal(f.port.closed, true);
    const terminal = f.run.report;
    f.port.status('ready', 2);
    await f.observe();
    assert.equal(f.run.report, terminal);
    assert.deepEqual(f.port.acceptedActions, []);
  }
});

test('only fresh in-session heartbeats extend a monitored session, and late ready cannot revive it', async () => {
  const f = fixture(makeProgram(), ['pointClick', 'status']);
  await f.connect();
  f.run.arm(1);
  await f.observe([], source, 1_500);
  f.port.status('ready', 2);
  assert.equal(f.run.report.heartbeat, 2);
  await f.observe([], source, 1_500);
  assert.equal(f.run.report.phase, 'watch');
  f.port.status('ready', 2);
  f.port.status('fault', 1);
  const foreign = encodeFrame('status', 3, { protocol: 1, session: 'other', state: 'ready' });
  for (const listener of f.port.handlers) listener(foreign);
  assert.equal(f.run.report.heartbeat, 2);
  await f.observe([], source, 1_500);
  assert.equal(f.run.report.phase, 'stopped');
  assert.match(f.run.report.detail, /状态上报超时/);
  const delayed = fixture(makeProgram(), ['pointClick', 'status']);
  await delayed.connect();
  delayed.advance(3_100);
  delayed.port.status('ready', 1);
  assert.equal(delayed.run.report.phase, 'stopped');
  const legacy = fixture(makeProgram(null), ['mouseClick']);
  await legacy.connect();
  for (let i = 0; i < 4; i++) await legacy.observe([], source, 1_000);
  assert.equal(legacy.run.report.phase, 'ready');
  legacy.run.stop();
});

test('a late absolute ACK never verifies or retries, even if its sequence and token match', async () => {
  const f = fixture();
  await f.connect();
  f.run.arm(1);
  await f.observe();
  const respond = f.port.respond.bind(f.port);
  f.port.respond = (frame) => {
    const ack = respond(frame);
    f.advance(1_001);
    return ack;
  };
  await f.observe();
  assert.equal(f.run.report.acknowledged, 0);
  assert.match(f.run.report.detail, /过期/);
  await f.observe([result]);
  assert.equal(f.run.report.verified, 0);
  assert.equal(f.port.acceptedActions.length, 1);
});

test('a mismatched frame sequence cannot confirm a point, and a fault ends an in-flight action', async () => {
  const f = fixture(makeProgram(), ['status', 'pointClick']);
  const respond = f.port.respond.bind(f.port);
  f.port.respond = (frame) => {
    const reply = respond(frame);
    if (frame.type !== 'point') return reply;
    const payload = decodeFrame(reply).payload;
    assert.throws(() => encodeFrame('ack', 2, payload), /应答序号无效/);
    return encodeFrame('ack', 2, { ...payload, seq: 2 });
  };
  await f.connect();
  f.run.arm(1);
  await f.observe();
  const pending = f.observe();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.run.report.phase, 'sending');
  f.port.status('fault', 1);
  await pending;
  assert.match(f.run.report.detail, /设备报告故障/);
  assert.equal(f.run.report.acknowledged, 0);
  assert.equal(f.port.acceptedActions.length, 1);
});

test('web serial end-of-stream and read errors release locks and close the port once', async () => {
  for (const reason of ['end', 'read error']) {
    let controller;
    let closed = 0;
    const port = {
      readable: new ReadableStream({ start(c) { controller = c; } }),
      writable: new WritableStream(),
      async close() { closed++; },
    };
    const channel = new WebSerialChannel(port);
    await channel.startReading();
    let lost = 0;
    channel.onDisconnect(() => { lost++; });
    if (reason === 'end') controller.close();
    else controller.error(new Error('read error'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await channel.close();
    assert.equal(lost, 1);
    assert.equal(closed, 1);
    assert.equal(port.readable.locked, false);
    assert.equal(port.writable.locked, false);
  }
});

test('an early ACK cannot release the driver while write is stalled, and cannot cancel the deadline', async () => {
  const port = new MockPicoChannel();
  const session = new SerialProtocolSession(port, { ackTimeoutMs: 35 });
  await session.handshake();
  const write = port.write.bind(port);
  port.write = async (bytes) => {
    await write(bytes);
    return new Promise(() => {});
  };
  const first = session.sendAction(click);
  await Promise.resolve();
  assert.equal(port.framesSent.at(-1).type, 'ack');
  assert.equal(session.inFlight, true);
  await assert.rejects(session.sendAction(click), /不会排队/);
  await assert.rejects(first, /超时/);
  assert.equal(port.acceptedActions.length, 1);
  assert.equal(session.ready, false);
  await session.disconnect();
});
