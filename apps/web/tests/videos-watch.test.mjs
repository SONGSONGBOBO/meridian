import test from 'node:test';
import assert from 'node:assert/strict';
import { parentRel } from '../src/lib/files.ts';
import {
  MAX_SUBTITLE_BYTES,
  adjacentQueueMove,
  arrowSeekDelta,
  isAbortError,
  localFileError,
  localFilesToVideoItems,
  logicalSubtitlePath,
  logicalVideoPath,
  mediaErrorMessage,
  parseLocalVideoIndex,
  parseWatchSearch,
  queuePageMove,
  queuePageRange,
  queuePageRequest,
  resolveAdjacentPage,
  safeVideoItem,
  sanitizeSubtitlePaths,
  sanitizeVideoQueue,
  subtitleToWebVtt,
  watchErrorMessage,
  watchStageAspect,
  watchSubtitleLabel,
  watchSubtitleLanguage,
} from '../src/modules/videos/WatchUtils.ts';

const makeVideos = (count, prefix = 'clip') =>
  Array.from({ length: count }, (_, index) => ({
    path: `folder/${prefix}-${String(index).padStart(3, '0')}.mp4`,
    title: `${prefix} ${index}`,
  }));

test('watch routes accept safe local or logical video paths and reject external links', () => {
  assert.deepEqual(parseWatchSearch('?path=media%2F%E7%AC%AC%E4%B8%80%E9%9B%86.MP4'), {
    kind: 'server',
    path: 'media/第一集.MP4',
  });
  assert.deepEqual(parseWatchSearch('?path=D%3A%2Fvideo%2Fclip.mkv'), {
    kind: 'server',
    path: 'D:/video/clip.mkv',
  });
  assert.deepEqual(parseWatchSearch('?local=0'), { kind: 'local', index: 0 });
  assert.deepEqual(parseWatchSearch('?local=12&path=media%2Fclip.mp4'), {
    kind: 'local',
    index: 12,
  });
  assert.deepEqual(parseWatchSearch('?local=-1'), {
    kind: 'invalid',
    reason: 'invalid-local',
  });
  assert.deepEqual(parseWatchSearch('?local=1.5'), {
    kind: 'invalid',
    reason: 'invalid-local',
  });
  assert.deepEqual(parseWatchSearch(''), { kind: 'invalid', reason: 'missing' });

  for (const unsafe of [
    'https://example.com/a.mp4',
    'http://example.com/a.mp4',
    '//example.com/a.mp4',
    'javascript:alert(1)//x.mp4',
    '../secret.mp4',
    'folder/',
    'folder/notes.txt',
    'folder/clip.mp4\0',
  ]) {
    assert.equal(logicalVideoPath(unsafe), null, unsafe);
    assert.deepEqual(
      parseWatchSearch('?path=' + encodeURIComponent(unsafe)),
      { kind: 'invalid', reason: unsafe === '' ? 'missing' : 'invalid-path' },
    );
  }
  assert.equal(parseLocalVideoIndex('0'), 0);
  assert.equal(parseLocalVideoIndex('9999999999999999999999'), null);
  assert.equal(parseLocalVideoIndex(undefined), null);
});

test('provided queues keep order, drop unsafe entries and normalize optional metadata', () => {
  const current = { path: 'folder/a.mp4', title: '当前视频' };
  const queue = sanitizeVideoQueue(
    [
      { path: 'folder/b.MKV', title: 'B', size: 10, modifiedAt: 1000, duration: 30 },
      { path: 'https://outside.test/c.mp4', title: 'outside' },
      { path: 'folder/a.mp4' },
      { path: 'folder/b.MKV', title: 'duplicate' },
      { path: 'folder/readme.txt', title: 'text' },
      { path: 'folder/d.webm', title: '  D  ', size: -2, modifiedAt: Number.NaN, duration: 4 },
      null,
    ],
    current,
  );
  assert.deepEqual(queue, [
    { path: 'folder/b.MKV', title: 'B', size: 10, modifiedAt: 1000, duration: 30 },
    { path: 'folder/a.mp4', title: '当前视频' },
    { path: 'folder/d.webm', title: 'D', duration: 4 },
  ]);
  assert.equal(safeVideoItem({ path: 'folder/only.mp4', title: '' })?.title, 'only.mp4');
});

test('local files use ephemeral indexed ids and validate empty or unsupported files', () => {
  assert.deepEqual(
    localFilesToVideoItems([
      { name: '第一集.mp4', size: 128, lastModified: 5000 },
      { name: '第二集.webm', size: 256, lastModified: 6000 },
    ]),
    [
      {
        path: 'local:0',
        title: '第一集.mp4',
        size: 128,
        modifiedAt: 5000,
      },
      {
        path: 'local:1',
        title: '第二集.webm',
        size: 256,
        modifiedAt: 6000,
      },
    ],
  );
  assert.equal(localFileError({ name: 'clip.mp4', type: '', size: 10 }), null);
  assert.equal(localFileError({ name: 'capture', type: 'video/webm', size: 10 }), null);
  assert.match(localFileError({ name: 'empty.mp4', type: 'video/mp4', size: 0 }) ?? '', /为空/);
  assert.match(localFileError({ name: 'notes.txt', type: 'text/plain', size: 10 }) ?? '', /视频/);
});

test('subtitle sidecars are validated, deduplicated and labelled by language', () => {
  assert.equal(logicalSubtitlePath('media/film.zh.srt'), 'media/film.zh.srt');
  assert.equal(logicalSubtitlePath('media/film.vtt'), 'media/film.vtt');
  assert.equal(logicalSubtitlePath('https://outside.test/film.srt'), null);
  assert.equal(logicalSubtitlePath('media/../film.srt'), null);
  assert.equal(logicalSubtitlePath('media/film.mp4'), null);
  assert.deepEqual(
    sanitizeSubtitlePaths([
      'media/film.zh.srt',
      'media/film.zh.srt',
      'media/film.en.vtt',
      'media/film.txt',
      '//outside/film.vtt',
    ]),
    ['media/film.zh.srt', 'media/film.en.vtt'],
  );
  assert.equal(watchSubtitleLabel('media/film.zh-CN.vtt'), '中文');
  assert.equal(watchSubtitleLabel('media/film.zh-TW.srt'), '繁體中文');
  assert.equal(watchSubtitleLabel('media/film.en.vtt'), 'English');
  assert.equal(watchSubtitleLabel('media/film.srt'), 'film.srt');
  assert.equal(watchSubtitleLanguage('media/film.zh.srt'), 'zh-CN');
  assert.equal(watchSubtitleLanguage('media/film.zh-TW.srt'), 'zh-TW');
  assert.equal(watchSubtitleLanguage('media/film.en.vtt'), 'en');
});

test('SRT and VTT convert into canonical escaped WebVTT', () => {
  const srt = [
    '\uFEFF1',
    '00:00:01,250 --> 00:00:03,500',
    'Hello & <world> --> safe',
    'second line',
    '',
    '2',
    '00:00:04.000 --> 00:00:05.000',
    '<i>tag</i>',
  ].join('\r\n');
  assert.equal(
    subtitleToWebVtt(srt),
    [
      'WEBVTT',
      '',
      '00:00:01.250 --> 00:00:03.500',
      'Hello &amp; &lt;world&gt; --&gt; safe',
      'second line',
      '',
      '00:00:04.000 --> 00:00:05.000',
      '&lt;i&gt;tag&lt;/i&gt;',
      '',
    ].join('\n'),
  );

  const vtt = [
    'WEBVTT',
    'NOTE ignored',
    'STYLE',
    '::cue { color: red; }',
    'cue-id',
    '00:01.000 --> 00:02.500 align:start position:0%',
    '<script>alert("x")</script>',
    '',
    '00:95:00,000 --> 00:96:00,000',
    'invalid timing line',
    '',
    '01:02:03.004 --> 01:02:04.005',
    'late & safe',
  ].join('\n');
  assert.equal(
    subtitleToWebVtt(vtt),
    [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:02.500',
      '&lt;script&gt;alert("x")&lt;/script&gt;',
      '',
      '01:02:03.004 --> 01:02:04.005',
      'late &amp; safe',
      '',
    ].join('\n'),
  );
});

test('subtitle conversion reports empty, oversized and overlong inputs clearly', () => {
  assert.throws(() => subtitleToWebVtt(''), /没有可显示的时间轴内容/);
  assert.throws(() => subtitleToWebVtt('WEBVTT\n\n'), /没有可显示的时间轴内容/);
  assert.throws(
    () =>
      subtitleToWebVtt(
        [
          '1',
          '00:00:01,000 --> 00:00:02,000',
          'one',
          '',
          '2',
          '00:00:03,000 --> 00:00:04,000',
          'two',
        ].join('\n'),
        { maxCues: 1 },
      ),
    /条目过多/,
  );
  assert.throws(
    () => subtitleToWebVtt('x'.repeat(MAX_SUBTITLE_BYTES + 1)),
    /超过大小限制/,
  );
  assert.throws(() => subtitleToWebVtt('123456789', { maxBytes: 4 }), /超过大小限制/);
});

test('queue moves step inside a window and request only adjacent pages', () => {
  assert.deepEqual(adjacentQueueMove(8, 60, 60, 200, -1), {
    kind: 'in-window',
    index: 7,
  });
  assert.deepEqual(adjacentQueueMove(8, 60, 60, 200, 1), {
    kind: 'in-window',
    index: 9,
  });
  assert.deepEqual(adjacentQueueMove(0, 60, 0, 60, -1), { kind: 'none' });
  assert.deepEqual(adjacentQueueMove(59, 60, 0, 60, 1), { kind: 'none' });
  assert.deepEqual(adjacentQueueMove(0, 60, 60, 200, -1), {
    kind: 'load-page',
    direction: -1,
    offset: 0,
    limit: 60,
  });
  assert.deepEqual(adjacentQueueMove(59, 60, 60, 200, 1), {
    kind: 'load-page',
    direction: 1,
    offset: 120,
    limit: 60,
  });
  assert.deepEqual(adjacentQueueMove(0, 30, 30, 100, -1), {
    kind: 'load-page',
    direction: -1,
    offset: 0,
    limit: 30,
  });
  assert.deepEqual(adjacentQueueMove(29, 30, 60, 90, 1), { kind: 'none' });
  assert.deepEqual(adjacentQueueMove(-1, 30, 60, 90, 1), { kind: 'none' });
});

test('mobile stage aspect defaults to 16:9 and clamps portrait and ultrawide media', () => {
  assert.equal(watchStageAspect(null), 16 / 9);
  assert.equal(watchStageAspect(Number.NaN), 16 / 9);
  assert.equal(watchStageAspect(0), 16 / 9);
  assert.equal(watchStageAspect(16 / 9), 16 / 9);
  assert.equal(watchStageAspect(9 / 16), 0.8);
  assert.equal(watchStageAspect(2.5), 2.2);
});

test('adjacent page checks reject gaps and wrong offsets instead of skipping videos', () => {
  const sixty = makeVideos(60);
  assert.deepEqual(
    resolveAdjacentPage(-1, 60, { offset: 0, items: sixty }),
    { index: 59, offset: 0 },
  );
  assert.equal(
    resolveAdjacentPage(-1, 60, { offset: 1, items: sixty.slice(0, 58) }),
    null,
  );
  assert.equal(resolveAdjacentPage(-1, 60, { offset: 0, items: [] }), null);
  assert.deepEqual(
    resolveAdjacentPage(1, 60, { offset: 60, items: sixty.slice(0, 30) }),
    { index: 0, offset: 60 },
  );
  assert.equal(
    resolveAdjacentPage(1, 60, { offset: 61, items: sixty.slice(0, 30) }),
    null,
  );
  assert.equal(resolveAdjacentPage(1, 60, { offset: 60, items: [] }), null);
});

test('browse queue pages move directly and clamp to the folder edges', () => {
  assert.deepEqual(queuePageMove(0, 180, -1), { kind: 'none' });
  assert.deepEqual(queuePageMove(0, 180, 1), {
    kind: 'page',
    offset: 60,
    limit: 60,
  });
  assert.deepEqual(queuePageMove(60, 180, -1), {
    kind: 'page',
    offset: 0,
    limit: 60,
  });
  assert.deepEqual(queuePageMove(60, 180, 1), {
    kind: 'page',
    offset: 120,
    limit: 60,
  });
  assert.deepEqual(queuePageMove(120, 180, -1), {
    kind: 'page',
    offset: 60,
    limit: 60,
  });
  assert.deepEqual(queuePageMove(120, 180, 1), { kind: 'none' });
  assert.deepEqual(queuePageMove(60, 125, 1), {
    kind: 'page',
    offset: 120,
    limit: 60,
  });
  assert.deepEqual(queuePageMove(120, 125, 1), { kind: 'none' });
  assert.deepEqual(queuePageMove(0, 60, 1), { kind: 'none' });
  assert.deepEqual(queuePageMove(0, 0, 1), { kind: 'none' });
  assert.deepEqual(queuePageMove(75, 200, 1), {
    kind: 'page',
    offset: 120,
    limit: 60,
  });
});

test('browse queue ranges report ordinals, spans and page counts', () => {
  assert.deepEqual(queuePageRange(60, 60, 180), {
    offset: 60,
    start: 61,
    end: 120,
    total: 180,
    page: 2,
    pages: 3,
    hasPrevPage: true,
    hasNextPage: true,
  });
  assert.deepEqual(queuePageRange(120, 5, 125), {
    offset: 120,
    start: 121,
    end: 125,
    total: 125,
    page: 3,
    pages: 3,
    hasPrevPage: true,
    hasNextPage: false,
  });
  assert.deepEqual(queuePageRange(0, 60, 60), {
    offset: 0,
    start: 1,
    end: 60,
    total: 60,
    page: 1,
    pages: 1,
    hasPrevPage: false,
    hasNextPage: false,
  });
  assert.equal(queuePageRange(0, 0, 0), null);
});

test('browse page requests stay independent from playback adjacency', () => {
  assert.deepEqual(queuePageRequest('folder', 60, 180, 1), {
    parent: 'folder',
    offset: 120,
    limit: 60,
  });
  assert.deepEqual(adjacentQueueMove(0, 60, 60, 180, 1), {
    kind: 'in-window',
    index: 1,
  });
  assert.deepEqual(adjacentQueueMove(59, 60, 60, 180, 1), {
    kind: 'load-page',
    direction: 1,
    offset: 120,
    limit: 60,
  });
});

test('browse paging keeps the shared root path instead of rejecting it', () => {
  assert.equal(parentRel('root-clip.mp4'), '');
  assert.deepEqual(queuePageRequest(parentRel('root-clip.mp4'), 0, 180, 1), {
    parent: '',
    offset: 60,
    limit: 60,
  });
  assert.deepEqual(queuePageRequest('', 60, 180, -1), {
    parent: '',
    offset: 0,
    limit: 60,
  });
  assert.equal(queuePageRequest('', 0, 60, 1), null);
  assert.equal(queuePageRequest('', 180, 180, 1), null);
});

test('arrow seek shortcuts keep ±10s and add ±60s with Shift', () => {
  assert.equal(arrowSeekDelta('ArrowLeft', false), -10);
  assert.equal(arrowSeekDelta('ArrowRight', false), 10);
  assert.equal(arrowSeekDelta('ArrowLeft', true), -60);
  assert.equal(arrowSeekDelta('ArrowRight', true), 60);
  assert.equal(arrowSeekDelta('j', true), null);
  assert.equal(arrowSeekDelta('ArrowUp', true), null);
});

test('watch errors map permissions, missing files, networks and media failures', () => {
  assert.match(watchErrorMessage({ status: 401 }), /权限/);
  assert.match(watchErrorMessage({ status: 403 }), /权限/);
  assert.match(watchErrorMessage({ status: 404 }), /不存在/);
  assert.match(watchErrorMessage({ status: 0 }), /无法连接/);
  assert.match(watchErrorMessage({ code: 'network_error' }), /无法连接/);
  assert.match(watchErrorMessage({ status: 503 }), /暂时不可用/);
  assert.match(watchErrorMessage({ code: 'workspace_changed' }), /共享目录已变更/);
  assert.equal(watchErrorMessage(new Error('字幕中没有可显示的时间轴内容。')), '字幕中没有可显示的时间轴内容。');
  assert.equal(watchErrorMessage({}, '备用提示'), '备用提示');
  assert.match(mediaErrorMessage(2), /网络中断/);
  assert.match(mediaErrorMessage(3), /解码失败/);
  assert.match(mediaErrorMessage(4), /无法播放/);
  assert.match(mediaErrorMessage(undefined), /加载失败/);
  assert.equal(isAbortError({ name: 'AbortError' }), true);
  assert.equal(isAbortError(new Error('stop')), false);
});
