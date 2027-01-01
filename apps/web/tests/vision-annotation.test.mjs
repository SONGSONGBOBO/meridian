import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adjacentSample,
  boxFromDrag,
  boxesEqual,
  boxRect,
  clampBox,
  clampPan,
  classColor,
  classCounts,
  filterSamples,
  fitSize,
  moveBox,
  previousInGroup,
  recordHistory,
  redoHistory,
  resizeBox,
  undoHistory,
} from '../src/modules/vision/annotation/model.ts';
import {
  downscaleSize,
  frameDifference,
  isNearDuplicate,
  replaceExtension,
  sampleTimes,
  signatureFromRgba,
  videoBaseName,
} from '../src/modules/vision/annotation/sampling.ts';
import {
  isImageFile,
  isVideoFile,
} from '../src/modules/vision/annotation/import-types.ts';

const box = (classId, x, y, w, h) => ({ classId, x, y, w, h });

test('box geometry uses normalized YOLO center coordinates and clamps interactions', () => {
  assert.deepEqual(boxFromDrag({ x: 0.8, y: 0.7 }, { x: 0.2, y: 0.1 }, 2), {
    classId: 2,
    x: 0.5,
    y: 0.4,
    w: 0.6,
    h: 0.6,
  });
  assert.equal(boxFromDrag({ x: 0.1, y: 0.1 }, { x: 0.101, y: 0.2 }, 0), null);

  assert.deepEqual(clampBox(box(1, 0.98, 0.99, 0.4, 0.2)), {
    classId: 1,
    x: 0.8,
    y: 0.9,
    w: 0.4,
    h: 0.2,
  });

  const original = box(0, 0.5, 0.5, 0.4, 0.4);
  assert.equal(moveBox(original, 1, 0).x, 0.8);
  assert.equal(moveBox(original, -2, 0).x, 0.2);

  assert.deepEqual(resizeBox(original, 'se', 0.5, 0.5), {
    classId: 0,
    x: 0.65,
    y: 0.65,
    w: 0.7,
    h: 0.7,
  });
  const collapsed = resizeBox(original, 'nw', 0.5, 0.5);
  assert.equal(collapsed.w, 0.004);
  assert.equal(collapsed.h, 0.004);
  assert.deepEqual(boxRect(original), {
    left: 0.3,
    top: 0.3,
    width: 0.4,
    height: 0.4,
  });
});

test('box comparison is tolerance based and class counts stay aligned to class ids', () => {
  const a = [box(0, 0.5, 0.5, 0.25, 0.25)];
  const b = [box(0, 0.50000001, 0.5, 0.25, 0.25)];
  assert.equal(boxesEqual(a, b), true);
  assert.equal(boxesEqual(a, [box(1, 0.5, 0.5, 0.25, 0.25)]), false);
  assert.deepEqual(classCounts([box(0, 0.5, 0.5, 0.2, 0.2), box(2, 0.5, 0.5, 0.2, 0.2), box(2, 0.4, 0.4, 0.2, 0.2)], 3), [1, 0, 2]);
  assert.match(classColor(0), /^#[0-9a-f]{6}$/i);
  assert.equal(classColor(0), classColor(12));
});

test('history supports bounded undo and redo snapshots', () => {
  const a = [box(0, 0.2, 0.2, 0.1, 0.1)];
  const b = [box(0, 0.4, 0.4, 0.2, 0.2)];
  const c = [box(0, 0.6, 0.6, 0.3, 0.3)];
  let history = recordHistory({ past: [], future: [] }, a);
  history = recordHistory(history, b);
  assert.equal(history.past.length, 2);
  assert.deepEqual(history.past[0], a);
  assert.deepEqual(history.past[1], b);

  const undone = undoHistory(history, c);
  assert.deepEqual(undone.boxes, b);
  assert.deepEqual(undone.history.future[0], c);
  const redone = redoHistory(undone.history, undone.boxes);
  assert.deepEqual(redone.boxes, c);
  assert.deepEqual(redone.history.future, []);
  assert.equal(undoHistory({ past: [], future: [] }, c), null);
  assert.equal(redoHistory({ past: [], future: [] }, c), null);

  const capped = recordHistory(
    recordHistory(recordHistory({ past: [], future: [] }, a), b),
    c,
    2,
  );
  assert.equal(capped.past.length, 2);
  assert.deepEqual(capped.past[0], b);
  assert.deepEqual(capped.past[1], c);
});

test('sample filters, same-group previous frame and adjacent navigation are deterministic', () => {
  const samples = [
    {
      id: 'a',
      name: 'frame-a.png',
      group: 'video-1',
      width: 100,
      height: 100,
      reviewed: false,
      boxes: [],
    },
    {
      id: 'b',
      name: 'frame-b.png',
      group: 'video-1',
      width: 100,
      height: 100,
      reviewed: true,
      boxes: [box(0, 0.5, 0.5, 0.2, 0.2)],
    },
    {
      id: 'c',
      name: 'negative.png',
      group: 'single-2',
      width: 100,
      height: 100,
      reviewed: true,
      boxes: [],
    },
  ];

  assert.deepEqual(filterSamples(samples, 'pending').map((item) => item.id), ['a']);
  assert.deepEqual(filterSamples(samples, 'reviewed').map((item) => item.id), ['b', 'c']);
  assert.deepEqual(filterSamples(samples, 'negative').map((item) => item.id), ['c']);
  assert.deepEqual(filterSamples(samples, 'all', 'single-2').map((item) => item.id), ['c']);
  assert.deepEqual(filterSamples(samples, 'all', 'FRAME-B').map((item) => item.id), ['b']);

  assert.equal(previousInGroup(samples, 'b')?.id, 'a');
  assert.equal(previousInGroup(samples, 'c'), null);
  assert.equal(previousInGroup(samples, 'a'), null);
  assert.equal(adjacentSample(samples, 'a', 1)?.id, 'b');
  assert.equal(adjacentSample(samples, 'c', 1), null);
  assert.equal(adjacentSample(samples, 'c', -1)?.id, 'b');
  assert.equal(adjacentSample(samples, 'missing', 1)?.id, 'a');
});

test('canvas fit preserves aspect ratio and pan keeps part of the image reachable', () => {
  assert.deepEqual(fitSize(1000, 600, 2000, 1000, 20), {
    width: 960,
    height: 480,
    scale: 0.48,
  });
  assert.deepEqual(fitSize(1000, 600, 100, 100, 20), {
    width: 200,
    height: 200,
    scale: 2,
  });
  assert.deepEqual(fitSize(0, 600, 100, 100), { width: 0, height: 0, scale: 0 });

  assert.deepEqual(
    clampPan(1000, -1000, 1, 400, 300, 800, 600),
    { x: 552, y: -402 },
  );
  assert.deepEqual(clampPan(0, 0, 1, 400, 300, 800, 600), { x: 0, y: 0 });
});

test('video sampling times respect interval, duration and attempt caps', () => {
  assert.deepEqual(sampleTimes(5, 1, 10), [0, 1, 2, 3, 4]);
  assert.deepEqual(sampleTimes(5, 1, 3), [0, 1, 2]);
  assert.deepEqual(sampleTimes(1, 0.25, 10), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(sampleTimes(0.5, 1, 10), [0]);
  assert.deepEqual(sampleTimes(0, 1, 10), []);
  assert.deepEqual(sampleTimes(5, 0, 10), []);
});

test('near duplicate detection uses grayscale mean absolute difference', () => {
  assert.equal(frameDifference([0, 255], [255, 0]), 1);
  assert.equal(frameDifference([10, 20], [20, 40]), 30 / 510);
  assert.equal(frameDifference([1, 2], [1]), 1);
  assert.equal(frameDifference([], []), 0);
  assert.equal(isNearDuplicate([10, 20], [10, 20], 0), true);
  assert.equal(isNearDuplicate([10, 20], [20, 40], 0.05), false);
  assert.equal(isNearDuplicate([10, 20], [20, 40], 0.06), true);
  assert.equal(isNearDuplicate([10, 20], null, 1), false);
  assert.equal(isNearDuplicate([10], [10, 11], 1), false);
});

test('frame signatures, downscale sizes and normalized filenames are stable', () => {
  assert.deepEqual(Array.from(signatureFromRgba([255, 0, 0, 255, 0, 255, 0, 255], 2, 1)), [76, 150]);
  assert.deepEqual(downscaleSize(1920, 1080, 1280), { width: 1280, height: 720 });
  assert.deepEqual(downscaleSize(640, 480, 1280), { width: 640, height: 480 });
  assert.deepEqual(downscaleSize(0, 100, 100), { width: 1, height: 1 });
  assert.equal(replaceExtension('capture.PNG', 'jpg'), 'capture.jpg');
  assert.equal(replaceExtension('no-extension', 'png'), 'no-extension.png');
  assert.equal(videoBaseName('fight.round.mkv'), 'fight.round');
  assert.equal(videoBaseName('plain'), 'plain');
});

test('local import classification accepts known image and video formats', () => {
  assert.equal(isImageFile({ name: 'shot.PNG', type: '' }), true);
  assert.equal(isImageFile({ name: 'frame.webp', type: 'image/webp' }), true);
  assert.equal(isImageFile({ name: 'clip.mp4', type: 'video/mp4' }), false);
  assert.equal(isVideoFile({ name: 'clip.mov', type: '' }), true);
  assert.equal(isVideoFile({ name: 'notes.txt', type: 'text/plain' }), false);
});
