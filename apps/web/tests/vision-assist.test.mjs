import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import {
  buildPendingBox,
  canonicalOffsetToTemplatePixels,
  createPatchGeometry,
  DEFAULT_MATCH_THRESHOLD,
  getMatchableSamples,
  isCompatibleGeometry,
  isImportableSample,
  isLowInformation,
  isSensitiveSample,
  isSensitiveText,
  labelFileKey,
  matchRgbTemplate,
  MAX_MATCH_BATCH,
  mergeSavedSample,
  parseYoloLabel,
  preflightYoloImports,
  textureStats,
  validateBoxes,
} from '../src/modules/vision/assist/assist-core.ts';
import { persistPendingSamples } from '../src/modules/vision/assist/assist-persist.ts';

const CLASSES = ['player', 'enemy', 'skill_ready', 'verification_required'];

function makeSample(overrides = {}) {
  return {
    id: 'sample',
    name: 'frame.jpg',
    group: 'group-a',
    width: 1920,
    height: 1080,
    reviewed: false,
    boxes: [],
    ...overrides,
  };
}

function makePatch(width, height, colorAt) {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = colorAt(x, y);
      const offset = (y * width + x) * 3;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
    }
  }
  return { width, height, data };
}

function texturedColor(x, y) {
  const hash = (x * 73 + y * 151 + x * y * 17 + (x % 3) * 31) % 239;
  return [
    30 + hash,
    50 + ((hash * 3) % 170),
    80 + ((hash * 5) % 160),
  ];
}

test('matching geometry accepts exact dimensions or exact aspect ratio only', () => {
  const full = { width: 1920, height: 1080 };
  assert.equal(isCompatibleGeometry(full, { width: 1920, height: 1080 }), true);
  assert.equal(isCompatibleGeometry(full, { width: 1280, height: 720 }), true);
  assert.equal(isCompatibleGeometry(full, { width: 1280, height: 800 }), false);
  assert.equal(isCompatibleGeometry({ width: 0, height: 0 }, { width: 0, height: 0 }), false);

  const geometry = createPatchGeometry(
    { classId: 2, x: 0.25, y: 0.25, w: 0.05, h: 0.08 },
    1920,
    1080,
    4,
  );
  assert.equal(geometry.templateWidth, 48);
  assert.equal(geometry.templateHeight, 43);
  assert.equal(geometry.padX, 2);
  assert.equal(geometry.searchWidth, 52);
  assert.equal(geometry.searchHeight, 47);
  assert.equal(canonicalOffsetToTemplatePixels(2, geometry, 4), 4);

  const pending = buildPendingBox(
    { classId: 2, x: 0.25, y: 0.25, w: 0.05, h: 0.08 },
    4,
    -2,
    1920,
    1080,
  );
  assert.equal(pending.classId, 2);
  assert.equal(pending.w, 0.05);
  assert.equal(pending.h, 0.08);
  assert.equal(pending.x, 0.25 + 4 / 1920);
  assert.equal(pending.y, 0.25 - 2 / 1080);
  assert.equal('reviewed' in pending, false);

  const clamped = buildPendingBox(
    { classId: 0, x: 0.01, y: 0.99, w: 0.04, h: 0.04 },
    -8,
    8,
    100,
    100,
  );
  assert.equal(clamped.x, 0.02);
  assert.equal(clamped.y, 0.98);
});

test('candidate filtering only returns user-selectable blank unreviewed compatible safe frames', () => {
  const source = makeSample({
    id: 'source',
    name: 'hud-source.png',
    reviewed: true,
    boxes: [{ classId: 2, x: 0.2, y: 0.3, w: 0.05, h: 0.05 }],
  });
  const sourceBox = source.boxes[0];
  const images = [
    source,
    makeSample({ id: 'same', name: 'same.png' }),
    makeSample({ id: 'scaled', name: 'scaled.png', width: 1280, height: 720 }),
    makeSample({ id: 'reviewed', name: 'reviewed.png', reviewed: true }),
    makeSample({
      id: 'labeled',
      name: 'labeled.png',
      boxes: [{ classId: 0, x: 0.5, y: 0.5, w: 0.1, h: 0.1 }],
    }),
    makeSample({ id: 'wide', name: 'wide.png', width: 1280, height: 800 }),
    makeSample({ id: 'captcha', name: 'captcha-01.png' }),
    makeSample({ id: 'login-group', name: 'frame-9.png', group: 'login-flow' }),
  ];
  const eligible = getMatchableSamples(images, CLASSES, source, sourceBox);
  assert.deepEqual(
    eligible.map((sample) => sample.id),
    ['same', 'scaled'],
  );

  const unsafeSource = makeSample({
    id: 'unsafe-source',
    reviewed: true,
    boxes: [{ classId: 3, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
  });
  assert.deepEqual(
    getMatchableSamples(images, CLASSES, unsafeSource, unsafeSource.boxes[0]),
    [],
  );
});

test('safety filters block verification, captcha, login and challenge samples', () => {
  for (const name of [
    'captcha_01.png',
    'login-screen.jpg',
    '安全挑战.png',
    '验证码.png',
    '用户登录.png',
    'verification_required.png',
  ]) {
    assert.equal(isSensitiveText(name), true, name);
  }
  assert.equal(isSensitiveText('hud_skill_ready.png'), false);
  assert.equal(
    isSensitiveSample(
      makeSample({ boxes: [{ classId: 3, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }] }),
      CLASSES,
    ),
    true,
  );
});

test('YOLO parser strictly validates class ids, coordinate ranges and whole-file errors', () => {
  const valid = parseYoloLabel(
    '\uFEFF\n0 0.5 0.5 0.25 0.25\n2\t0.1 0.2 0.2 0.4\n\n',
    CLASSES.length,
  );
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.classIds, [0, 2]);
  assert.deepEqual(valid.boxes, [
    { classId: 0, x: 0.5, y: 0.5, w: 0.25, h: 0.25 },
    { classId: 2, x: 0.1, y: 0.2, w: 0.2, h: 0.4 },
  ]);

  const invalidLines = [
    '4 0.5 0.5 0.2 0.2',
    '-1 0.5 0.5 0.2 0.2',
    '1.0 0.5 0.5 0.2 0.2',
    '0 0.5 0.5 0.2',
    '0 0.5 0.5 0.2 0.2 0.9',
    '0 -0.1 0.5 0.2 0.2',
    '0 0.5 0.5 0 0.2',
    '0 0.05 0.5 0.25 0.2',
    '0 0.5 0.5 0.2 1.2',
    '0 5e-1 0.5 0.2 0.2',
    '# comment',
  ];
  for (const line of invalidLines) {
    const parsed = parseYoloLabel(line, CLASSES.length);
    assert.equal(parsed.errors.length > 0, true, line);
    assert.deepEqual(parsed.boxes, [], line);
    assert.deepEqual(parsed.classIds, [], line);
  }
  assert.match(parseYoloLabel('', CLASSES.length).errors[0], /为空/);
  assert.match(
    parseYoloLabel('0 0.5 0.5 0.2 0.2\n0 0.5 0.5 0.2 0.2', CLASSES.length, 1).errors[0],
    /超过/,
  );
});

test('YOLO preflight maps same-named images and skips duplicates, errors, reviewed and annotated samples', () => {
  const images = [
    makeSample({ id: 'frame1', name: 'frame01.jpg' }),
    makeSample({ id: 'frame2', name: 'Frame02.PNG' }),
    makeSample({ id: 'reviewed', name: 'reviewed.png', reviewed: true }),
    makeSample({
      id: 'labeled',
      name: 'labeled.png',
      boxes: [{ classId: 0, x: 0.5, y: 0.5, w: 0.1, h: 0.1 }],
    }),
    makeSample({ id: 'dup-a', name: 'dup.jpg', group: 'a' }),
    makeSample({ id: 'dup-b', name: 'dup.jpg', group: 'b' }),
    makeSample({ id: 'repeat', name: 'repeat.jpg' }),
    makeSample({ id: 'login', name: 'login.png' }),
    makeSample({ id: 'verify-class', name: 'verify_class.png' }),
    makeSample({ id: 'bad', name: 'bad.jpg' }),
  ];
  const files = [
    { name: 'labels/frame01.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'FRAME02.TXT', text: '2 0.4 0.5 0.2 0.3' },
    { name: 'reviewed.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'labeled.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'dup.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'missing.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'repeat.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'sub/repeat.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'captcha.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'classes.txt', text: 'player\nenemy' },
    { name: 'verify_class.txt', text: '3 0.5 0.5 0.2 0.2' },
    { name: 'bad.txt', text: '0 0.5 0.5 0' },
    { name: 'login.txt', text: '0 0.5 0.5 0.2 0.2' },
    { name: 'frame01-extra.txt', text: '', readError: '读取失败：测试' },
  ];
  const before = structuredClone(images);
  const result = preflightYoloImports(files, images, CLASSES);
  assert.deepEqual(images, before, 'preflight must not mutate project samples');
  assert.equal(result.readySampleCount, 2);
  assert.equal(result.readyBoxCount, 2);
  assert.deepEqual(result.usedClassIds, [0, 2]);
  assert.deepEqual(
    result.readyItems.map((item) => [item.fileName, item.sampleId]),
    [
      ['frame01.txt', 'frame1'],
      ['FRAME02.TXT', 'frame2'],
    ],
  );

  const byName = new Map(result.items.map((item) => [item.fileName, item]));
  assert.equal(byName.get('reviewed.txt').status, 'skip');
  assert.match(byName.get('reviewed.txt').reasons.join(' '), /已审核/);
  assert.equal(byName.get('labeled.txt').status, 'skip');
  assert.match(byName.get('labeled.txt').reasons.join(' '), /不覆写/);
  assert.equal(byName.get('dup.txt').status, 'skip');
  assert.match(byName.get('dup.txt').reasons.join(' '), /同名图像/);
  assert.equal(byName.get('missing.txt').status, 'skip');
  assert.equal(byName.get('repeat.txt').status, 'skip');
  assert.match(byName.get('repeat.txt').reasons.join(' '), /重名文件/);
  assert.equal(byName.get('captcha.txt').status, 'skip');
  assert.equal(byName.get('classes.txt').status, 'skip');
  assert.match(byName.get('classes.txt').reasons.join(' '), /类别说明/);
  assert.equal(byName.get('verify_class.txt').status, 'skip');
  assert.match(byName.get('verify_class.txt').reasons.join(' '), /验证/);
  assert.equal(byName.get('bad.txt').status, 'error');
  assert.match(byName.get('bad.txt').reasons.join(' '), /5 列/);
  assert.equal(byName.get('login.txt').status, 'skip');
  assert.equal(byName.get('frame01-extra.txt').status, 'skip');
  assert.equal(result.skippedCount, 11);
  assert.equal(result.errorCount, 1);
  assert.equal(labelFileKey('labels/FRAME02.TXT'), 'frame02');
});

test('YOLO read errors are errors only for otherwise eligible targets', () => {
  const images = [makeSample({ id: 'a', name: 'a.jpg' })];
  const result = preflightYoloImports(
    [{ name: 'a.txt', text: '', readError: '文件超过限制' }],
    images,
    CLASSES,
  );
  assert.equal(result.items[0].status, 'error');
  assert.match(result.items[0].reasons[0], /超过限制/);
});

test('box validator keeps strict normalized center geometry and import eligibility conservative', () => {
  assert.deepEqual(validateBoxes([{ classId: 2, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }], 3), []);
  assert.equal(
    validateBoxes([{ classId: 3, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }], 3).length > 0,
    true,
  );
  assert.equal(
    validateBoxes([{ classId: 0, x: 0.05, y: 0.5, w: 0.2, h: 0.2 }], 3).length > 0,
    true,
  );
  assert.equal(isImportableSample(makeSample()), true);
  assert.equal(isImportableSample(makeSample({ reviewed: true })), false);
  assert.equal(
    isImportableSample(
      makeSample({ boxes: [{ classId: 0, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }] }),
    ),
    false,
  );
});

test('saved responses advance project revision in order without rewriting other samples', () => {
  const first = makeSample({ id: 'a', name: 'a.jpg' });
  const second = makeSample({ id: 'b', name: 'b.jpg' });
  const project = {
    id: 'p1',
    name: 'project',
    revision: 7,
    classes: CLASSES,
    images: [first, second],
  };
  const savedFirst = {
    ...first,
    boxes: [{ classId: 2, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
    reviewed: false,
  };
  const afterFirst = mergeSavedSample(project, savedFirst, 8);
  assert.equal(afterFirst.revision, 8);
  assert.equal(afterFirst.images[0], savedFirst);
  assert.equal(afterFirst.images[1], second);
  assert.equal(project.revision, 7);
  assert.equal(project.images[0], first);

  const savedSecond = {
    ...second,
    boxes: [{ classId: 0, x: 0.4, y: 0.4, w: 0.1, h: 0.1 }],
    reviewed: false,
  };
  const afterSecond = mergeSavedSample(afterFirst, savedSecond, 9);
  assert.equal(afterSecond.revision, 9);
  assert.equal(afterSecond.images[0], savedFirst);
  assert.equal(afterSecond.images[1], savedSecond);
  assert.deepEqual(afterSecond.images.map((image) => image.reviewed), [false, false]);
});

test('persistence writes only blank unreviewed samples as pending with sequential revisions', async () => {
  const blankA = makeSample({ id: 'a', name: 'a.jpg' });
  const reviewed = makeSample({ id: 'reviewed', name: 'reviewed.jpg', reviewed: true });
  const boxed = makeSample({
    id: 'boxed',
    name: 'boxed.jpg',
    boxes: [{ classId: 0, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
  });
  const blankB = makeSample({ id: 'b', name: 'b.jpg' });
  const project = {
    id: 'project-1',
    name: 'project',
    revision: 7,
    classes: CLASSES,
    images: [blankA, reviewed, boxed, blankB],
  };
  const latestProjectRef = { current: project };
  const calls = [];
  const emitted = [];
  const runtime = {
    latestProjectRef,
    saveCancelRef: { current: false },
    mutationBusyRef: { current: false },
    closeAfterMutationRef: { current: false },
    isMounted: () => true,
    onProject: (next) => emitted.push(next),
    saveImage: async (projectId, sampleId, revision, boxes, reviewedFlag) => {
      const sample = latestProjectRef.current.images.find((image) => image.id === sampleId);
      calls.push({
        projectId,
        sampleId,
        revision,
        boxes: boxes.map((box) => ({ ...box })),
        reviewed: reviewedFlag,
      });
      return {
        revision: revision + 1,
        image: { ...sample, boxes: boxes.map((box) => ({ ...box })), reviewed: reviewedFlag },
      };
    },
    isStale: () => false,
    errorText: (error) => (error instanceof Error ? error.message : String(error)),
    pause: async () => undefined,
    setClosePending: () => undefined,
  };
  const prediction = {
    classId: 2,
    x: 0.25,
    y: 0.75,
    w: 0.1,
    h: 0.12,
  };
  const summary = await persistPendingSamples(
    runtime,
    project.id,
    [
      { key: 'a', sampleId: 'a', boxes: [prediction] },
      { key: 'reviewed', sampleId: 'reviewed', boxes: [prediction] },
      { key: 'boxed', sampleId: 'boxed', boxes: [prediction] },
      { key: 'b', sampleId: 'b', boxes: [{ ...prediction, x: 0.3 }] },
    ],
    1,
    { current: 1 },
    () => undefined,
  );

  assert.deepEqual(
    calls.map((call) => [call.sampleId, call.revision, call.reviewed]),
    [
      ['a', 7, false],
      ['b', 8, false],
    ],
  );
  assert.equal(summary.saved, 2);
  assert.equal(summary.skipped, 2);
  assert.deepEqual(summary.savedKeys, ['a', 'b']);
  assert.equal(latestProjectRef.current.revision, 9);
  assert.deepEqual(
    emitted.map((item) => item.revision),
    [8, 9],
  );
  assert.deepEqual(
    latestProjectRef.current.images.map((image) => [image.id, image.boxes.length, image.reviewed]),
    [
      ['a', 1, false],
      ['reviewed', 0, true],
      ['boxed', 1, false],
      ['b', 1, false],
    ],
  );
  assert.equal(latestProjectRef.current.images[1], reviewed);
  assert.equal(latestProjectRef.current.images[2], boxed);
});

test('pixel matcher finds the exact small offset and rejects low-information patches', () => {
  const pad = 3;
  const template = makePatch(8, 8, (x, y) => texturedColor(x + 6, y + 6));
  const shiftedSearch = makePatch(14, 14, (x, y) => texturedColor(x + 1, y + 4));
  const exact = matchRgbTemplate(template, shiftedSearch, pad, pad, DEFAULT_MATCH_THRESHOLD);
  assert.equal(exact.lowInfo, false);
  assert.equal(exact.matched, true);
  assert.equal(exact.offsetX, 2);
  assert.equal(exact.offsetY, -1);
  assert.ok(exact.score > 0.9999, `score=${exact.score}`);
  assert.ok(exact.pixelScore > 0.9999);

  const wrong = makePatch(8, 8, (x, y) => {
    const [r, g, b] = texturedColor(x + 6, y + 6);
    return [Math.min(255, r + 55), Math.min(255, g + 55), Math.min(255, b + 55)];
  });
  const mismatch = matchRgbTemplate(template, wrong, 0, 0, DEFAULT_MATCH_THRESHOLD);
  assert.equal(mismatch.matched, false);
  assert.ok(mismatch.score < DEFAULT_MATCH_THRESHOLD);

  const flat = makePatch(8, 8, () => [128, 128, 128]);
  const flatStats = textureStats(flat);
  assert.equal(isLowInformation(flatStats), true);
  const flatMatch = matchRgbTemplate(flat, makePatch(12, 12, () => [128, 128, 128]), 2, 2);
  assert.equal(flatMatch.lowInfo, true);
  assert.equal(flatMatch.matched, false);

  const lowCandidate = matchRgbTemplate(
    template,
    makePatch(14, 14, () => [128, 128, 128]),
    pad,
    pad,
  );
  assert.equal(lowCandidate.lowInfo, true);
  assert.equal(lowCandidate.matched, false);

  assert.throws(
    () => matchRgbTemplate(template, shiftedSearch, 2, 2),
    /搜索区域尺寸/,
  );
});

test('AssistTools keeps the single mount contract and local, rev-safe cleanup paths', async () => {
  const sourceNames = [
    'AssistTools.tsx',
    'useHudMatch.ts',
    'hud-scan.ts',
    'useYoloImport.ts',
    'useAssistPersistence.ts',
    'assist-image.ts',
    'assist-worker-client.ts',
    'assist-worker.ts',
    'HudTemplateSection.tsx',
    'AssistTools.css',
    'HudMatchPanel.css',
    'YoloImportPanel.css',
  ];
  const sources = await Promise.all(
    sourceNames.map((name) =>
      readFile(new URL(`../src/modules/vision/assist/${name}`, import.meta.url), 'utf8'),
    ),
  );
  const [component, css] = [sources[0], sources.join('\n')];
  assert.equal((component.match(/^export /gm) ?? []).length, 1);
  assert.match(component, /export function AssistTools\(/);
  assert.doesNotMatch(component, /export default/);
  assert.match(component, /辅助标注/);
  assert.match(css, /固定 HUD/);
  assert.match(css, /visionApi\.image\(/);
  assert.match(css, /visionApi\.saveImage\(/);
  assert.match(css, /URL\.revokeObjectURL\(/);
  assert.match(css, /new AbortController\(/);
  assert.match(css, /MAX_MATCH_BATCH/);
  assert.doesNotMatch(css, /fetch\(/);
  assert.doesNotMatch(css, /https?:\/\//);
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /@media \(max-width: 560px\)/);
  assert.match(css, /var\(--foreground\)/);
  assert.match(css, /var\(--border\)/);
  const baseCss = sources[sourceNames.indexOf('AssistTools.css')];
  assert.match(baseCss, /\.va-body > \* \{[\s\S]*?flex: 0 0 auto;/);
  assert.match(baseCss, /\.va-tabs \{[\s\S]*?flex: 0 0 auto;[\s\S]*?min-height: 38px;/);
  assert.ok(MAX_MATCH_BATCH <= 24);
});

test('pixel matching and YOLO parsing run through a worker with bounded module sizes', async () => {
  const directory = new URL('../src/modules/vision/assist/', import.meta.url);
  const fileNames = (await readdir(directory)).filter((name) => /\.(?:ts|tsx|css)$/.test(name));
  const files = await Promise.all(
    fileNames.map(async (name) => ({
      name,
      text: await readFile(new URL(name, directory), 'utf8'),
    })),
  );
  for (const file of files) {
    assert.ok(
      file.text.split(/\r?\n/).length <= 500,
      `${file.name} 超过 500 行`,
    );
  }
  const byName = new Map(files.map((file) => [file.name, file.text]));
  assert.match(
    byName.get('assist-worker-client.ts'),
    /new Worker\(new URL\('\.\/assist-worker\.ts', import\.meta\.url\)/,
  );
  assert.match(byName.get('assist-worker.ts'), /kind === 'match'/);
  assert.match(byName.get('assist-worker.ts'), /parseYoloLabel\(/);
  assert.match(byName.get('hud-scan.ts'), /await worker\.match\(/);
  assert.match(byName.get('hud-scan.ts'), /waitForBrowserTurn\(/);
  assert.match(byName.get('useYoloImport.ts'), /await worker\.parseYolo\(/);
  assert.match(byName.get('useYoloImport.ts'), /waitForBrowserTurn\(/);
});
