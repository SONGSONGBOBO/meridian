import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DETECTION_RATES,
  TEXT_RATES,
  LatestSampler,
  pairObservation,
  splitStreamSettings,
  streamRates,
} from '../src/modules/vision/recognition/cadence.ts';
import { needsTakeover } from '../src/modules/vision/safety.ts';
import { isFreshObservation } from '../src/modules/vision/actions/model.ts';
import { createFrameGate, labelEdges, updateFrameGateRate } from '../src/modules/vision/recognition/logic.ts';
import { createVideoScheduler } from '../src/modules/vision/recognition/videoScheduler.ts';
import { presentFrame } from '../src/modules/vision/recognition/capture.ts';
import { SceneTracker, signalClasses, summarizeSkills } from '../src/modules/vision/recognition/scene.ts';

function clock() {
  let at = 0;
  const timers = new Set();
  return {
    now: () => at,
    after(callback, delay) {
      const timer = { callback, due: at + delay };
      timers.add(timer);
      assert.equal(timers.size, 1, 'there can only be one OCR wakeup');
      return () => timers.delete(timer);
    },
    advance(ms) {
      at += ms;
      for (const timer of [...timers]) {
        if (at < timer.due) continue;
        timers.delete(timer);
        timer.callback();
      }
    },
    count: () => timers.size,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const frame = (id) => ({
  frameId: id,
  capturedAt: 1000 + id * 50,
  captureStartedAt: id * 50,
  frame: { blob: new Blob([String(id)], { type: 'image/jpeg' }), width: 1280, height: 720 },
  detection: { detections: [{ classId: id }], texts: [], backend: 'onnx', blocked: false, latencyMs: 10 },
  revision: 2,
  mediaGeneration: 0,
});

test('detection and text rates are independent and only pair distinct checked frames', () => {
  assert.deepEqual(DETECTION_RATES, [0.5, 1, 2, 3, 4, 6, 8, 12]);
  assert.deepEqual(TEXT_RATES, [0.5, 1, 2, 3, 4]);
  assert.deepEqual(streamRates(true, true, 12, 1), { capture: 12, ocr: 1 });
  assert.deepEqual(streamRates(true, true, 12, 10), { capture: 12, ocr: 4 });
  assert.deepEqual(streamRates(false, true, 1, 4), { capture: 4, ocr: 4 });
  assert.deepEqual(streamRates(true, false, 12, 4), { capture: 12, ocr: 0 });
  assert.deepEqual(streamRates(true, true, 0.5, 4), { capture: 0.5, ocr: 0.5 });
  assert.deepEqual(streamRates(true, true, 12, 4), { capture: 12, ocr: 4 });
});

test('detection omits OCR ROI, native Burn text goes to ONNX, single-purpose paths are unchanged', () => {
  const roi = { x: 0.5, y: 0.2, w: 0.8, h: 0.25 };
  for (const backend of ['onnx', 'auto', 'python', 'burn']) {
    const combined = { backend, modelId: 'y', ocr: true, confidence: 0.45, roi };
    assert.deepEqual(splitStreamSettings(combined), {
      primary: { backend, modelId: 'y', confidence: 0.45, ocr: false },
      text: { backend: backend === 'burn' ? 'onnx' : backend, ocr: true, confidence: 0.45, roi },
    });
    const detection = { backend, modelId: 'y', ocr: false, confidence: 0.45 };
    assert.deepEqual(splitStreamSettings(detection), { primary: detection, text: null });
  }
  const text = { ocr: true, confidence: 0.45, roi };
  assert.deepEqual(splitStreamSettings(text), { primary: text, text: null });
});

test('a static window gets its last change exactly once and idle time has no periodic work', async () => {
  const time = clock();
  const ids = [];
  const sampler = new LatestSampler(1, async (source) => ids.push(source.frameId), assert.fail, time);
  sampler.offer(frame(1));
  await flush();
  time.advance(100);
  sampler.offer(frame(2));
  sampler.offer(frame(3));
  time.advance(899);
  assert.deepEqual(ids, [1]);
  time.advance(1);
  await flush();
  assert.deepEqual(ids, [1, 3]);
  assert.equal(time.count(), 0);
  time.advance(60_000);
  assert.equal(ids.length, 2);
  sampler.offer(frame(4));
  await flush();
  assert.deepEqual(ids, [1, 3, 4]);
  assert.equal(time.count(), 0);
});

test('preview copies the checked frame instead of sampling the live video again', () => {
  const source = { width: 1280, height: 720, pixels: 'original' };
  const target = {
    width: 640, height: 360, dataset: {},
    getContext: () => ({
      drawImage: (image, x, y) => {
        assert.equal(image, source);
        assert.equal(x + y, 0);
        target.pixels = image.pixels;
      },
    }),
  };
  presentFrame(source, target, 21);
  source.pixels = 'next';
  assert.equal(target.width, 1280);
  assert.equal(target.height, 720);
  assert.equal(target.dataset.frame, '21');
  assert.equal(target.pixels, 'original');
  presentFrame(source, target, 22);
  assert.equal(target.dataset.frame, '22');
  assert.equal(target.pixels, 'next');
});

test('coincident declarations keep both boxes and separate their labels', () => {
  const box = { x: 0.5, y: 0.5, w: 0.1, h: 0.15 };
  assert.deepEqual(labelEdges([box, box], 800, 450), ['above', 'below']);
  assert.deepEqual(labelEdges([{ ...box, y: 0.08 }], 800, 450), ['below']);
  assert.deepEqual(labelEdges([{ ...box, y: 0.95 }], 800, 450), ['above']);
});

test('slow OCR holds one lease, keeps only the most recent approved candidate, no catch-up bursts', async () => {
  const time = clock();
  const ids = [];
  const pending = Promise.withResolvers();
  const sampler = new LatestSampler(1, async (source) => {
    ids.push(source.frameId);
    if (source.frameId === 1) await pending.promise;
  }, assert.fail, time);
  sampler.offer(frame(1));
  for (let i = 2; i <= 60; i++) {
    time.advance(85);
    sampler.offer(frame(i));
  }
  assert.equal(time.count(), 0);
  assert.deepEqual(ids, [1]);
  pending.resolve();
  await flush();
  assert.deepEqual(ids, [1, 60]);
  assert.equal(time.count(), 0);
  const challenge = frame(61);
  challenge.detection.blocked = true;
  sampler.offer(challenge);
  assert.equal(time.count(), 0);
});

test('live rate changes reschedule only the pending deadline, pausing discards candidates', async () => {
  const time = clock();
  const ids = [];
  const sampler = new LatestSampler(1, async (source) => ids.push(source.frameId), assert.fail, time);
  sampler.offer(frame(1));
  await flush();
  time.advance(300);
  sampler.offer(frame(2));
  sampler.updateRate(4);
  await flush();
  assert.deepEqual(ids, [1, 2]);
  sampler.offer(frame(3));
  sampler.updateRate(0.5);
  time.advance(1200);
  assert.deepEqual(ids, [1, 2]);
  sampler.discardPending();
  assert.equal(time.count(), 0);
  time.advance(4000);
  sampler.offer(frame(4));
  await flush();
  sampler.offer(frame(5));
  sampler.stop();
  sampler.offer(frame(6));
  time.advance(3000);
  assert.equal(time.count(), 0);
  assert.deepEqual(ids, [1, 2, 4]);
});

test('a failed text check stops pending work, while cancellation does not surface late errors', async () => {
  for (const stopped of [true, false]) {
    const time = clock();
    const pending = Promise.withResolvers();
    const errors = [];
    const sampler = new LatestSampler(4, () => pending.promise, (err) => errors.push(err), time);
    sampler.offer(frame(1));
    sampler.offer(frame(2));
    if (stopped) sampler.stop();
    pending.reject(new Error('unavailable'));
    await flush();
    time.advance(1000);
    assert.equal(errors.length, stopped ? 0 : 1);
    assert.equal(time.count(), 0);
  }
});

test('skills are derived from current-frame detections without a second model pass', () => {
  const classes = signalClasses(['player', 'skill_ready', '冷却技能', 'scene_lobby', '地图场景', 'verification_required']);
  assert.deepEqual([...classes.skills], [1, 2]);
  assert.deepEqual([...classes.scenes], [3, 4]);
  const boxes = [
    { classId: 1, confidence: 0.8 },
    { classId: 2, confidence: 0.4 },
    { classId: 0, confidence: 0.9 },
    { classId: 1, confidence: 0.98 },
  ];
  assert.deepEqual(summarizeSkills(boxes, classes.skills), [
    { classId: 1, count: 2, confidence: 0.98 },
    { classId: 2, count: 1, confidence: 0.4 },
  ]);
  assert.deepEqual(summarizeSkills([], classes.skills), []);
  assert.equal(boxes[0].confidence, 0.8);
});

test('scene changes need two successive labels, independent of motion, order and one-frame flicker', () => {
  const scenes = new Set([3, 4]);
  const tracker = new SceneTracker();
  const check = (...ids) => tracker.observe(ids.map((classId, i) => ({
    classId, confidence: 0.8, x: i / ids.length,
  })), scenes);
  assert.deepEqual(check(3, 2), { id: 3, changed: false });
  assert.deepEqual(check(4), { id: 3, changed: false });
  assert.deepEqual(check(2, 3), { id: 3, changed: false });
  assert.deepEqual(check(4, 3), { id: 3, changed: false });
  assert.deepEqual(check(4), { id: 3, changed: false });
  assert.deepEqual(check(2, 4), { id: 4, changed: true });
  assert.deepEqual(check(4), { id: 4, changed: false });
  assert.deepEqual(check(), { id: 4, changed: false });
  assert.deepEqual(check(), { id: null, changed: true });
  assert.deepEqual(check(4), { id: null, changed: false });
  assert.deepEqual(check(4), { id: 4, changed: true });
});

test('scene urgency advances the text deadline once but respects the OCR and detector caps', async () => {
  for (const maxHz of [4, 2]) {
    const time = clock();
    const seen = [];
    const sampler = new LatestSampler(0.5, (input, priority) => {
      seen.push([input.frameId, priority, time.now()]);
    }, assert.fail, time, maxHz);
    sampler.offer(frame(1));
    await flush();
    time.advance(50);
    sampler.offer(frame(2));
    sampler.offer(frame(3), true);
    sampler.offer(frame(4));
    const bound = 1000 / maxHz;
    time.advance(bound - 51);
    assert.equal(seen.length, 1);
    time.advance(1);
    await flush();
    assert.deepEqual(seen[1], [4, true, bound]);
    sampler.offer(frame(5));
    time.advance(1999);
    assert.equal(seen.length, 2);
    time.advance(1);
    assert.deepEqual(seen[2], [5, false, bound + 2000]);
  }
});

test('a scene switch drops the pending image from the previous scene and coalesces changes', async () => {
  const time = clock();
  const first = Promise.withResolvers();
  const calls = [];
  const sampler = new LatestSampler(1, async (source, urgent) => {
    calls.push([source.frameId, urgent]);
    if (source.frameId === 1) await first.promise;
  }, assert.fail, time);
  sampler.offer(frame(1));
  sampler.offer(frame(2));
  time.advance(450);
  sampler.discardPending();
  sampler.offer(frame(3), true);
  sampler.offer(frame(4), true);
  sampler.offer(frame(5));
  first.resolve();
  await flush();
  assert.deepEqual(calls, [[1,false], [5,true]]);
  assert.equal(time.count(), 0);
});

test('late text belongs only to its source image, never refreshes the age of evidence', () => {
  const source = frame(9);
  const result = {
    detections: [], texts: [{ text: 'ready' }], backend: 'python', blocked: false, latencyMs: 3110,
  };
  const pair = pairObservation(source, result);
  assert.equal(pair.frameId, 9);
  assert.equal(pair.frame.blob, source.frame.blob);
  assert.equal(pair.observation.capturedAt, source.capturedAt);
  assert.deepEqual(pair.observation.detections, [{ classId: 9 }]);
  assert.equal(pair.observation.texts[0].text, 'ready');
  assert.equal(pair.observation.backend, 'onnx');
  assert.equal(pair.textBackend, 'python');
  assert.equal(isFreshObservation(pair.observation, 5000, 5000), false);
  const blocked = pairObservation(source, { ...result, blocked: true });
  assert.equal(blocked.observation.blocked, true);
  assert.equal(blocked.observation.texts.length, 0);
  assert.equal(blocked.observation.detections.length, 0);
  assert.equal(needsTakeover({ ...result, texts: [{ text: '验证码' }] }, []), true);
  assert.equal(needsTakeover({ ...result, texts: [{ text: 'Ｐｌｅａｓｅ Ｓｉｇｎ Ｉｎ' }] }, []), true);
  assert.equal(needsTakeover(frame(1).detection, ['hero', 'verification_required']), true);
});

function schedulerFixture(mode, callbacks = true) {
  const time = clock();
  const gate = createFrameGate(4, 0);
  let presents = 0;
  let callId = 0;
  const waiting = new Map();
  const video = Object.assign(new EventTarget(), {
    readyState: 4, paused: false, ended: false, seeking: false,
    videoWidth: 1280, videoHeight: 720, currentTime: 0,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: presents, droppedVideoFrames: 0 }),
    requestVideoFrameCallback: callbacks ? (fn) => {
      const id = ++callId;
      waiting.set(id, fn);
      assert.equal(waiting.size, 1);
      return id;
    } : undefined,
    cancelVideoFrameCallback: (handle) => waiting.delete(handle),
  });
  const ticks = [];
  const events = [];
  let hold;
  const scheduler = createVideoScheduler({
    video, gate, mode, clock: time, active: () => true,
    onFrame: async ({ captureStartedAt, checkContent }) => {
      ticks.push({ at: captureStartedAt, checkContent });
      if (hold) await hold.promise;
    },
    onSize: () => events.push('resize'),
    onPause: () => events.push('pause'),
    onSeek: () => events.push('seek'),
  });
  return {
    time, gate, waiting, video, scheduler, ticks, events,
    present() {
      presents++;
      video.currentTime += 1 / 30;
      for (const [handle, callback] of [...waiting]) {
        waiting.delete(handle);
        callback(time.now(), { mediaTime: video.currentTime, presentedFrames: presents });
      }
    },
    hold() {
      hold = Promise.withResolvers();
      return () => { hold.resolve(); hold = undefined; };
    },
  };
}

test('a single presentation while busy is sampled at the deadline, without waiting for another frame', async () => {
  const s = schedulerFixture('display');
  const release = s.hold();
  s.scheduler.reschedule();
  assert.equal(s.ticks.length, 1);
  s.present();
  s.time.advance(200);
  assert.equal(s.time.count(), 0);
  assert.equal(s.waiting.size, 0);
  release();
  await flush();
  s.time.advance(50);
  await flush();
  assert.deepEqual(s.ticks, [{at: 0, checkContent: true}, {at: 250, checkContent: true}]);
  s.time.advance(250);
  assert.equal(s.waiting.size, 1);
  assert.equal(s.time.count(), 0);
  s.scheduler.dispose();
  assert.equal(s.waiting.size, 0);
  s.present();
  s.video.dispatchEvent(new Event('playing'));
  s.time.advance(120_000);
  assert.equal(s.ticks.length, 2);
});

test('real-time rate changes and a seek cannot leave duplicate video callbacks behind', async () => {
  const s = schedulerFixture('video');
  s.scheduler.reschedule();
  const [obsolete] = s.waiting.values();
  updateFrameGateRate(s.gate, 12, s.time.now());
  s.scheduler.reschedule();
  obsolete(0, { mediaTime: 0 });
  assert.equal(s.ticks.length, 0);
  assert.equal(s.waiting.size, 1);
  s.present();
  await flush();
  assert.equal(s.time.count(), 1);
  s.video.paused = true;
  s.video.dispatchEvent(new Event('pause'));
  s.video.seeking = true;
  s.video.dispatchEvent(new Event('seeking'));
  assert.deepEqual(s.events, ['pause', 'pause', 'seek']);
  s.present();
  s.video.seeking = false;
  s.video.dispatchEvent(new Event('seeked'));
  s.time.advance(3_000);
  assert.equal(s.time.count(), 0);
  assert.equal(s.ticks.length, 1);
  s.video.paused = false;
  s.video.dispatchEvent(new Event('playing'));
  await flush();
  assert.deepEqual(s.ticks[1], { at: 3000, checkContent: false });
  s.scheduler.dispose();
  assert.equal(s.time.count(), 0);
});

test('the fallback waits on identical media time and disposes cleanly during inference', async () => {
  const s = schedulerFixture('video', false);
  s.scheduler.reschedule();
  await flush();
  s.time.advance(250);
  s.time.advance(250);
  assert.deepEqual(s.ticks, [{at: 0, checkContent: true}]);
  const release = s.hold();
  s.present();
  s.time.advance(250);
  assert.equal(s.ticks.length, 2);
  s.scheduler.dispose();
  release();
  await flush();
  assert.equal(s.time.count(), 0);
  assert.equal(s.gate.inFlight, false);
});
