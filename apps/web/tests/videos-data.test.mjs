import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESUME_COMPLETE_RATIO,
  RESUME_MIN_SECONDS,
  isVideoPath,
  resumeAt,
  savedPosition,
  titleFor,
  videosFromLibrary,
} from '../src/modules/videos/model.ts';
import {
  DEFAULT_FOLDER_PAGE_SIZE,
  folderPageFromListing,
  normalizeLimit,
  normalizeMediaInfo,
  normalizeOffset,
  pageFromLibraryResponse,
} from '../src/modules/videos/dataModel.ts';
import {
  MAX_FAVORITE_RECORDS,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_RECORDS,
  MAX_STORED_TEXT_LENGTH,
  WatchHistoryStore,
  browserTokenDigest,
  clearWatchHistory,
  historyAccessIdentity,
  historyAccessSurface,
  historyAuthIdentity,
  historyFallbackStorageKey,
  historyStorageKey,
  normalizeWatchRecords,
  parseStoredRecords,
  removeWatchRecord,
  saveWatchRecord,
  serializeWatchRecords,
  toggleWatchFavorite,
} from '../src/modules/videos/history.ts';

const scan = {
  runId: 1,
  revision: 2,
  contentRevision: 2,
  running: false,
  visited: 4,
  discovered: 3,
  indexed: 3,
  mediaFiles: 3,
  totalFiles: 4,
  lastResult: null,
  error: null,
};

const localFile = (fileRel, size = 100, modifiedAt = 1000, extra = {}) => ({
  fileRel,
  fileName: fileRel.split('/').pop(),
  exists: true,
  size,
  modifiedAt,
  ...extra,
});

const libraryItem = (localFiles, extra = {}) => ({
  id: 1,
  extractor: '本地文件',
  sourceId: localFiles[0]?.fileRel ?? 'scan.mp4',
  title: '视频合集',
  uploader: null,
  durationSecs: 90,
  uploadDate: null,
  viewCount: null,
  description: null,
  webpageUrl: '',
  thumbnailUrl: null,
  isLive: false,
  formatsCount: 1,
  parsedCount: 0,
  firstSeenAt: 1,
  lastParsedAt: 1,
  localFiles,
  category: 'video',
  origin: 'archive',
  fileRel: null,
  fileSize: null,
  fileModifiedAt: null,
  ...extra,
});

const video = (name, extra = {}) => ({
  path: `dir/${name}`,
  title: titleFor(`dir/${name}`),
  size: 100,
  modifiedAt: 1000,
  duration: 100,
  ...extra,
});

test('library videos expand valid non-empty files, filter categories and deduplicate paths', () => {
  const items = [
    libraryItem(
      [
        localFile('movies/one.mp4', 100, 1000),
        localFile('movies/one.mp4', 999, 9999),
        localFile('movies/missing.mp4', 200, 2000, { exists: false }),
        localFile('movies/empty.mp4', 0, 3000),
        localFile('movies/audio.mp3', 100, 4000),
        localFile('movies/two.MKV', 300, 5000),
        localFile('https://host/api/files/raw?path=a.mp4&token=secret', 10, 6000),
      ],
      { title: '合集' },
    ),
    libraryItem([localFile('music.mp4', 50, 1000)], { category: 'audio', title: '音乐' }),
    libraryItem([localFile('movies/one.mp4', 999, 9999)], { title: '重复' }),
    libraryItem([], {
      origin: 'file',
      title: '扫描视频',
      durationSecs: null,
      fileRel: 'scan/file.webm',
      fileSize: 250,
      fileModifiedAt: 6000,
    }),
  ];

  assert.deepEqual(videosFromLibrary(items), [
    {
      path: 'movies/one.mp4',
      title: 'one',
      size: 100,
      modifiedAt: 1000,
      duration: 90,
    },
    {
      path: 'movies/two.MKV',
      title: 'two',
      size: 300,
      modifiedAt: 5000,
      duration: 90,
    },
    {
      path: 'scan/file.webm',
      title: '扫描视频',
      size: 250,
      modifiedAt: 6000,
    },
  ]);

  assert.deepEqual(
    videosFromLibrary([
      libraryItem([localFile('movies/solo.mp4', 10, 1000)], {
        title: '  正式标题  ',
        durationSecs: 42,
      }),
    ]),
    [{ path: 'movies/solo.mp4', title: '正式标题', size: 10, modifiedAt: 1000, duration: 42 }],
  );
});

test('titleFor and isVideoPath handle logical, Windows and invalid paths', () => {
  assert.equal(titleFor('C:\\Media\\My.Movie.mkv'), 'My.Movie');
  assert.equal(titleFor('/movies/夜航.mp4'), '夜航');
  assert.equal(titleFor('folder/'), 'folder');
  assert.equal(titleFor(''), '未命名视频');
  assert.equal(isVideoPath('dir/clip.MP4'), true);
  assert.equal(isVideoPath('dir/clip.ts'), true);
  assert.equal(isVideoPath('dir/clip.mp3'), false);
  assert.equal(isVideoPath('dir/clip.mp4/'), false);
});

test('list pagination advances by archive count rather than expanded local files', () => {
  const response = {
    scan,
    truncated: true,
    items: [
      libraryItem([
        localFile('a1.mp4', 10, 1),
        localFile('a2.mp4', 11, 2),
        localFile('a3.mp4', 12, 3),
      ]),
      libraryItem([localFile('b.mkv', 20, 4)]),
    ],
    total: 5,
  };

  const first = pageFromLibraryResponse(response, 0);
  assert.equal(first.items.length, 4);
  assert.equal(first.nextOffset, 2);

  const second = pageFromLibraryResponse(response, 2);
  assert.equal(second.items.length, 4);
  assert.equal(second.nextOffset, 4);

  const last = pageFromLibraryResponse(response, 4);
  assert.equal(last.nextOffset, null);
  assert.equal(pageFromLibraryResponse({ items: [], total: 5 }, 2).nextOffset, null);
  assert.equal(
    pageFromLibraryResponse(
      {
        items: [libraryItem([localFile('x.mp4', 10, 1), localFile('x.mp4', 10, 1)])],
        total: 1,
      },
      0,
    ).items.length,
    1,
  );
});

test('folder videos anchor pages around previewIndex and filter duplicates or non-videos', () => {
  const entries = [
    {
      path: 'dir/a.mp4',
      name: 'a.mp4',
      isDir: false,
      size: 10,
      modifiedAt: 1000,
      kind: 'video',
      extension: 'mp4',
      tags: [],
      video: null,
    },
    {
      path: 'dir/cover.jpg',
      name: 'cover.jpg',
      isDir: false,
      size: 20,
      modifiedAt: 1000,
      kind: 'image',
      extension: 'jpg',
      tags: [],
      video: null,
    },
    {
      path: 'dir/empty.mp4',
      name: 'empty.mp4',
      isDir: false,
      size: 0,
      modifiedAt: 1000,
      kind: 'video',
      extension: 'mp4',
      tags: [],
      video: null,
    },
    {
      path: 'dir/a.mp4',
      name: 'a.mp4',
      isDir: false,
      size: 10,
      modifiedAt: 1000,
      kind: 'video',
      extension: 'mp4',
      tags: [],
      video: null,
    },
    {
      path: 'dir/b.mkv',
      name: 'b.mkv',
      isDir: false,
      size: 30,
      modifiedAt: 2000,
      kind: 'video',
      extension: 'mkv',
      tags: [],
      video: {
        videoId: 1,
        sourceId: 'b',
        extractor: 'local',
        title: 'B',
        uploader: null,
        durationSecs: 75,
      },
    },
    {
      path: 'dir/folder.mp4',
      name: 'folder.mp4',
      isDir: true,
      size: 30,
      modifiedAt: 2000,
      kind: 'folder',
      extension: null,
      tags: [],
      video: null,
    },
  ];

  const around = folderPageFromListing(
    { matched: 120, previewIndex: 125, entries },
    { around: 'dir/a.mp4', offset: 0, limit: 60 },
  );
  assert.equal(around.offset, 120);
  assert.equal(around.index, 125);
  assert.equal(around.total, 120);
  assert.deepEqual(around.items, [
    { path: 'dir/a.mp4', title: 'a', size: 10, modifiedAt: 1000 },
    { path: 'dir/b.mkv', title: 'b', size: 30, modifiedAt: 2000, duration: 75 },
  ]);

  const normal = folderPageFromListing(
    { matched: 120, entries },
    { offset: 60, limit: 60 },
  );
  assert.equal(normal.offset, 60);
  assert.equal('index' in normal, false);

  const missingAnchor = folderPageFromListing(
    { matched: 10, entries: [] },
    { around: 'dir/missing.mp4', offset: 20, limit: 10 },
  );
  assert.equal(missingAnchor.offset, 20);
  assert.equal('index' in missingAnchor, false);

  assert.equal(normalizeOffset(-9), 0);
  assert.equal(normalizeLimit(0, DEFAULT_FOLDER_PAGE_SIZE), DEFAULT_FOLDER_PAGE_SIZE);
  assert.equal(normalizeLimit(999, DEFAULT_FOLDER_PAGE_SIZE), 100);
  assert.equal(normalizeLimit(999, DEFAULT_FOLDER_PAGE_SIZE, 200), 200);
});

test('media info normalizes subtitles and rejects malformed responses or unsafe URLs', () => {
  assert.deepEqual(
    normalizeMediaInfo(
      {
        path: 'dir/a.mp4',
        size: 123,
        modifiedAt: 456,
        subtitles: [
          'dir/a.srt',
          'dir/a.zh.vtt',
          'dir/a.srt',
          'https://host/sub?token=secret',
        ],
      },
      'fallback.mp4',
    ),
    {
      path: 'dir/a.mp4',
      size: 123,
      modifiedAt: 456,
      subtitles: ['dir/a.srt', 'dir/a.zh.vtt'],
    },
  );
  assert.equal(
    normalizeMediaInfo(
      { path: 'dir/a.mp4', size: 0, modifiedAt: null, subtitles: [] },
      'dir/a.mp4',
    ).modifiedAt,
    0,
  );
  assert.throws(() => normalizeMediaInfo(null, 'a.mp4'), /无效/);
  assert.throws(
    () => normalizeMediaInfo({ size: -1, modifiedAt: 1, subtitles: [] }, 'a.mp4'),
    /无效/,
  );
  assert.throws(
    () => normalizeMediaInfo({ size: 1, modifiedAt: 1, subtitles: null }, 'a.mp4'),
    /无效/,
  );
  assert.throws(
    () => normalizeMediaInfo({ size: 1, modifiedAt: 1, subtitles: [] }, 'https://x/a.mp4?token=secret'),
    /无效/,
  );
});

test('resumeAt matches TV version checks and 5 second / 97 percent bounds', () => {
  const item = {
    path: 'dir/a.mp4',
    title: 'A',
    size: 100,
    modifiedAt: 2000,
    duration: 100,
  };
  const record = {
    ...item,
    position: 30,
    duration: 100,
    updatedAt: 1000,
    favorite: false,
  };

  assert.equal(resumeAt(record, item), 30);
  assert.equal(resumeAt(undefined, item), 0);
  assert.equal(resumeAt({ ...record, path: 'dir/b.mp4' }, item), 0);
  assert.equal(resumeAt({ ...record, size: 101 }, item), 0);
  assert.equal(resumeAt({ ...record, modifiedAt: 1999 }, item), 0);
  assert.equal(resumeAt({ ...record, size: undefined }, item), 0);
  assert.equal(resumeAt({ ...record, modifiedAt: 0 }, item), 0);
  assert.equal(resumeAt({ ...record, position: RESUME_MIN_SECONDS - 0.01 }, item), 0);
  assert.equal(resumeAt({ ...record, position: RESUME_MIN_SECONDS }, item), RESUME_MIN_SECONDS);
  assert.equal(resumeAt({ ...record, position: 100 * RESUME_COMPLETE_RATIO }, item), 0);
  assert.equal(resumeAt({ ...record, position: 96.99 }, item), 96.99);
  assert.equal(
    resumeAt({ ...record, position: 30, duration: 0 }, { ...item, duration: undefined }),
    30,
  );
  assert.equal(savedPosition(4.9, 100), 0);
  assert.equal(savedPosition(5, 100), 5);
  assert.equal(savedPosition(97, 100), 0);
  assert.equal(savedPosition(50, 0), 50);
});

test('short first watches stay in history while progress and favorites remain independent', () => {
  const item = { path: 'dir/a.mp4', title: 'A', size: 100, modifiedAt: 1000, duration: 100 };
  let records = saveWatchRecord([], item, 2, 100, 1000);
  assert.deepEqual(records[0], {
    path: 'dir/a.mp4',
    title: 'A',
    duration: 100,
    position: 0,
    updatedAt: 1000,
    favorite: false,
    size: 100,
    modifiedAt: 1000,
  });

  records = toggleWatchFavorite(records, item);
  assert.equal(records[0].favorite, true);
  assert.equal(records[0].updatedAt, 1000);
  assert.equal(records[0].position, 0);

  records = saveWatchRecord(records, item, 40, 100, 2000);
  assert.equal(records[0].position, 40);
  assert.equal(records[0].favorite, true);
  assert.equal(records[0].updatedAt, 2000);

  records = saveWatchRecord(records, item, 98, 100, 3000);
  assert.equal(records[0].position, 0);
  assert.equal(records[0].updatedAt, 3000);

  records = clearWatchHistory(records);
  assert.deepEqual(
    records.map(({ path, position, updatedAt, favorite }) => ({
      path,
      position,
      updatedAt,
      favorite,
    })),
    [{ path: 'dir/a.mp4', position: 0, updatedAt: 0, favorite: true }],
  );

  records = toggleWatchFavorite(records, item);
  assert.deepEqual(records, []);

  let history = saveWatchRecord([], item, 20, 100, 1000);
  history = toggleWatchFavorite(history, item);
  const removed = removeWatchRecord(history, item.path);
  assert.equal(removed[0].favorite, true);
  assert.equal(removed[0].position, 0);
  assert.equal(removed[0].updatedAt, 0);
  assert.deepEqual(removeWatchRecord(removed, item.path), removed);

  const nonFavorite = saveWatchRecord(
    [],
    { ...item, path: 'dir/b.mp4', title: 'B', modifiedAt: 2000 },
    20,
    100,
    1000,
  );
  assert.deepEqual(removeWatchRecord(nonFavorite, 'dir/b.mp4'), []);
});

test('watch records stay newest-first, put favorite-only records last and ignore bad saves', () => {
  const a = video('a.mp4', { size: 10, modifiedAt: 1000 });
  const b = video('b.mp4', { size: 20, modifiedAt: 2000 });
  const c = video('c.mp4', { size: 30, modifiedAt: 3000 });
  const fav = video('fav.mp4', { size: 40, modifiedAt: 4000 });

  let records = [];
  records = saveWatchRecord(records, a, 12, 100, 1000);
  records = saveWatchRecord(records, b, 13, 100, 2000);
  records = saveWatchRecord(records, a, 14, 100, 3000);
  assert.deepEqual(records.map((record) => record.path), [a.path, b.path]);

  let sameTime = saveWatchRecord([], a, 10, 100, 5000);
  sameTime = saveWatchRecord(sameTime, c, 10, 100, 5000);
  assert.equal(sameTime[0].path, c.path);
  assert.ok(sameTime[0].updatedAt > sameTime[1].updatedAt);

  let mixed = toggleWatchFavorite([], fav);
  mixed = saveWatchRecord(mixed, a, 15, 100, 6000);
  assert.deepEqual(mixed.map((record) => record.path), [a.path, fav.path]);
  assert.equal(mixed[1].favorite, true);
  assert.equal(mixed[1].updatedAt, 0);
  assert.equal(mixed[1].position, 0);

  const before = saveWatchRecord([], a, 10, 100, 1000);
  assert.deepEqual(saveWatchRecord(before, a, Number.NaN, 100, 2000), before);
  assert.deepEqual(
    saveWatchRecord(before, { ...a, path: 'https://x/a.mp4?token=secret' }, 10, 100, 2000),
    before,
  );
});

test('stored records reject malformed values, token links and non-minimal fields', () => {
  assert.deepEqual(parseStoredRecords('{bad'), []);
  assert.deepEqual(parseStoredRecords('null'), []);
  assert.deepEqual(parseStoredRecords(JSON.stringify({ records: [] })), []);
  const validRaw = JSON.stringify([
    {
      path: 'dir/limit.mp4',
      title: 'Limit',
      duration: 60,
      position: 10,
      updatedAt: 1000,
      favorite: false,
    },
  ]);
  assert.equal(parseStoredRecords(validRaw).length, 1);
  assert.deepEqual(parseStoredRecords(validRaw + ' '.repeat(MAX_STORED_TEXT_LENGTH)), []);

  const raw = [
    {
      path: 'dir/a.mp4',
      title: 'A',
      size: 10,
      modifiedAt: 1000,
      duration: 100,
      position: 30,
      updatedAt: 2000,
      favorite: false,
      token: 'secret',
      thumbnailUrl: 'https://host/thumb.jpg',
    },
    {
      path: 'dir/a.mp4',
      title: 'old',
      size: 10,
      modifiedAt: 1000,
      duration: 100,
      position: 0,
      updatedAt: 0,
      favorite: true,
    },
    {
      path: 'https://host/api/files/raw?path=a.mp4&token=secret',
      title: 'bad',
      position: 10,
      updatedAt: 3000,
      favorite: false,
    },
    {
      path: 'dir/a.mp4?token=secret',
      title: 'bad',
      position: 10,
      updatedAt: 3000,
      favorite: false,
    },
    {
      path: 'dir/b.jpg',
      title: 'bad',
      position: 10,
      updatedAt: 3000,
      favorite: false,
    },
    {
      path: 'dir/c.mp4',
      title: 'C',
      position: -1,
      updatedAt: 3000,
      duration: 100,
      favorite: false,
    },
    {
      path: 'dir/d.mp4',
      title: 'D',
      position: 10,
      updatedAt: 0,
      duration: 100,
      favorite: false,
    },
  ];

  const normalized = normalizeWatchRecords(raw);
  assert.deepEqual(normalized.map((record) => record.path), ['dir/a.mp4']);
  assert.equal(normalized[0].favorite, true);
  assert.equal(normalized[0].position, 30);
  assert.equal(normalized[0].updatedAt, 2000);
  assert.equal('token' in normalized[0], false);
  assert.equal('thumbnailUrl' in normalized[0], false);

  const serialized = serializeWatchRecords(normalized);
  assert.equal(serialized.includes('secret'), false);
  for (const record of JSON.parse(serialized)) {
    for (const key of Object.keys(record)) {
      assert.ok(
        ['path', 'title', 'size', 'modifiedAt', 'duration', 'position', 'updatedAt', 'favorite'].includes(
          key,
        ),
      );
    }
  }

  const favoriteOnly = normalizeWatchRecords([
    {
      path: 'dir/f.mp4',
      title: 'F',
      duration: 50,
      position: 99,
      updatedAt: 0,
      favorite: true,
    },
  ]);
  assert.equal(favoriteOnly[0].position, 0);
  assert.equal(favoriteOnly[0].updatedAt, 0);
  assert.deepEqual(
    normalizeWatchRecords([
      {
        path: 'dir/infinite.mp4',
        title: 'Inf',
        duration: 50,
        position: Number.POSITIVE_INFINITY,
        updatedAt: 1000,
        favorite: false,
      },
    ]),
    [],
  );
});

test('credential scopes isolate desktop launch tokens, browsers and access modes', () => {
  const capabilities = { protocol: 1, serverId: 'server-1', rootId: 'root-2' };
  const desktop = { desktop: true, localAccess: true, token: 'desktop-launch-token' };
  const desktopKey = historyStorageKey(capabilities, desktop);
  assert.ok(desktopKey);
  assert.equal(
    desktopKey,
    historyStorageKey(capabilities, {
      desktop: true,
      localAccess: false,
      token: 'next-launch-token',
    }),
  );
  assert.equal(historyAccessSurface(desktop), 'desktop-local');
  assert.equal(historyAuthIdentity(desktop), 'local');
  assert.equal(desktopKey.includes('desktop-launch-token'), false);

  const browser = { desktop: false, localAccess: false, token: 'browser-secret-token' };
  const browserKey = historyStorageKey(capabilities, browser);
  const browserSame = historyStorageKey(capabilities, { ...browser });
  const browserOther = historyStorageKey(capabilities, { ...browser, token: 'other-token' });
  const browserLocal = historyStorageKey(capabilities, { ...browser, localAccess: true });
  assert.equal(browserKey, browserSame);
  assert.notEqual(browserKey, browserOther);
  assert.notEqual(browserKey, browserLocal);
  assert.match(browserKey, /browser-remote:[a-f0-9]{64}$/);
  assert.match(browserLocal, /browser-local:[a-f0-9]{64}$/);
  assert.equal(browserKey.includes('browser-secret-token'), false);
  assert.equal(browserKey.includes('https://'), false);
  assert.equal(browserTokenDigest(''), 'anonymous');
  assert.equal(historyStorageKey({ serverId: '', rootId: 'root-2' }, browser), null);
  assert.equal(historyStorageKey(null, browser), null);

  const identity = historyAccessIdentity(browser);
  assert.equal(historyStorageKey(capabilities, browser, identity), browserKey);
  const memoryKey = historyFallbackStorageKey('workspace-1', browser, identity);
  assert.match(memoryKey, /^meridian\.videos\.history\.memory\.v1:/);
  assert.equal(memoryKey, historyFallbackStorageKey('workspace-1', browser));
  assert.notEqual(memoryKey, historyFallbackStorageKey('workspace-2', browser));
  assert.notEqual(memoryKey, historyFallbackStorageKey('workspace-1', browserOther));
  assert.equal(memoryKey.includes('browser-secret-token'), false);
  assert.notEqual(memoryKey, browserKey);
  assert.equal(historyFallbackStorageKey('', browser), null);
});

test('history, favorites and storage bytes remain bounded while preserving favorites', () => {
  let many = [];
  const total = MAX_HISTORY_RECORDS + 5;
  for (let index = 0; index < total; index++) {
    const item = video(`${index}.mp4`, { size: index + 1, modifiedAt: 1000 + index });
    many = saveWatchRecord(many, item, 20, 100, 10_000 + index);
  }
  assert.equal(many.length, MAX_HISTORY_RECORDS);
  assert.equal(many[0].path, `dir/${total - 1}.mp4`);
  assert.equal(many.at(-1).path, 'dir/5.mp4');

  let favorites = [];
  for (let index = 0; index < MAX_FAVORITE_RECORDS + 3; index++) {
    favorites = toggleWatchFavorite(favorites, {
      path: `fav/${index}.mp4`,
      title: `F${index}`,
      size: index + 1,
      modifiedAt: 2000 + index,
      duration: 100,
    });
  }
  assert.equal(favorites.length, MAX_FAVORITE_RECORDS);
  assert.equal(favorites[0].path, `fav/${MAX_FAVORITE_RECORDS + 2}.mp4`);
  assert.equal(favorites.some((record) => record.path === 'fav/0.mp4'), false);
  assert.equal(favorites.some((record) => record.path === 'fav/1.mp4'), false);

  const clicked = video('clicked.mp4', { size: 99, modifiedAt: 9999 });
  let atLimit = saveWatchRecord(favorites, clicked, 20, 100, 50_000);
  atLimit = toggleWatchFavorite(atLimit, clicked);
  const clickedAfter = atLimit.find((record) => record.path === clicked.path);
  assert.equal(clickedAfter.favorite, true);
  assert.equal(atLimit.filter((record) => record.favorite).length, MAX_FAVORITE_RECORDS);
  assert.equal(atLimit.some((record) => record.path === 'fav/3.mp4'), false);
  assert.equal(atLimit.some((record) => record.path === 'fav/4.mp4'), true);

  const oldFavorite = video('old-favorite.mp4', { size: 5, modifiedAt: 500 });
  let history = toggleWatchFavorite(
    saveWatchRecord([], oldFavorite, 30, 100, 100),
    oldFavorite,
  );
  for (let index = 0; index <= MAX_HISTORY_RECORDS; index++) {
    history = saveWatchRecord(
      history,
      video(`${index}-new.mp4`, { size: 10 + index, modifiedAt: 1000 + index }),
      20,
      100,
      2000 + index,
    );
  }
  const retained = history.find((record) => record.path === oldFavorite.path);
  assert.equal(retained.favorite, true);
  assert.equal(retained.position, 0);
  assert.equal(retained.updatedAt, 0);

  const oversized = [];
  const longPath = 'a'.repeat(3900);
  for (let index = 0; index < 160; index++) {
    oversized.push({
      path: `${longPath}${String(index).padStart(4, '0')}.mp4`,
      title: 't'.repeat(500),
      size: 100 + index,
      modifiedAt: 1000 + index,
      duration: 100,
      position: 20,
      updatedAt: 1000 + index,
      favorite: false,
    });
  }
  oversized.push({
    path: 'keep-favorite.mp4',
    title: 'Keep',
    size: 77,
    modifiedAt: 77,
    duration: 100,
    position: 0,
    updatedAt: 0,
    favorite: true,
  });
  const bounded = normalizeWatchRecords(oversized);
  const bytes = new TextEncoder().encode(serializeWatchRecords(bounded)).length;
  assert.ok(bytes <= MAX_HISTORY_BYTES);
  assert.ok(bounded.length < MAX_HISTORY_RECORDS);
  assert.equal(
    bounded.some((record) => record.path === 'keep-favorite.mp4' && record.favorite),
    true,
  );
});

test('history store synchronizes subscribers, persists synchronously and degrades without storage', () => {
  class MemoryStorage {
    constructor() {
      this.values = new Map();
    }
    getItem(key) {
      return this.values.get(key) ?? null;
    }
    setItem(key, value) {
      this.values.set(key, value);
    }
  }
  class BrokenStorage {
    getItem() {
      throw new Error('blocked');
    }
    setItem() {
      throw new Error('full');
    }
  }

  const storage = new MemoryStorage();
  const store = new WatchHistoryStore('test-key', storage);
  const item = { path: 'dir/sync.mp4', title: 'Sync', size: 100, modifiedAt: 1000, duration: 100 };
  let first = 0;
  let second = 0;
  const unsubscribeFirst = store.subscribe(() => {
    first++;
  });
  store.subscribe(() => {
    second++;
  });

  store.save(item, 20, 100, 1000);
  assert.equal(first, 1);
  assert.equal(second, 1);
  const snapshot = store.getSnapshot();
  assert.equal(store.getSnapshot(), snapshot);
  assert.equal(snapshot[0].position, 20);
  assert.equal(parseStoredRecords(storage.getItem('test-key'))[0].position, 20);

  store.toggleFavorite(item);
  assert.equal(store.getSnapshot()[0].favorite, true);
  assert.equal(first, 2);
  unsubscribeFirst();
  store.remove(item.path);
  assert.equal(first, 2);
  assert.equal(second, 3);
  assert.equal(store.getSnapshot()[0].favorite, true);
  assert.equal(store.getSnapshot()[0].updatedAt, 0);
  assert.deepEqual(new WatchHistoryStore('test-key', storage).getSnapshot(), store.getSnapshot());

  store.replaceFromStorage(
    JSON.stringify([
      {
        path: 'dir/external.mp4',
        title: 'External',
        size: 10,
        modifiedAt: 2000,
        duration: 60,
        position: 15,
        updatedAt: 3000,
        favorite: false,
      },
    ]),
  );
  assert.equal(store.getSnapshot()[0].path, 'dir/external.mp4');
  assert.equal(second, 4);

  const broken = new WatchHistoryStore('broken-key', new BrokenStorage());
  let brokenCalls = 0;
  broken.subscribe(() => {
    brokenCalls++;
  });
  assert.doesNotThrow(() => broken.save(item, 20, 100, 1000));
  assert.equal(broken.getSnapshot()[0].position, 20);
  assert.equal(brokenCalls, 1);

  const quotaStorage = new MemoryStorage();
  const quotaStore = new WatchHistoryStore('quota-key', quotaStorage);
  quotaStorage.setItem = () => {
    throw new Error('quota');
  };
  assert.doesNotThrow(() => quotaStore.save(item, 20, 100, 1000));
  assert.equal(quotaStore.getSnapshot()[0].position, 20);
});
