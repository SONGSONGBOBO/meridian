import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PSEUDO_LABEL_BATCH_LIMIT,
  buildDatasetPrecheck,
  classifyObservation,
  detectionsToPendingBoxes,
  deterministicValidationGroups,
  getActiveJob,
  getLatestSuccessfulModel,
  isStaleRevisionError,
  jobProgressPercent,
  metricText,
  observationToPendingBoxes,
  pseudoLabelCandidates,
  recommendTrainingOptions,
  runPseudoLabelBatch,
  sortJobs,
  validateTrainingOptions,
} from '../src/modules/vision/training/model.ts';

function makeSample(id, group, reviewed = true, boxes = []) {
  return {
    id,
    name: `${id}.jpg`,
    group,
    width: 1280,
    height: 720,
    reviewed,
    boxes,
  };
}

function makeProject(images, classes = ['player', 'enemy', 'verification_required']) {
  return {
    id: 'project-1',
    name: '测试项目',
    revision: 7,
    classes,
    images,
  };
}

const box = (classId = 0) => ({ classId, x: 0.5, y: 0.5, w: 0.2, h: 0.2 });

test('dataset precheck counts reviewed positives, empty negatives and excludes unreviewed samples', () => {
  const project = makeProject([
    makeSample('a1', 'a', true, [box()]),
    makeSample('a2', 'a', true, []),
    makeSample('b1', 'b', true, []),
    makeSample('pending', 'pending-group', false, [box()]),
    makeSample('pending-empty', 'pending-group-2', false, []),
  ]);
  const precheck = buildDatasetPrecheck(project);
  assert.equal(precheck.summary.reviewed, 3);
  assert.equal(precheck.summary.unreviewed, 2);
  assert.equal(precheck.summary.positives, 1);
  assert.equal(precheck.summary.negatives, 2);
  assert.equal(precheck.summary.groups, 2);
  assert.deepEqual(precheck.split.valGroups, ['b']);
  assert.deepEqual(precheck.split.trainGroups, ['a']);
  assert.equal(precheck.split.trainSamples, 2);
  assert.equal(precheck.split.trainTargets, 1);
  assert.equal(precheck.split.valSamples, 1);
  assert.equal(precheck.split.valTargets, 0);
  assert.equal(precheck.ok, true);
  assert.ok(precheck.warnings.some((item) => item.includes('未审')));
  assert.ok(precheck.warnings.some((item) => item.includes('验证集')));
});

test('deterministic group split uses the last ceil(n/5) reviewed groups and handles n < 2', () => {
  const groups = ['r-6', 'r-1', 'r-5', 'r-2', 'r-4', 'r-3'];
  const project = makeProject(
    groups.map((group, index) => makeSample(`s-${index}`, group, true, index ? [] : [box()])),
  );
  assert.deepEqual(deterministicValidationGroups(project), ['r-5', 'r-6']);

  const single = makeProject([makeSample('only', 'r-1', true, [box()])]);
  assert.deepEqual(deterministicValidationGroups(single), []);
  const singlePrecheck = buildDatasetPrecheck(single);
  assert.equal(singlePrecheck.ok, false);
  assert.ok(singlePrecheck.blocking.some((item) => item.includes('2 个不同分组')));
});

test('dataset precheck blocks when the deterministic training split has no target', () => {
  const project = makeProject([
    makeSample('a1', 'a', true, []),
    makeSample('b1', 'b', true, [box(1)]),
  ]);
  const precheck = buildDatasetPrecheck(project);
  assert.deepEqual(precheck.split.trainGroups, ['a']);
  assert.deepEqual(precheck.split.valGroups, ['b']);
  assert.equal(precheck.split.trainTargets, 0);
  assert.equal(precheck.split.valTargets, 1);
  assert.equal(precheck.ok, false);
  assert.ok(precheck.blocking.some((item) => item.includes('训练集至少需要 1 个')));
});

test('training recommendations and validation enforce API limits and dependency availability', () => {
  const precheck = buildDatasetPrecheck(
    makeProject([
      makeSample('a1', 'a', true, [box()]),
      makeSample('b1', 'b', true, [box(1)]),
    ]),
  );
  const cpuRuntime = {
    ready: true,
    python: '/python',
    ultralytics: '8',
    torch: '2',
    cuda: false,
    device: 'cpu',
    ocr: true,
    pretrained: false,
    message: 'ok',
  };
  const gpuRuntime = {
    ...cpuRuntime,
    cuda: true,
    device: 'cuda:0',
    pretrained: true,
  };
  const latestModel = {
    id: 'job-old',
    projectId: 'project-1',
    revision: 4,
    status: 'succeeded',
    epoch: 50,
    epochs: 50,
    trainCount: 10,
    valCount: 2,
    createdAt: 100,
    message: 'done',
    metrics: { map50: 0.62 },
    hasModel: true,
  };

  assert.deepEqual(recommendTrainingOptions(precheck, cpuRuntime, null), {
    backend: 'python',
    epochs: 100,
    imgsz: 640,
    batch: 4,
    device: 'cpu',
    base: 'scratch',
  });
  const recommendedGpu = recommendTrainingOptions(precheck, gpuRuntime, latestModel);
  assert.equal(recommendedGpu.device, '0');
  assert.equal(recommendedGpu.base, 'previous');
  assert.ok(recommendedGpu.batch > 4);

  const valid = {
    epochs: 100,
    imgsz: 640,
    batch: 8,
    device: 'cpu',
    base: 'scratch',
  };
  assert.deepEqual(validateTrainingOptions(valid, precheck, cpuRuntime, null), []);
  assert.ok(
    validateTrainingOptions({ ...valid, imgsz: 650 }, precheck, cpuRuntime, null).some((item) =>
      item.includes('按 32 递增'),
    ),
  );
  assert.ok(
    validateTrainingOptions({ ...valid, epochs: 0 }, precheck, cpuRuntime, null).some((item) =>
      item.includes('1–500'),
    ),
  );
  assert.ok(
    validateTrainingOptions({ ...valid, batch: 33 }, precheck, cpuRuntime, null).some((item) =>
      item.includes('1–32'),
    ),
  );
  assert.ok(
    validateTrainingOptions({ ...valid, device: '0' }, precheck, cpuRuntime, null).some((item) =>
      item.includes('CUDA'),
    ),
  );
  assert.ok(
    validateTrainingOptions({ ...valid, base: 'pretrained' }, precheck, cpuRuntime, null).some(
      (item) => item.includes('预训练权重'),
    ),
  );
  assert.ok(
    validateTrainingOptions({ ...valid, base: 'previous' }, precheck, cpuRuntime, null).some(
      (item) => item.includes('上一版'),
    ),
  );
  assert.deepEqual(
    validateTrainingOptions(
      { ...valid, device: '0', base: 'pretrained' },
      precheck,
      gpuRuntime,
      null,
    ),
    [],
  );
  assert.deepEqual(
    validateTrainingOptions(
      { ...valid, base: 'previous' },
      precheck,
      cpuRuntime,
      latestModel,
    ),
    [],
  );
});

test('job helpers order history, select active/latest success and format progress and metrics', () => {
  const jobs = [
    { id: 'mid', createdAt: 20, status: 'succeeded', hasModel: true, epoch: 10, epochs: 10, metrics: {} },
    { id: 'old', createdAt: 10, status: 'failed', hasModel: false, epoch: 3, epochs: 10, metrics: {} },
    { id: 'new', createdAt: 30, status: 'running', hasModel: false, epoch: 4, epochs: 10, metrics: {} },
    { id: 'newest-success', createdAt: 40, status: 'succeeded', hasModel: true, epoch: 10, epochs: 10, metrics: { map50: 0.7312 } },
  ];
  const sorted = sortJobs(jobs);
  assert.deepEqual(sorted.map((job) => job.id), ['newest-success', 'new', 'mid', 'old']);
  assert.equal(getActiveJob(jobs).id, 'new');
  assert.equal(getLatestSuccessfulModel(jobs).id, 'newest-success');
  assert.equal(jobProgressPercent(jobs[2]), 40);
  assert.equal(jobProgressPercent(jobs[3]), 100);
  assert.equal(metricText(jobs[3].metrics, 'map50'), '0.731');
  assert.equal(metricText(jobs[3].metrics, 'recall'), '—');
  assert.equal(isStaleRevisionError({ status: 409, message: 'revision conflict' }), true);
  assert.equal(isStaleRevisionError({ status: 409, code: 'duplicate_detected' }), false);
  assert.equal(isStaleRevisionError({ status: 500, message: 'boom' }), false);
});

test('pseudo-label candidates are only unreviewed empty samples and are bounded to 200', () => {
  const images = [];
  images.push(makeSample('reviewed-empty', 'g0', true, []));
  images.push(makeSample('reviewed-box', 'g0', true, [box()]));
  images.push(makeSample('pending-box', 'g0', false, [box()]));
  for (let index = 0; index < 205; index += 1) {
    images.push(makeSample(`pending-${index}`, `g${index % 9}`, false, []));
  }
  const project = makeProject(images);
  assert.deepEqual(
    pseudoLabelCandidates(project, 2).map((sample) => sample.id),
    ['pending-0', 'pending-1'],
  );
  const all = pseudoLabelCandidates(project);
  assert.equal(all.length, PSEUDO_LABEL_BATCH_LIMIT);
  assert.equal(all[0].id, 'pending-0');
  assert.equal(all.at(-1).id, 'pending-199');
  assert.equal(all.some((sample) => sample.reviewed || sample.boxes.length > 0), false);
});

test('detections become clamped pending boxes while filtering invalid and verification classes', () => {
  const classes = ['player', 'enemy', 'verification_required'];
  const boxes = detectionsToPendingBoxes(
    [
      { classId: 0, x: 0.01, y: 0.99, w: 0.4, h: 0.25, confidence: 0.8 },
      { classId: 2, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence: 0.99 },
      { classId: 9, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence: 0.9 },
      { classId: 1, x: 0.5, y: 0.5, w: 0, h: 0.2, confidence: 0.9 },
      { classId: 1, x: 0.8, y: 0.2, w: 1.6, h: 0.4, confidence: 0.7 },
    ],
    classes,
  );
  assert.deepEqual(boxes, [
    { classId: 0, x: 0.2, y: 0.875, w: 0.4, h: 0.25 },
    { classId: 1, x: 0.5, y: 0.2, w: 1, h: 0.4 },
  ]);
  for (const item of boxes) {
    assert.ok(item.x - item.w / 2 >= -1e-9 && item.x + item.w / 2 <= 1 + 1e-9);
    assert.ok(item.y - item.h / 2 >= -1e-9 && item.y + item.h / 2 <= 1 + 1e-9);
  }
  assert.deepEqual(
    observationToPendingBoxes(
      { detections: [{ classId: 0, ...box(), confidence: 0.9 }], texts: [], latencyMs: 1, blocked: true },
      classes,
    ),
    [],
  );
  assert.equal(
    classifyObservation({ detections: [], texts: [], latencyMs: 1, blocked: true }, 0.25),
    'blocked',
  );
  assert.equal(
    classifyObservation({ detections: [], texts: [], latencyMs: 1, blocked: false }, 0.25),
    'no-hit',
  );
  assert.equal(
    classifyObservation(
      { detections: [{ classId: 0, ...box(), confidence: 0.1 }], texts: [], latencyMs: 1, blocked: false },
      0.25,
    ),
    'low-confidence',
  );
  assert.equal(classifyObservation(null, 0.25, true), 'error');
});

test('pseudo-label batch is single-flight, skips manual edits and preserves low-confidence boxes as pending', async () => {
  let active = 0;
  let maxActive = 0;
  const inferred = [];
  const saved = [];
  const candidates = [
    makeSample('a', 'g1', false, []),
    makeSample('b', 'g1', false, []),
    makeSample('c', 'g2', false, []),
    makeSample('d', 'g2', false, []),
  ];
  const progressEvents = [];
  const controller = new AbortController();
  const result = await runPseudoLabelBatch({
    candidates,
    classes: ['player', 'enemy', 'verification_required'],
    signal: controller.signal,
    canWrite: (sample) => sample.id !== 'b',
    onProgress: (progress) => progressEvents.push(progress),
    infer: async (sample) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      inferred.push(sample.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (sample.id === 'd') {
        return { detections: [], texts: [], latencyMs: 4, blocked: false };
      }
      return {
        detections: [
          {
            classId: 0,
            x: 0.5,
            y: 0.5,
            w: 0.2,
            h: 0.2,
            confidence: sample.id === 'a' ? 0.05 : 0.8,
          },
        ],
        texts: [],
        latencyMs: 7,
        blocked: false,
      };
    },
    save: async (sample, boxes) => {
      assert.equal(sample.reviewed, false);
      saved.push({ id: sample.id, boxes, reviewed: false });
      return { ...sample, boxes, reviewed: false };
    },
  });

  assert.equal(maxActive, 1);
  assert.deepEqual(inferred, ['a', 'c', 'd']);
  assert.deepEqual(saved.map((item) => item.id), ['a', 'c']);
  assert.equal(saved.every((item) => item.reviewed === false), true);
  assert.equal(saved[0].boxes.length, 1);
  assert.equal(result.saved, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.noHit, 1);
  assert.equal(result.errors, 0);
  assert.deepEqual(result.savedIds, ['a', 'c']);
  assert.ok(progressEvents.length >= 2);
});

test('pseudo-label batch stops on manual takeover, cancellation and stale revisions', async () => {
  const blockedController = new AbortController();
  let blockedSaves = 0;
  const blocked = await runPseudoLabelBatch({
    candidates: [makeSample('a', 'g1', false, []), makeSample('b', 'g1', false, [])],
    classes: ['player', 'verification_required'],
    signal: blockedController.signal,
    canWrite: () => true,
    infer: async () => ({
      detections: [],
      texts: [],
      latencyMs: 3,
      blocked: true,
      reason: '检测到验证码',
    }),
    save: async () => {
      blockedSaves += 1;
      return null;
    },
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.stopped, true);
  assert.equal(blockedSaves, 0);
  assert.match(blocked.messages[0], /验证码/);

  const abortController = new AbortController();
  let abortInferences = 0;
  const cancelled = await runPseudoLabelBatch({
    candidates: [makeSample('a', 'g1', false, []), makeSample('b', 'g1', false, [])],
    classes: ['player'],
    signal: abortController.signal,
    canWrite: () => true,
    onProgress: (progress) => {
      if (progress.saved === 1) abortController.abort();
    },
    infer: async () => {
      abortInferences += 1;
      return {
        detections: [{ classId: 0, ...box(), confidence: 0.9 }],
        texts: [],
        latencyMs: 1,
        blocked: false,
      };
    },
    save: async (sample, boxes) => ({ ...sample, boxes }),
  });
  assert.equal(cancelled.saved, 1);
  assert.equal(cancelled.cancelled, true);
  assert.equal(abortInferences, 1);

  let staleInfer = 0;
  const stale = await runPseudoLabelBatch({
    candidates: [makeSample('a', 'g1', false, []), makeSample('b', 'g1', false, [])],
    classes: ['player'],
    signal: new AbortController().signal,
    canWrite: () => true,
    isFatalError: isStaleRevisionError,
    infer: async () => {
      staleInfer += 1;
      throw { status: 409, code: 'revision_conflict', message: '版本已过期' };
    },
    save: async () => null,
  });
  assert.equal(stale.stopped, true);
  assert.equal(stale.errors, 1);
  assert.equal(staleInfer, 1);
});
