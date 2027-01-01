import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  jobBackend,
  jobSupportsRuntimeExport,
  inferenceBackendsForProfile,
  modelDownloadFilename,
  normalizeBackends,
  normalizeInferBackend,
  planRecognitionWarmup,
  preferredTrainingBackend,
  trainingBackendChoices,
  validateInferenceBackends,
} from '../src/modules/vision/backends.ts';
import {
  VISION_PANELS_BY_PROFILE,
  parseVisionProfile,
  visionPanelsFor,
} from '../src/modules/vision/profile.ts';
import {
  buildDatasetPrecheck,
  getLatestSuccessfulModel,
  getLatestUsableModel,
  latestNativeModelForBackend,
  recommendTrainingOptions,
  switchTrainingBackend,
  trainingModelJobs,
  validateTrainingOptions,
} from '../src/modules/vision/training/model.ts';
import {
  buildInferPayload,
  countBusySkips,
  createFrameGate,
  finishFrameGate,
  frameGateTick,
  nextFrameDelay,
  validateRecognitionSettings,
} from '../src/modules/vision/recognition/logic.ts';
import { resizeCaptureCanvas } from '../src/modules/vision/recognition/capture.ts';

const sample = (id, group, boxes = [{ classId: 0, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }]) => ({
  id,
  name: `${id}.jpg`,
  group,
  width: 640,
  height: 360,
  reviewed: true,
  boxes,
});

const project = {
  id: 'project-1',
  name: 'Backend test',
  revision: 3,
  classes: ['player', 'verification_required'],
  images: [sample('a', 'group-a'), sample('b', 'group-b')],
};

const precheck = buildDatasetPrecheck(project);

function makeJob(overrides = {}) {
  return {
    id: 'job-1',
    projectId: 'project-1',
    revision: 3,
    status: 'succeeded',
    backend: 'python',
    hasOnnx: false,
    epoch: 10,
    epochs: 10,
    trainCount: 1,
    valCount: 1,
    createdAt: 100,
    message: 'done',
    metrics: { map50: 0.7 },
    hasModel: true,
    ...overrides,
  };
}

const configured = normalizeBackends({
  python: true,
  onnx: true,
  ocr: true,
  burn: true,
  burnPretrained: true,
  profile: 'full',
});

test('profiles default safely and map only their intended panels', () => {
  assert.equal(parseVisionProfile(undefined), 'legacy');
  assert.equal(parseVisionProfile('unknown-profile'), 'legacy');
  assert.equal(parseVisionProfile(' TRAIN-RUST '), 'train-rust');
  assert.deepEqual([...visionPanelsFor('label')], ['annotate']);
  assert.deepEqual([...visionPanelsFor('inference')], ['annotate', 'recognize']);
  assert.deepEqual([...visionPanelsFor('runtime')], ['recognize']);
  assert.deepEqual([...VISION_PANELS_BY_PROFILE.full], ['annotate', 'train', 'recognize']);
  assert.deepEqual([...VISION_PANELS_BY_PROFILE['train-rust']], [
    'annotate',
    'train',
    'recognize',
  ]);
  assert.deepEqual(inferenceBackendsForProfile('inference'), ['auto', 'onnx']);
  assert.deepEqual(inferenceBackendsForProfile('runtime'), ['auto', 'onnx']);
  assert.deepEqual(inferenceBackendsForProfile('train-rust'), ['auto', 'burn']);
  assert.deepEqual(inferenceBackendsForProfile('train-python'), ['auto', 'python']);
  assert.deepEqual(inferenceBackendsForProfile('full'), [
    'auto',
    'onnx',
    'python',
    'burn',
  ]);
});

test('legacy backend payloads normalize without losing old Python configuration', () => {
  const legacy = normalizeBackends(undefined, { pythonConfigured: true });
  assert.deepEqual(legacy, {
    python: true,
    onnx: false,
    ocr: false,
    burn: false,
    burnPretrained: false,
    profile: 'legacy',
  });
  assert.equal(jobBackend(makeJob({ backend: undefined })), 'python');
  assert.equal(normalizeInferBackend('bad'), 'auto');
  assert.equal(normalizeInferBackend('burn'), 'burn');
});

test('training backend choice prefers Burn only when Python is unavailable', () => {
  assert.equal(preferredTrainingBackend(configured, 'legacy'), 'python');
  const burnOnly = normalizeBackends({ burn: true, profile: 'legacy' });
  assert.equal(preferredTrainingBackend(burnOnly, 'legacy'), 'burn');
  assert.deepEqual(
    trainingBackendChoices(configured, 'train-rust').map((choice) => choice.value),
    ['burn'],
  );
  assert.deepEqual(
    trainingBackendChoices(configured, 'train-python').map((choice) => choice.value),
    ['python'],
  );
});

test('Burn training recommendations and validation enforce WGPU, pretrained and same-backend previous', () => {
  const burnOnly = normalizeBackends({ burn: true, burnPretrained: true });
  const recommended = recommendTrainingOptions(precheck, null, null, 'burn', burnOnly);
  assert.equal(recommended.backend, 'burn');
  assert.equal(recommended.device, 'auto');
  assert.equal(recommended.base, 'pretrained');

  const burnJob = makeJob({ id: 'burn-job', backend: 'burn', hasModel: true });
  const pythonJob = makeJob({ id: 'python-job', backend: 'python', hasModel: true });
  assert.equal(recommendTrainingOptions(precheck, null, burnJob, 'burn', burnOnly).base, 'previous');
  assert.equal(
    recommendTrainingOptions(precheck, null, pythonJob, 'burn', burnOnly).base,
    'pretrained',
  );

  const validBurn = {
    backend: 'burn',
    epochs: 20,
    imgsz: 640,
    batch: 4,
    device: 'auto',
    base: 'scratch',
  };
  assert.deepEqual(
    validateTrainingOptions(validBurn, precheck, null, null, burnOnly),
    [],
  );
  assert.ok(
    validateTrainingOptions(
      { ...validBurn, device: 'cpu' },
      precheck,
      null,
      null,
      burnOnly,
    ).some((message) => message.includes('auto')),
  );
  assert.ok(
    validateTrainingOptions(
      { ...validBurn, base: 'pretrained' },
      precheck,
      null,
      null,
      normalizeBackends({ burn: true, burnPretrained: false }),
    ).some((message) => message.includes('预训练')),
  );
  assert.ok(
    validateTrainingOptions(
      { ...validBurn, base: 'previous' },
      precheck,
      null,
      pythonJob,
      burnOnly,
    ).some((message) => message.includes('同后端')),
  );
  assert.deepEqual(
    validateTrainingOptions(
      { ...validBurn, base: 'previous' },
      precheck,
      null,
      latestNativeModelForBackend([burnJob], 'burn'),
      burnOnly,
    ),
    [],
  );
  assert.deepEqual(
    switchTrainingBackend(
      {
        ...validBurn,
        backend: 'python',
        device: '0',
        base: 'previous',
      },
      'burn',
      null,
      [pythonJob],
      burnOnly,
    ),
    { ...validBurn, device: 'auto', base: 'scratch' },
  );
});

test('ONNX-only jobs are usable and exportable but never eligible as previous training bases', () => {
  const pythonNative = makeJob({ id: 'py', backend: 'python', hasModel: true, hasOnnx: true });
  const onnxOnly = makeJob({
    id: 'onnx',
    createdAt: 200,
    backend: 'python',
    hasModel: false,
    hasOnnx: true,
  });
  const burnNative = makeJob({
    id: 'burn',
    createdAt: 50,
    backend: 'burn',
    hasModel: true,
    hasOnnx: false,
  });
  const failed = makeJob({ id: 'failed', status: 'failed', hasModel: false, hasOnnx: true });
  const jobs = [pythonNative, onnxOnly, burnNative, failed];

  assert.deepEqual(trainingModelJobs(jobs).map((job) => job.id), ['onnx', 'py', 'burn']);
  assert.equal(getLatestUsableModel(jobs).id, 'onnx');
  assert.equal(getLatestSuccessfulModel(jobs).id, 'py');
  assert.equal(latestNativeModelForBackend(jobs, 'python').id, 'py');
  assert.equal(latestNativeModelForBackend([onnxOnly], 'python'), null);
  assert.ok(
    validateTrainingOptions(
      {
        backend: 'python',
        epochs: 10,
        imgsz: 640,
        batch: 4,
        device: 'auto',
        base: 'previous',
      },
      precheck,
      null,
      null,
      configured,
    ).some((message) => message.includes('ONNX')),
  );

  assert.equal(jobSupportsRuntimeExport(pythonNative), true);
  assert.equal(jobSupportsRuntimeExport(onnxOnly), true);
  assert.equal(jobSupportsRuntimeExport(burnNative), true);
  assert.equal(
    jobSupportsRuntimeExport(makeJob({ backend: 'python', hasModel: true, hasOnnx: false })),
    false,
  );
  assert.equal(jobSupportsRuntimeExport(failed), false);
  assert.equal(modelDownloadFilename('abc', 'burn'), 'best-abc.bpk');
  assert.equal(modelDownloadFilename('abc', 'python', 'onnx'), 'best-abc.onnx');
});

test('inference backend validation supports Pyth-free ONNX/Burn while explicit requests never fall back', () => {
  const onnxOnly = makeJob({
    id: 'onnx-only',
    backend: 'python',
    hasModel: false,
    hasOnnx: true,
  });
  const burnNative = makeJob({ id: 'burn', backend: 'burn', hasModel: true, hasOnnx: false });
  const nativeNoOnnx = makeJob({
    id: 'native',
    backend: 'python',
    hasModel: true,
    hasOnnx: false,
  });
  const jobs = [onnxOnly, burnNative, nativeNoOnnx];
  const onnx = normalizeBackends({ onnx: true, ocr: true });
  const burnOcr = normalizeBackends({ burn: true, ocr: true });
  const burnNoOcr = normalizeBackends({ burn: true, ocr: false });
  const onnxOnlyNoOcr = normalizeBackends({ onnx: true, ocr: false });

  assert.deepEqual(
    validateInferenceBackends({ backend: 'auto', modelId: onnxOnly.id, ocr: false }, jobs, onnx),
    [],
  );
  assert.deepEqual(
    validateInferenceBackends({ backend: 'onnx', modelId: onnxOnly.id, ocr: false }, jobs, onnx),
    [],
  );
  assert.ok(
    validateInferenceBackends({ backend: 'python', modelId: onnxOnly.id, ocr: false }, jobs, {
      ...onnx,
      python: true,
    }).some((message) => message.includes('Python')),
  );
  assert.ok(
    validateInferenceBackends({ backend: 'burn', modelId: onnxOnly.id, ocr: false }, jobs, burnOcr)
      .length > 0,
  );
  assert.deepEqual(
    validateInferenceBackends({ backend: 'auto', modelId: burnNative.id, ocr: false }, jobs, burnNoOcr),
    [],
  );
  assert.ok(
    validateInferenceBackends({ backend: 'auto', modelId: burnNative.id, ocr: true }, jobs, burnNoOcr)
      .some((message) => message.includes('Rust OCR')),
  );
  assert.deepEqual(
    validateInferenceBackends({ backend: 'auto', modelId: burnNative.id, ocr: true }, jobs, burnOcr),
    [],
  );
  assert.ok(
    validateInferenceBackends({ backend: 'onnx', modelId: nativeNoOnnx.id, ocr: false }, jobs, onnx)
      .some((message) => message.includes('尚未导出 ONNX')),
  );
  assert.ok(
    validateInferenceBackends({ backend: 'burn', modelId: '', ocr: true }, jobs, burnOcr).some(
      (message) => message.includes('Burn'),
    ),
  );
  assert.ok(
    validateInferenceBackends({ backend: 'auto', modelId: '', ocr: true }, jobs, onnxOnlyNoOcr)
      .some((message) => message.includes('纯 OCR') || message.includes('Rust OCR')),
  );
  assert.deepEqual(
    validateInferenceBackends({ backend: 'auto', modelId: '', ocr: true }, jobs, onnx),
    [],
  );
  assert.ok(
    validateInferenceBackends({ backend: 'python', modelId: nativeNoOnnx.id, ocr: false }, jobs, {
      ...onnx,
      python: false,
    }).some((message) => message.includes('不会自动回退')),
  );
  assert.ok(
    validateInferenceBackends(
      { backend: 'python', modelId: nativeNoOnnx.id, ocr: false },
      jobs,
      { ...onnx, python: true },
      'train-rust',
    ).some((message) => message.includes('不支持')),
  );
});

test('infer payloads include an explicit backend while preserving legacy payload shape', () => {
  const withBackend = buildInferPayload(
    { backend: 'auto', modelId: 'job-1', ocr: false, confidence: 0.3 },
    { imageId: 'image-1' },
  );
  assert.equal(withBackend.payload.backend, 'auto');
  const legacy = buildInferPayload(
    { modelId: 'job-1', ocr: false, confidence: 0.3 },
    { imageId: 'image-1' },
  );
  assert.equal('backend' in legacy.payload, false);
  assert.ok(
    validateRecognitionSettings({
      backend: 'invalid',
      modelId: 'job-1',
      ocr: false,
      confidence: 0.3,
    }).some((message) => message.includes('识别后端')),
  );
});

test('warmup is limited to native models or Rust OCR and sends no image', () => {
  const burn = makeJob({ id: 'burn', backend: 'burn', hasModel: true });
  const args = {
    modelId: burn.id, ocr: false, modelJobs: [burn], backends: normalizeBackends({ burn: true }),
  };
  assert.deepEqual(planRecognitionWarmup(args).input, { modelId: burn.id, ocr: false });
  assert.equal(planRecognitionWarmup({ ...args, backend: 'python' }).eligible, false);
  assert.equal(planRecognitionWarmup({ ...args, backend: 'onnx' }).eligible, false);
  const exported = makeJob({ id: 'exported', hasOnnx: true, hasModel: true });
  const notExported = makeJob({ id: 'native', hasOnnx: false, hasModel: true });
  const onnx = normalizeBackends({ onnx: true, ocr: true });

  const modelPlan = planRecognitionWarmup({
    modelId: exported.id,
    ocr: true,
    modelJobs: [exported, notExported],
    backends: onnx,
  });
  assert.equal(modelPlan.eligible, true);
  assert.equal(modelPlan.mode, 'model');
  assert.deepEqual(modelPlan.input, { modelId: exported.id, ocr: true });
  assert.equal('imageId' in modelPlan.input, false);
  assert.equal('frame' in modelPlan.input, false);

  const noOcrModelPlan = planRecognitionWarmup({
    modelId: exported.id,
    ocr: true,
    modelJobs: [exported],
    backends: normalizeBackends({ onnx: true, ocr: false }),
  });
  assert.equal(noOcrModelPlan.eligible, false);
  assert.equal(noOcrModelPlan.input, null);

  const pureOcrPlan = planRecognitionWarmup({
    modelId: '',
    ocr: true,
    modelJobs: [exported],
    backends: onnx,
  });
  assert.equal(pureOcrPlan.eligible, true);
  assert.equal(pureOcrPlan.mode, 'ocr');
  assert.deepEqual(pureOcrPlan.input, { ocr: true });

  assert.equal(
    planRecognitionWarmup({
      modelId: notExported.id,
      ocr: false,
      modelJobs: [notExported],
      backends: onnx,
    }).eligible,
    false,
  );
  assert.equal(
    planRecognitionWarmup({
      modelId: exported.id,
      ocr: false,
      modelJobs: [exported],
      backends: normalizeBackends({ onnx: false }),
    }).eligible,
    false,
  );
  assert.equal(
    planRecognitionWarmup({
      modelId: '',
      ocr: true,
      modelJobs: [exported],
      backends: normalizeBackends({ onnx: true, ocr: false }),
    }).eligible,
    false,
  );
  assert.equal(
    planRecognitionWarmup({
      modelId: '',
      ocr: false,
      modelJobs: [exported],
      backends: onnx,
    }).eligible,
    false,
  );
});

test('capture canvas resizing is idempotent and frame scheduling is due-time based without busy queueing', () => {
  let width = 0;
  let height = 0;
  let widthWrites = 0;
  let heightWrites = 0;
  const canvas = {
    get width() {
      return width;
    },
    set width(value) {
      widthWrites += 1;
      width = value;
    },
    get height() {
      return height;
    },
    set height(value) {
      heightWrites += 1;
      height = value;
    },
  };
  resizeCaptureCanvas(canvas, 640, 360);
  assert.equal(widthWrites, 1);
  assert.equal(heightWrites, 1);
  resizeCaptureCanvas(canvas, 640, 360);
  assert.equal(widthWrites, 1);
  assert.equal(heightWrites, 1);
  resizeCaptureCanvas(canvas, 1280, 720);
  assert.equal(widthWrites, 2);
  assert.equal(heightWrites, 2);

  const gate = createFrameGate(2, 1000);
  assert.equal(nextFrameDelay(gate, 1250), 0);
  assert.equal(frameGateTick(gate, 1250), 'capture');
  assert.equal(nextFrameDelay(gate, 1300), null);
  finishFrameGate(gate);
  assert.equal(nextFrameDelay(gate, 1300), 450);
  finishFrameGate(gate);
  assert.equal(countBusySkips(gate, 1300), 0);
  assert.equal(countBusySkips(gate, 2300), 2);
  assert.equal(frameGateTick(gate, 1850), 'capture');
});

test('web sources retain backend, warmup, export and scheduler contracts', async () => {
  const entries = [
    ['api.ts', '../src/modules/vision/api.ts'],
    ['VisionPage.tsx', '../src/modules/vision/VisionPage.tsx'],
    ['vite.config.ts', '../vite.config.ts'],
    ['training/JobHistory.tsx', '../src/modules/vision/training/JobHistory.tsx'],
    ['training/TrainingControls.tsx', '../src/modules/vision/training/TrainingControls.tsx'],
    [
      'training/useTrainingRequests.ts',
      '../src/modules/vision/training/useTrainingRequests.ts',
    ],
    [
      'recognition/RecognitionConfigBar.tsx',
      '../src/modules/vision/recognition/RecognitionConfigBar.tsx',
    ],
    [
      'recognition/RecognitionResults.tsx',
      '../src/modules/vision/recognition/RecognitionResults.tsx',
    ],
    [
      'recognition/useRecognitionSession.ts',
      '../src/modules/vision/recognition/useRecognitionSession.ts',
    ],
    ['recognition/videoScheduler.ts', '../src/modules/vision/recognition/videoScheduler.ts'],
    [
      'recognition/useRecognitionWarmup.ts',
      '../src/modules/vision/recognition/useRecognitionWarmup.ts',
    ],
  ];
  const sources = Object.fromEntries(
    await Promise.all(
      entries.map(async ([name, path]) => [
        name,
        await readFile(new URL(path, import.meta.url), 'utf8'),
      ]),
    ),
  );

  assert.match(sources['api.ts'], /\/warmup/);
  assert.match(sources['api.ts'], /\?format=onnx/);
  assert.match(sources['api.ts'], /\?format=runtime/);
  assert.match(sources['api.ts'], /vision-deploy-/);
  assert.match(sources['training/JobHistory.tsx'], /导出部署包/);
  assert.match(sources['training/JobHistory.tsx'], /解压到独立视觉数据目录/);
  assert.match(sources['training/TrainingControls.tsx'], /训练后端/);
  assert.match(sources['training/TrainingControls.tsx'], /WGPU/);
  assert.match(sources['training/useTrainingRequests.ts'], /backend: 'auto'/);
  assert.match(sources['recognition/RecognitionConfigBar.tsx'], /预热 ONNX/);
  assert.match(sources['recognition/RecognitionConfigBar.tsx'], /取消预热/);
  assert.match(sources['recognition/RecognitionConfigBar.tsx'], /aria-label="识别后端"/);
  assert.match(sources['recognition/RecognitionResults.tsx'], /actual|实际后端/);
  assert.match(sources['recognition/RecognitionResults.tsx'], /fallbackReason/);
  assert.match(sources['recognition/RecognitionResults.tsx'], /visibleObservation = observation && !blocked/);
  assert.match(sources['recognition/useRecognitionWarmup.ts'], /WARMUP_RESULT_TTL_MS/);
  assert.match(sources['recognition/useRecognitionWarmup.ts'], /AbortController/);
  assert.match(sources['recognition/useRecognitionWarmup.ts'], /visibilitychange/);
  assert.doesNotMatch(sources['recognition/useRecognitionWarmup.ts'], /setInterval/);
  assert.match(sources['recognition/useRecognitionSession.ts'], /canvasRef\.current = document\.createElement\('canvas'\)/);
  assert.match(sources['recognition/useRecognitionSession.ts'], /createVideoScheduler\(/);
  assert.match(sources['recognition/videoScheduler.ts'], /nextFrameDelay\(/);
  assert.doesNotMatch(sources['recognition/videoScheduler.ts'], /setInterval/);
  assert.doesNotMatch(sources['recognition/useRecognitionSession.ts'], /let delay = 80/);
  assert.doesNotMatch(sources['recognition/useRecognitionSession.ts'], /setInterval/);
  assert.match(sources['VisionPage.tsx'], /__VISION_TRAIN__/);
  assert.match(sources['VisionPage.tsx'], /__VISION_RECOGNIZE__/);
  assert.match(sources['VisionPage.tsx'], /__VISION_ANNOTATE__/);
  assert.match(sources['VisionPage.tsx'], /__VISION_PROFILE__/);
  assert.match(sources['vite.config.ts'], /MERIDIAN_VISION_PROFILE/);
  assert.match(sources['vite.config.ts'], /__VISION_PROFILE__/);
  assert.match(sources['vite.config.ts'], /visionProfilePrunePlugin/);
});
