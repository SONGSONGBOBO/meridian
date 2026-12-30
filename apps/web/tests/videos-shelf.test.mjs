import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  advanceServerPage,
  displayVideoTitle,
  favoriteRecords,
  filterWatchRecords,
  folderLabel,
  historyRecords,
  isHistoryRecord,
  isUnfinishedRecord,
  localPage,
  mediaTime,
  mediaVersion,
  scanPercent,
  shouldLoadHeroInfo,
  validDuration,
  watchProgressRatio,
} from '../src/modules/videos/VideoShelfUtils.ts';
import {
  RESUME_COMPLETE_RATIO,
  RESUME_MIN_SECONDS,
  resumeAt,
  savedPosition,
} from '../src/modules/videos/model.ts';

function record(overrides = {}) {
  return {
    path: 'Movies/晨雾中的森林公路.mp4',
    title: '晨雾中的森林公路.mp4',
    size: 4096,
    modifiedAt: 1_700_000_000_000,
    duration: 100,
    position: 20,
    updatedAt: 1_700_000_001_000,
    favorite: false,
    ...overrides,
  };
}

test('media time never invents invalid values and formats hours cleanly', () => {
  assert.equal(mediaTime(0), '0:00');
  assert.equal(mediaTime(59.9), '0:59');
  assert.equal(mediaTime(65), '1:05');
  assert.equal(mediaTime(3661), '1:01:01');
  assert.equal(mediaTime(undefined), '');
  assert.equal(mediaTime(null), '');
  assert.equal(mediaTime(-1), '');
  assert.equal(mediaTime(Number.NaN), '');
  assert.equal(validDuration(0, -3, undefined, 120.5), 120.5);
  assert.equal(validDuration(0, Number.NaN, null), null);
  assert.equal(watchProgressRatio(50, 100), 0.5);
  assert.equal(watchProgressRatio(120, 100), 1);
  assert.equal(watchProgressRatio(10, 0), null);
});

test('display titles strip video extensions while tooltips retain the logical path', () => {
  assert.equal(
    displayVideoTitle('晨雾中的森林公路.mp4', 'Movies/晨雾中的森林公路.mp4'),
    '晨雾中的森林公路',
  );
  assert.equal(displayVideoTitle('片段.MKV', 'Movies/片段.MKV'), '片段');
  assert.equal(displayVideoTitle('一段没有扩展名的标题', 'Movies/a.mp4'), '一段没有扩展名的标题');
  assert.equal(displayVideoTitle('', 'Shows/Episode 01.webm'), 'Episode 01');
  assert.equal(
    displayVideoTitle('Movies/路径标题.mp4', 'Movies/路径标题.mp4'),
    '路径标题',
  );
});

test('unfinished threshold matches model savedPosition at 5 seconds and 97 percent', () => {
  assert.equal(RESUME_MIN_SECONDS, 5);
  assert.equal(RESUME_COMPLETE_RATIO, 0.97);
  assert.equal(savedPosition(4.9, 100), 0);
  assert.equal(savedPosition(5, 100), 5);
  assert.equal(savedPosition(97, 100), 0);
  assert.equal(isUnfinishedRecord(record({ position: 4.9 })), false);
  assert.equal(isUnfinishedRecord(record({ position: 5 })), true);
  assert.equal(isUnfinishedRecord(record({ position: 96.99 })), true);
  assert.equal(isUnfinishedRecord(record({ position: 97 })), false);
  assert.equal(isUnfinishedRecord(record({ position: 8, duration: 0 })), true);
  assert.equal(isUnfinishedRecord(record({ position: 0, favorite: true })), false);
});

test('favorite-only records stay out of history and are sorted through stored records', () => {
  const favoriteOnly = record({ position: 0, updatedAt: 0, favorite: true });
  const watchedFavorite = record({
    path: 'Movies/watched.mp4',
    title: 'watched.mp4',
    favorite: true,
  });
  const historyOnly = record({
    path: 'Movies/history.mp4',
    title: 'history.mp4',
    favorite: false,
  });
  const records = [favoriteOnly, watchedFavorite, historyOnly];
  assert.equal(isHistoryRecord(favoriteOnly), false);
  assert.equal(isHistoryRecord(watchedFavorite), true);
  assert.equal(isHistoryRecord(historyOnly), true);
  assert.deepEqual(favoriteRecords(records), [favoriteOnly, watchedFavorite]);
  assert.deepEqual(historyRecords(records), [watchedFavorite, historyOnly]);
});

test('watch search matches title and path tokens locally', () => {
  const records = [
    record({ title: '晨雾中的森林公路.mp4', path: 'Movies/晨雾中的森林公路.mp4' }),
    record({ title: 'Mist Road', path: 'Clips/2026/mist-road.mp4' }),
    record({ title: '城市夜景', path: 'Night/city.mp4' }),
  ];
  assert.deepEqual(
    filterWatchRecords(records, '晨雾 公路').map((item) => item.title),
    ['晨雾中的森林公路.mp4'],
  );
  assert.deepEqual(
    filterWatchRecords(records, 'MIST clips').map((item) => item.title),
    ['Mist Road'],
  );
  assert.deepEqual(
    filterWatchRecords(records, '不存在的关键词'),
    [],
  );
  const copy = filterWatchRecords(records, ' ');
  assert.deepEqual(copy, records);
  assert.notEqual(copy, records);
});

test('local pagination clamps page boundaries and keeps page size bounded', () => {
  const items = Array.from({ length: 25 }, (_, index) => index);
  assert.deepEqual(localPage(items, 0, 24), {
    items: items.slice(0, 24),
    page: 0,
    pages: 2,
    offset: 0,
    total: 25,
  });
  assert.deepEqual(localPage(items, 99, 24), {
    items: [24],
    page: 1,
    pages: 2,
    offset: 24,
    total: 25,
  });
  assert.deepEqual(localPage(items, -5, 24).page, 0);
  assert.deepEqual(localPage([], 4, 24), {
    items: [],
    page: 0,
    pages: 1,
    offset: 0,
    total: 0,
  });
});

test('server page history follows nextOffset without assuming expanded item counts', () => {
  assert.deepEqual(advanceServerPage([0], 1, 12), [0, 12]);
  assert.deepEqual(advanceServerPage([0, 12], 2, 24), [0, 12, 24]);
  assert.equal(advanceServerPage([0], 1, null), null);
  assert.equal(advanceServerPage([0], 1, -1), null);
  assert.equal(advanceServerPage([0], 0, 12), null);
});

test('resumeAt rejects same-path replacements and completed records', () => {
  const saved = record();
  assert.equal(resumeAt(saved, saved), 20);
  assert.equal(resumeAt(saved, { ...saved, size: 8192 }), 0);
  assert.equal(resumeAt(saved, { ...saved, modifiedAt: saved.modifiedAt + 1 }), 0);
  assert.equal(resumeAt(saved, { ...saved, path: 'Movies/other.mp4' }), 0);
  assert.equal(resumeAt(record({ position: 4 }), record({ position: 4 })), 0);
  assert.equal(resumeAt(record({ position: 98 }), record({ position: 98 })), 0);
  const before = mediaVersion(saved);
  const after = mediaVersion({ ...saved, size: 8192 });
  assert.notEqual(before, after);
});

test('folder labels and scan progress stay readable and bounded', () => {
  assert.equal(folderLabel('Movies/2026/clip.mp4'), 'Movies/2026');
  assert.equal(folderLabel('Movies\\2026\\clip.mp4'), 'Movies/2026');
  assert.equal(folderLabel('clip.mp4'), '共享根目录');
  assert.equal(folderLabel('/clip.mp4'), '/');
  assert.equal(
    scanPercent({
      running: true,
      indexed: 250,
      totalFiles: 100,
      error: null,
      lastResult: null,
    }),
    99,
  );
  assert.equal(
    scanPercent({
      running: true,
      indexed: 10,
      totalFiles: null,
      error: null,
      lastResult: null,
    }),
    null,
  );
  assert.equal(
    scanPercent({
      running: false,
      indexed: 10,
      totalFiles: null,
      error: 'failed',
      lastResult: null,
    }),
    null,
  );
  assert.equal(
    scanPercent({
      running: false,
      indexed: 10,
      totalFiles: 10,
      error: null,
      lastResult: { truncated: false },
    }),
    100,
  );
});

test('hero media info loads only on a foreground home view without search', () => {
  const base = {
    tab: 'home',
    searchActive: false,
    query: '',
    backgroundActive: true,
    documentVisible: true,
    hasCandidate: true,
  };
  assert.equal(shouldLoadHeroInfo(base), true);
  assert.equal(shouldLoadHeroInfo({ ...base, tab: 'all' }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, tab: 'favorites' }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, tab: 'history' }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, searchActive: true }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, query: 'road' }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, backgroundActive: false }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, documentVisible: false }), false);
  assert.equal(shouldLoadHeroInfo({ ...base, hasCandidate: false }), false);
});

test('local playback remains independent of upload or write permissions', async () => {
  const page = await readFile(
    new URL('../src/modules/videos/VideosPage.tsx', import.meta.url),
    'utf8',
  );
  const toolbar = await readFile(
    new URL('../src/modules/videos/VideoShelfToolbar.tsx', import.meta.url),
    'utf8',
  );
  assert.match(page, /useOpenLocalVideos/);
  assert.match(toolbar, /type="file"/);
  assert.doesNotMatch(page, /permissions\?\.(?:write|downloads)|maxUploadBytes/);
  assert.doesNotMatch(toolbar, /permissions\?\.(?:write|downloads)|maxUploadBytes/);
});

test('list covers lazy-load thumbnails and never fetch media files', async () => {
  const card = await readFile(
    new URL('../src/modules/videos/VideoShelfCard.tsx', import.meta.url),
    'utf8',
  );
  assert.match(card, /api\.files\.thumbUrl/);
  assert.match(card, /loading=\{priority \? 'eager' : 'lazy'\}/);
  assert.doesNotMatch(card, /api\.files\.rawUrl|<video\b/);
});
