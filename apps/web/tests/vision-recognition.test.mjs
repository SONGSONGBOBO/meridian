import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FPS_WINDOW_SIZE,
  LATENCY_WINDOW_SIZE,
  MAX_CAPTURE_FPS,
  MAX_OCR_SOURCE_DIMENSION,
  MAX_OCR_FPS,
  MIN_CAPTURE_FPS,
  base64FromDataUrl,
  buildInferPayload,
  buildStreamInferSettings,
  captureDimensionForSettings,
  captureSessionGroup,
  countBusySkips,
  createFrameGate,
  createRecognitionMetricWindow,
  deferFrameGate,
  discardFrameGateCapture,
  displayCaptureSupport,
  effectiveRecognitionFps,
  finishFrameGate,
  fitFrameSize,
  frameGateTick,
  hardExampleName,
  liveActionAllowed,
  normalizeRoi,
  observationNeedsTakeover,
  overlayRectPercent,
  overlayStyle,
  planHardExample,
  presentedFrameIdentity,
  recordRecognitionMetric,
  recognitionOutcome,
  roiFromDrag,
  sampledRecognitionFps,
  shouldPublishRecognitionStats,
  summarizeRecognitionMetrics,
  updateFrameGateRate,
  validateRecognitionSettings,
  videoGroupForFile,
} from '../src/modules/vision/recognition/logic.ts';
import { sameFrameBytes } from '../src/modules/vision/recognition/capture.ts';

const detection = (overrides = {}) => ({
  classId: 0,
  x: 0.5,
  y: 0.5,
  w: 0.2,
  h: 0.2,
  confidence: 0.8,
  ...overrides,
});

const observation = (overrides = {}) => ({
  detections: [detection()],
  texts: [],
  latencyMs: 12,
  blocked: false,
  ...overrides,
});

test('overlay geometry clamps boxes to the normalized frame', () => {
  assert.deepEqual(overlayRectPercent({ x: 0.5, y: 0.5, w: 0.2, h: 0.4 }), {
    left: 40,
    top: 30,
    width: 20,
    height: 40,
  });
  assert.deepEqual(overlayRectPercent({ x: 0.02, y: 0.99, w: 0.2, h: 0.2 }), {
    left: 0,
    top: 89,
    width: 12,
    height: 11,
  });
  assert.deepEqual(overlayRectPercent({ x: Number.NaN, y: 0, w: 1, h: 1 }), {
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(overlayStyle({ x: 0.5, y: 0.5, w: 0.5, h: 0.25 }), {
    left: '25%',
    top: '37.5%',
    width: '50%',
    height: '25%',
  });
});

test('OCR ROI drag produces centered normalized coordinates and rejects tiny or invalid drags', () => {
  assert.deepEqual(roiFromDrag({ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.7 }), {
    x: 0.4,
    y: 0.5,
    w: 0.4,
    h: 0.4,
  });
  assert.deepEqual(roiFromDrag({ x: 1.4, y: -0.2 }, { x: 0.8, y: 0.2 }), {
    x: 0.9,
    y: 0.1,
    w: 0.2,
    h: 0.2,
  });
  assert.equal(roiFromDrag({ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.8 }), null);
  assert.equal(roiFromDrag({ x: Number.NaN, y: 0 }, { x: 0.5, y: 0.5 }), null);

  assert.deepEqual(normalizeRoi({ x: 0.01, y: 0.99, w: 0.4, h: 0.2 }), {
    x: 0.2,
    y: 0.9,
    w: 0.4,
    h: 0.2,
  });
  assert.equal(normalizeRoi({ x: 0.5, y: 0.5, w: 0, h: 0.2 }), undefined);
  assert.equal(normalizeRoi(null), undefined);
});

test('frame gate enforces rate limit, permits only one in-flight frame and skips while busy', () => {
  assert.equal(createFrameGate(0.1).fps, MIN_CAPTURE_FPS);
  assert.equal(createFrameGate(99).fps, MAX_CAPTURE_FPS);
  assert.equal(MAX_CAPTURE_FPS, 12);
  assert.equal(MAX_OCR_FPS, 4);
  assert.equal(effectiveRecognitionFps(12, false), 12);
  assert.equal(effectiveRecognitionFps(12, true), 4);
  assert.equal(effectiveRecognitionFps(0.1, false), MIN_CAPTURE_FPS);
  assert.equal(effectiveRecognitionFps(Number.NaN, false), 3);

  const gate = createFrameGate(2, 1000);
  assert.equal(gate.intervalMs, 500);
  assert.equal(frameGateTick(gate, 1000), 'capture');
  assert.equal(gate.inFlight, true);
  assert.equal(frameGateTick(gate, 1016), 'skip-busy');
  assert.equal(frameGateTick(gate, 1032), 'skip-busy');
  assert.equal(gate.skipped, 2);
  finishFrameGate(gate);
  assert.equal(frameGateTick(gate, 1100), 'wait');
  assert.equal(frameGateTick(gate, 1499), 'wait');
  assert.equal(frameGateTick(gate, 1500), 'capture');
  finishFrameGate(gate);
  assert.equal(gate.captured, 2);

  const slow = createFrameGate(4, 0);
  assert.equal(frameGateTick(slow, 0), 'capture');
  assert.equal(frameGateTick(slow, 100), 'skip-busy');
  assert.equal(frameGateTick(slow, 250), 'skip-busy');
  assert.equal(slow.inFlight, true);
  finishFrameGate(slow);
  assert.equal(frameGateTick(slow, 260), 'capture');
  assert.equal(slow.captured, 2);
});

test('a busy gate counts skipped slots up to but excluding the next due frame', () => {
  const gate = createFrameGate(4, 0);
  frameGateTick(gate, 0);
  assert.equal(countBusySkips(gate, 250), 0);
  assert.equal(countBusySkips(gate, 251), 1);
  assert.equal(countBusySkips(gate, 750), 2);
  assert.equal(countBusySkips(gate, 760), 3);
  assert.equal(gate.inFlight, true);
});

test('recognition settings validate model/OCR choice, threshold, ROI and exclusive source target', () => {
  assert.deepEqual(
    validateRecognitionSettings({ modelId: 'job-1', ocr: false, confidence: 0.25 }),
    [],
  );
  assert.deepEqual(validateRecognitionSettings({ modelId: '', ocr: true, confidence: 0.25 }), []);
  assert.ok(
    validateRecognitionSettings({ modelId: '', ocr: false, confidence: 0.25 }).some((item) =>
      item.includes('OCR'),
    ),
  );
  assert.ok(
    validateRecognitionSettings({ modelId: 'job-1', ocr: false, confidence: 1.2 }).some((item) =>
      item.includes('0 到 1'),
    ),
  );
  assert.ok(
    validateRecognitionSettings({
      modelId: 'job-1',
      ocr: true,
      confidence: 0.25,
      roi: { x: 0.5, y: 0.5, w: 0, h: 0.3 },
    }).some((item) => item.includes('OCR 选区')),
  );

  const withRoi = buildInferPayload(
    {
      modelId: 'job-1',
      ocr: true,
      confidence: 0.35,
      roi: { x: 0.5, y: 0.5, w: 0.4, h: 0.2 },
    },
    { imageId: 'img-1' },
  );
  assert.deepEqual(withRoi.errors, []);
  assert.deepEqual(withRoi.payload, {
    modelId: 'job-1',
    imageId: 'img-1',
    ocr: true,
    confidence: 0.35,
    roi: { x: 0.5, y: 0.5, w: 0.4, h: 0.2 },
  });

  const withoutOcrRoi = buildInferPayload(
    {
      modelId: '',
      ocr: false,
      confidence: 0.4,
      roi: { x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
    },
    { frame: 'abc' },
  );
  assert.equal(withoutOcrRoi.payload, null);
  assert.ok(withoutOcrRoi.errors.length > 0);

  const framePayload = buildInferPayload(
    { modelId: '', ocr: true, confidence: 0.4 },
    { frame: 'aGVsbG8=' },
  );
  assert.deepEqual(framePayload.payload, {
    frame: 'aGVsbG8=',
    ocr: true,
    confidence: 0.4,
  });
  const ocrModelPayload = buildInferPayload(
    { modelId: 'job-2', ocr: false, confidence: 0.4 },
    { imageId: 'img-2' },
  );
  assert.equal('roi' in ocrModelPayload.payload, false);
  assert.ok(
    buildInferPayload({ modelId: 'job-2', ocr: false, confidence: 0.4 }, {}).errors.some((item) =>
      item.includes('必须且只能'),
    ),
  );
  assert.ok(
    buildInferPayload(
      { modelId: 'job-2', ocr: false, confidence: 0.4 },
      { imageId: 'img-2', frame: 'abc' },
    ).errors.some((item) => item.includes('必须且只能')),
  );
});

test('JPEG frame extraction only accepts base64 JPEG data URLs', () => {
  assert.equal(base64FromDataUrl('data:image/jpeg;base64,QUJD'), 'QUJD');
  assert.equal(base64FromDataUrl('data:image/jpg;base64,QU\nJD'), 'QUJD');
  assert.equal(base64FromDataUrl('data:image/png;base64,QUJD'), null);
  assert.equal(base64FromDataUrl('data:text/plain;base64,QUJD'), null);
  assert.equal(base64FromDataUrl('not-a-data-url'), null);
});

test('display capture compatibility explains missing API and insecure context', () => {
  const supported = displayCaptureSupport({ hasGetDisplayMedia: true, isSecureContext: true });
  assert.equal(supported.supported, true);
  assert.equal(supported.secureContext, true);
  assert.match(supported.message, /离线游戏测试/);

  const missing = displayCaptureSupport({ hasGetDisplayMedia: false, isSecureContext: true });
  assert.equal(missing.supported, false);
  assert.match(missing.message, /不支持.*getDisplayMedia/);

  const insecure = displayCaptureSupport({ hasGetDisplayMedia: true, isSecureContext: false });
  assert.equal(insecure.supported, false);
  assert.equal(insecure.secureContext, false);
  assert.match(insecure.message, /安全上下文/);
});

test('ActionPanel live flag is true only during an active, visible, unblocked display capture', () => {
  const base = {
    source: 'display',
    captureActive: true,
    running: true,
    blocked: false,
    hidden: false,
  };
  assert.equal(liveActionAllowed(base), true);
  assert.equal(liveActionAllowed({ ...base, source: 'sample' }), false);
  assert.equal(liveActionAllowed({ ...base, source: 'video' }), false);
  assert.equal(liveActionAllowed({ ...base, captureActive: false }), false);
  assert.equal(liveActionAllowed({ ...base, running: false }), false);
  assert.equal(liveActionAllowed({ ...base, blocked: true }), false);
  assert.equal(liveActionAllowed({ ...base, hidden: true }), false);
});

test('recording groups stay stable per video/session and hard-example names are safe and unique', () => {
  const video = { name: ' 游戏 录像 & demo.mp4', size: 1024, lastModified: 1700 };
  const group = videoGroupForFile(video);
  assert.equal(group, videoGroupForFile({ ...video }));
  assert.match(group, /^video-[A-Za-z0-9_-]+$/);
  assert.notEqual(group, videoGroupForFile({ ...video, size: 1025 }));
  assert.notEqual(group, videoGroupForFile({ ...video, name: 'other.mp4' }));

  const display = captureSessionGroup('Session ABC/123');
  assert.equal(display, captureSessionGroup('Session ABC/123'));
  assert.match(display, /^display-[A-Za-z0-9_-]+$/);

  const name1 = hardExampleName('video', '../../demo.mp4', 1, group);
  const name2 = hardExampleName('video', '../../demo.mp4', 2, group);
  assert.match(name1, /\.jpg$/);
  assert.equal(name1.includes('/'), false);
  assert.equal(name1.includes('\\'), false);
  assert.notEqual(name1, name2);
  assert.equal(name1, hardExampleName('video', '../../demo.mp4', 1, group));
});

test('frame capture size preserves aspect ratio and bounds the longest side', () => {
  assert.deepEqual(fitFrameSize(1920, 1080, 1280), { width: 1280, height: 720 });
  assert.deepEqual(fitFrameSize(640, 360, 1280), { width: 640, height: 360 });
  assert.deepEqual(fitFrameSize(1080, 1920, 1280), { width: 720, height: 1280 });
  assert.deepEqual(fitFrameSize(0, 1080, 1280), { width: 0, height: 0 });
  assert.equal(MAX_OCR_SOURCE_DIMENSION, 960);
  assert.equal(
    captureDimensionForSettings({ modelId: '', ocr: true, confidence: 0.3 }),
    960,
  );
  assert.equal(
    captureDimensionForSettings({ modelId: 'job-1', ocr: true, confidence: 0.3 }),
    1280,
  );
  assert.equal(
    captureDimensionForSettings({ modelId: 'job-1', ocr: false, confidence: 0.3 }),
    1280,
  );
});

test('hard-example planner filters verification classes and sends low-confidence/no-hit/error to pending review', () => {
  const classes = ['player', 'enemy', 'verification_required'];
  const low = observation({
    detections: [detection({ confidence: 0.1, classId: 0 })],
  });
  const lowPlan = planHardExample({
    source: 'video',
    observation: low,
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    classes,
  });
  assert.equal(lowPlan.eligible, true);
  assert.equal(lowPlan.kind, 'low-confidence');
  assert.equal(lowPlan.boxes.length, 1);
  assert.equal(lowPlan.boxes[0].classId, 0);

  const noHitPlan = planHardExample({
    source: 'display',
    observation: observation({ detections: [] }),
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    classes,
  });
  assert.equal(noHitPlan.eligible, true);
  assert.equal(noHitPlan.kind, 'no-hit');
  assert.deepEqual(noHitPlan.boxes, []);
  assert.match(noHitPlan.reason, /不会自动确认负样本/);

  const errorPlan = planHardExample({
    source: 'video',
    observation: null,
    confidence: 0.25,
    failed: true,
    hasFrame: true,
    classes,
  });
  assert.equal(errorPlan.eligible, true);
  assert.equal(errorPlan.kind, 'error');
  assert.deepEqual(errorPlan.boxes, []);

  const blockedPlan = planHardExample({
    source: 'display',
    observation: observation({ detections: [], blocked: true, reason: '验证码' }),
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    classes,
  });
  assert.equal(blockedPlan.eligible, false);
  assert.equal(blockedPlan.kind, 'blocked');
  assert.deepEqual(blockedPlan.boxes, []);

  const notRun = planHardExample({
    source: 'video',
    observation: null,
    confidence: 0.25,
    failed: false,
    hasFrame: false,
    classes,
  });
  assert.equal(notRun.eligible, false);
  assert.equal(notRun.kind, 'not-run');

  const verificationLookalike = observation({
    detections: [detection({ classId: 2, confidence: 0.99 })],
  });
  assert.equal(observationNeedsTakeover(verificationLookalike, classes), true);
  assert.equal(
    recognitionOutcome(verificationLookalike, classes, 0.25, false),
    'blocked',
  );
  assert.equal(
    planHardExample({
      source: 'video',
      observation: verificationLookalike,
      confidence: 0.25,
      failed: false,
      hasFrame: true,
      classes,
    }).eligible,
    false,
  );
});

test('hard-example planner protects manual sample annotations and requires a frame for errors', () => {
  const classes = ['player', 'enemy', 'verification_required'];
  const obs = observation({ detections: [detection({ classId: 0, confidence: 0.8 })] });
  const reviewed = {
    id: 's1',
    name: 's1.jpg',
    group: 'g1',
    width: 100,
    height: 100,
    reviewed: true,
    boxes: [],
  };
  const protectedPlan = planHardExample({
    source: 'sample',
    observation: obs,
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    sample: reviewed,
    classes,
  });
  assert.equal(protectedPlan.eligible, false);
  assert.match(protectedPlan.reason, /不覆盖手工标注/);

  const manualBox = {
    ...reviewed,
    reviewed: false,
    boxes: [{ classId: 0, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
  };
  const manualPlan = planHardExample({
    source: 'sample',
    observation: obs,
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    sample: manualBox,
    classes,
  });
  assert.equal(manualPlan.eligible, false);

  const pending = { ...reviewed, reviewed: false, boxes: [] };
  const pendingPlan = planHardExample({
    source: 'sample',
    observation: obs,
    confidence: 0.25,
    failed: false,
    hasFrame: true,
    sample: pending,
    classes,
  });
  assert.equal(pendingPlan.eligible, true);
  assert.equal(pendingPlan.boxes.length, 1);

  const missingFrame = planHardExample({
    source: 'video',
    observation: null,
    confidence: 0.25,
    failed: true,
    hasFrame: false,
    classes,
  });
  assert.equal(missingFrame.eligible, false);
});

test('stream inference settings reuse validation and omit unused target fields', () => {
  const modelOnly = buildStreamInferSettings({
    backend: 'auto',
    modelId: '  job-1  ',
    ocr: false,
    confidence: 0.25,
    roi: { x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
  });
  assert.deepEqual(modelOnly.errors, []);
  assert.deepEqual(modelOnly.settings, {
    backend: 'auto',
    modelId: 'job-1',
    ocr: false,
    confidence: 0.25,
  });

  const ocr = buildStreamInferSettings({
    modelId: '',
    ocr: true,
    confidence: 0.4,
    roi: { x: 0.5, y: 0.5, w: 0.4, h: 0.2 },
  });
  assert.deepEqual(ocr.settings, {
    ocr: true,
    confidence: 0.4,
    roi: { x: 0.5, y: 0.5, w: 0.4, h: 0.2 },
  });

  const invalid = buildStreamInferSettings({ modelId: '', ocr: false, confidence: 0.25 });
  assert.equal(invalid.settings, null);
  assert.ok(invalid.errors.length > 0);
});

test('presented frame identity prefers media time and falls back deterministically', () => {
  assert.equal(
    presentedFrameIdentity({ mediaTime: 1.25, presentedFrames: 42, currentTime: 9 }),
    'media:1.25',
  );
  assert.equal(presentedFrameIdentity({ presentedFrames: 42, currentTime: 9 }), 'presented:42');
  assert.equal(presentedFrameIdentity({ currentTime: 1.25 }), 'clock:1.25');
  assert.equal(presentedFrameIdentity({ mediaTime: Number.NaN }), null);
});

test('same-frame checks compare JPEG bytes exactly and never rely on a hash', () => {
  const previous = new Uint8Array([255, 216, 0, 1, 2, 3]);
  assert.equal(sameFrameBytes(previous, previous.slice()), true);
  const changedByte = previous.slice();
  changedByte[4] = 9;
  assert.equal(sameFrameBytes(previous, changedByte), false);
  assert.equal(sameFrameBytes(previous, previous.slice(0, 5)), false);
});

test('live frame gate rate update preserves in-flight state and reclamps from the last start', () => {
  const gate = createFrameGate(4, 1000);
  assert.equal(frameGateTick(gate, 1000), 'capture');
  assert.equal(gate.nextAt, 1250);

  updateFrameGateRate(gate, 2, 1100);
  assert.equal(gate.fps, 2);
  assert.equal(gate.intervalMs, 500);
  assert.equal(gate.nextAt, 1500);
  assert.equal(gate.inFlight, true);
  assert.equal(gate.captured, 1);
  assert.equal(gate.skipped, 0);

  finishFrameGate(gate);
  updateFrameGateRate(gate, 99, 1200);
  assert.equal(gate.fps, MAX_CAPTURE_FPS);
  assert.equal(gate.intervalMs, 1000 / MAX_CAPTURE_FPS);
  assert.equal(gate.nextAt, 1200);
  assert.equal(gate.captured, 1);

  const waiting = createFrameGate(2, 0);
  assert.equal(frameGateTick(waiting, 0), 'capture');
  finishFrameGate(waiting);
  deferFrameGate(waiting, 200);
  assert.equal(waiting.nextAt, 700);
  updateFrameGateRate(waiting, 4, 300);
  assert.equal(waiting.nextAt, 450);
  assert.equal(waiting.inFlight, false);

  const slow = createFrameGate(4, 0);
  updateFrameGateRate(slow, 0.01, 0);
  assert.equal(slow.fps, MIN_CAPTURE_FPS);
  assert.equal(slow.intervalMs, 2000);
  assert.equal(effectiveRecognitionFps(12, true), MAX_OCR_FPS);
});

test('discarding a duplicate capture does not count it as new evidence', () => {
  const gate = createFrameGate(2, 1000);
  assert.equal(frameGateTick(gate, 1000), 'capture');
  discardFrameGateCapture(gate);
  assert.equal(gate.captured, 0);
  assert.equal(gate.inFlight, false);
  deferFrameGate(gate, 1200);
  assert.equal(gate.nextAt, 1700);
});

test('recognition metrics stay bounded and separate end-to-end p50/p95 from server latency', () => {
  let metrics = createRecognitionMetricWindow();
  metrics = recordRecognitionMetric(metrics, {
    endToEndMs: 10,
    completedAt: 0,
    serverLatencyMs: 4,
  });
  metrics = recordRecognitionMetric(metrics, {
    endToEndMs: 20,
    completedAt: 500,
    serverLatencyMs: 7,
  });
  metrics = recordRecognitionMetric(metrics, {
    endToEndMs: 30,
    completedAt: 1000,
    serverLatencyMs: null,
  });
  metrics = recordRecognitionMetric(metrics, {
    endToEndMs: 40,
    completedAt: 1500,
    serverLatencyMs: null,
  });
  const summary = summarizeRecognitionMetrics(metrics);
  assert.equal(summary.endToEndP50Ms, 25);
  assert.equal(summary.endToEndP95Ms, 38.5);
  assert.equal(summary.sampledFps, 2);
  assert.equal(summary.lastServerLatencyMs, 7);
  assert.equal(sampledRecognitionFps([100, 100]), 0);

  for (let index = 0; index < LATENCY_WINDOW_SIZE + 10; index += 1) {
    metrics = recordRecognitionMetric(metrics, {
      endToEndMs: 50 + index,
      completedAt: 2000 + index * 100,
      serverLatencyMs: 5,
    });
  }
  assert.equal(metrics.endToEndMs.length, LATENCY_WINDOW_SIZE);
  assert.equal(metrics.completedAt.length, FPS_WINDOW_SIZE);

  assert.equal(shouldPublishRecognitionStats(null, 0), true);
  assert.equal(shouldPublishRecognitionStats(1000, 1499), false);
  assert.equal(shouldPublishRecognitionStats(1000, 1500), true);
  assert.equal(shouldPublishRecognitionStats(1000, 900), true);
});
