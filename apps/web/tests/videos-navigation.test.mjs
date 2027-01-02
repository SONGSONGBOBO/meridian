import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LOCAL_VIDEO_FILES,
  MAX_LOCAL_VIDEO_SESSIONS,
  backgroundForVideoOpen,
  buildVideoWatchState,
  filterLocalVideoFiles,
  getLocalVideos,
  isVideoPath,
  isWatchBackgroundLocation,
  normalizeVideoQueue,
  registerLocalVideoFiles,
  releaseLocalVideos,
  videoItemFromFileEntry,
  watchLocalUrl,
  watchPathUrl,
} from '../src/modules/videos/navigationState.ts';
import { mobileNavigation } from '../src/platform/mobileNavigation.ts';

test('desktop navigation keeps music independent of videos and live TV', async () => {
  Object.assign(globalThis, {
    __DOWNLOADS__: true,
    __LIBRARY__: true,
    __CLIPBOARD__: true,
    __BOOKS__: true,
    __VIDEOS__: true,
    __MUSIC__: true,
    __VISION__: false,
  });
  const enabled = await import('../src/platform/registry.ts?video=enabled');
  assert.deepEqual(
    enabled.MEDIA_VAULT_MODULE.navItems.map((item) => item.id),
    ['files', 'videos', 'live', 'music', 'downloads', 'library', 'books', 'clipboard'],
  );
  assert.equal(enabled.findNavItem('/videos').id, 'videos');
  assert.equal(enabled.findNavItem('/videos').to, '/videos');
  assert.equal(enabled.isNavActive(enabled.findNavItem('/videos'), '/videos'), true);
  assert.equal(enabled.findNavItem('/music').id, 'music');
  assert.equal(enabled.findNavItem('/live').id, 'live');
  const dock = mobileNavigation(enabled.MEDIA_VAULT_MODULE.navItems);
  assert.deepEqual(dock.visible.map(item => item.id), ['files', 'videos', 'downloads', 'clipboard']);
  assert.ok(dock.more.some(item => item.id === 'music'));

  globalThis.__VIDEOS__ = false;
  const musicOnly = await import('../src/platform/registry.ts?onlyMusic');
  assert.equal(musicOnly.findNavItem('/music').id, 'music');
  assert.ok(!musicOnly.MEDIA_VAULT_MODULE.navItems.some(item => ['videos', 'live'].includes(item.id)));
  globalThis.__MUSIC__ = false;
  const disabled = await import('../src/platform/registry.ts?video=disabled');
  assert.deepEqual(
    disabled.MEDIA_VAULT_MODULE.navItems.map((item) => item.id),
    ['files', 'downloads', 'library', 'books', 'clipboard'],
  );
  assert.equal(disabled.MEDIA_VAULT_MODULE.navItems.some((item) => item.to === '/videos'), false);
});

test('mobile dock keeps files, videos, downloads, clipboard and collects the rest', () => {
  const tools = ['files', 'videos', 'downloads', 'library', 'books', 'clipboard', 'groups', 'settings']
    .map((id) => ({ id }));
  const all = mobileNavigation(tools);
  assert.deepEqual(
    all.visible.map((item) => item.id),
    ['files', 'videos', 'downloads', 'clipboard'],
  );
  assert.deepEqual(
    all.more.map((item) => item.id),
    ['library', 'books', 'groups', 'settings'],
  );

  const restricted = mobileNavigation(tools, { downloads: false, clipboard: false });
  assert.deepEqual(
    restricted.visible.map((item) => item.id),
    ['files', 'videos', 'library', 'books'],
  );
  assert.deepEqual(
    restricted.more.map((item) => item.id),
    ['groups', 'settings'],
  );

  const withoutVideos = tools.filter((item) => item.id !== 'videos');
  assert.deepEqual(
    mobileNavigation(withoutVideos).visible.map((item) => item.id),
    ['files', 'downloads', 'library', 'clipboard'],
  );
});

test('watch state keeps the original location and refuses nested watch backgrounds', () => {
  const origin = {
    pathname: '/library',
    search: '?category=video',
    hash: '',
    state: { libraryPreviewFromList: true },
    key: 'origin-key',
  };
  const item = {
    path: ' 文件夹 / 片段 #1 & 片尾 .mp4',
    title: '片段',
    size: 2048,
    modifiedAt: 1_700_000_000_000,
    duration: 95,
  };
  assert.equal(isWatchBackgroundLocation(origin), true);
  assert.equal(isWatchBackgroundLocation({ ...origin, pathname: '/watch' }), false);
  assert.equal(
    isWatchBackgroundLocation({ pathname: '/', search: '', hash: '' }),
    false,
  );
  assert.equal(backgroundForVideoOpen(origin), origin);

  const state = buildVideoWatchState(origin, item, { fromStart: true });
  assert.equal(state.background, origin);
  assert.equal(state.item, item);
  assert.equal(state.fromStart, true);
  assert.equal(state.queue, undefined);

  const watch = {
    pathname: '/watch',
    search: `?path=${encodeURIComponent(item.path)}`,
    hash: '',
    state: { background: origin },
    key: 'watch-key',
  };
  assert.equal(backgroundForVideoOpen(watch), origin);
  assert.equal(
    backgroundForVideoOpen({ ...watch, state: {} }),
    undefined,
  );
  const nestedOrigin = { ...origin, state: { ...origin.state, background: origin } };
  const cleaned = backgroundForVideoOpen(nestedOrigin);
  assert.ok(cleaned);
  assert.equal(cleaned.state.background, undefined);
  assert.equal(cleaned.pathname, origin.pathname);
});

test('shared paths are preserved byte-for-byte through state and URLs', () => {
  const item = { path: ' 目录 / a & b #2 .mp4', title: 'a & b' };
  const url = watchPathUrl(item.path);
  const parsed = new URL(url, 'http://meridian.local');
  assert.equal(parsed.pathname, '/watch');
  assert.equal(parsed.searchParams.get('path'), item.path);
  assert.equal(isVideoPath(item.path), true);
  assert.equal(isVideoPath('notes.txt'), false);
  assert.equal(watchLocalUrl(0), '/watch?local=0');
  assert.equal(watchLocalUrl(-1), '/watch?local=0');

  const entry = videoItemFromFileEntry({
    path: ' 目录 / clip name.MP4 ',
    name: 'clip name.MP4',
    size: 12,
    modifiedAt: 34,
    kind: 'video',
    video: null,
  });
  assert.ok(entry);
  assert.equal(entry.path, ' 目录 / clip name.MP4 ');
  assert.equal(entry.size, 12);
  assert.equal(entry.modifiedAt, 34);
});

test('explicit queues keep order, deduplicate by exact path and include the current item', () => {
  const current = { path: 'dir/main.mp4', title: 'main' };
  const other = { path: 'dir/other .mp4', title: 'other' };
  const duplicate = { path: 'dir/other .mp4', title: 'duplicate' };
  assert.equal(normalizeVideoQueue(current, undefined), undefined);
  assert.equal(normalizeVideoQueue(current, []), undefined);
  assert.deepEqual(normalizeVideoQueue(current, [other, duplicate, current]), [
    other,
    current,
  ]);
  assert.deepEqual(normalizeVideoQueue(current, [other]), [current, other]);
});

test('local video sessions are memory-only, bounded and release individually', () => {
  const video = new File(['video'], 'clip.mp4', { type: 'video/mp4' });
  const mimeOnly = new File(['webm'], 'clip.bin', { type: 'video/webm' });
  const text = new File(['text'], 'notes.txt', { type: 'text/plain' });
  const filtered = filterLocalVideoFiles([video, text, mimeOnly]);
  assert.deepEqual(filtered.files, [video, mimeOnly]);
  assert.equal(filtered.truncated, false);

  const many = Array.from(
    { length: MAX_LOCAL_VIDEO_FILES + 2 },
    (_, index) => new File(['x'], `clip-${index}.mp4`, { type: 'video/mp4' }),
  );
  const capped = filterLocalVideoFiles(many);
  assert.equal(capped.files.length, MAX_LOCAL_VIDEO_FILES);
  assert.equal(capped.truncated, true);

  const id = registerLocalVideoFiles([video, text]);
  assert.ok(id);
  assert.deepEqual(getLocalVideos(id), [video]);
  releaseLocalVideos(id);
  assert.deepEqual(getLocalVideos(id), []);
  assert.deepEqual(getLocalVideos('missing'), []);

  const ids = [];
  for (let index = 0; index < MAX_LOCAL_VIDEO_SESSIONS; index += 1) {
    ids.push(registerLocalVideoFiles([
      new File(['x'], `session-${index}.mp4`, { type: 'video/mp4' }),
    ]));
  }
  assert.equal(getLocalVideos(ids[0]).length, 1);
  const extra = registerLocalVideoFiles([
    new File(['x'], 'session-extra.mp4', { type: 'video/mp4' }),
  ]);
  assert.equal(getLocalVideos(ids[0]).length, 1);
  assert.equal(getLocalVideos(ids[1]).length, 0);
  assert.equal(getLocalVideos(extra).length, 1);
  for (const sessionId of [...ids, extra]) {
    if (sessionId) releaseLocalVideos(sessionId);
  }
});
