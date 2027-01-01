import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MEDIA_SCOPE_OPTIONS,
  MEDIA_SOURCE_LIMIT,
  MEDIA_SOURCE_POLL_RUNNING_OFFLINE_MS,
  MEDIA_SOURCE_POLL_RUNNING_ONLINE_MS,
  MEDIA_SOURCE_POLL_WATCH_OFFLINE_MS,
  MEDIA_SOURCE_POLL_WATCH_ONLINE_MS,
  applyMediaScopeChoice,
  buildMediaSourcePayload,
  describeMediaSourcePath,
  initialMediaSourceDraft,
  mediaScopeChoice,
  mediaScopeLabel,
  mediaSourcePathsOverlap,
  mediaSourcePollInterval,
  mediaSourcePrimaryStatus,
  normalizeMediaCategories,
  normalizeMediaSourceConfig,
  normalizeMediaSourcePath,
  validateMediaSourceAdd,
  validateMediaSourceDraft,
} from '../src/modules/media-sources/model.ts';
import {
  PLAYBACK_LEASE_RENEW_MS,
  createPlaybackSessionId,
  playbackLeaseRequest,
} from '../src/modules/media-sources/playbackLease.ts';
import {
  VIDEO_SCAN_LIST_REFRESH_MS,
  scanListRefreshDelay,
} from '../src/modules/videos/VideoShelfUtils.ts';
import { invalidation } from '../src/hooks/eventPolicy.ts';

const system = {
  shareRootName: '主空间',
  shareRoot: 'D:\\Share',
  remoteRoots: [
    { id: 'r1', name: '影视资料', path: 'E:\\Media' },
    { id: 'r2', name: '课程', path: 'F:\\Courses' },
  ],
};

test('media scope defaults to video-only and serializes the three UI choices', () => {
  const draft = initialMediaSourceDraft(undefined);
  assert.deepEqual(draft, {
    paths: [],
    mode: 'manual',
    mediaOnly: true,
    recursive: true,
    categories: ['video'],
  });
  assert.deepEqual(
    MEDIA_SCOPE_OPTIONS.map((option) => option.label),
    ['仅视频', '常用媒体', '所有文件'],
  );

  const withPath = { ...draft, paths: ['Movies'] };
  assert.deepEqual(buildMediaSourcePayload(withPath, system), {
    paths: ['Movies'],
    mode: 'manual',
    mediaOnly: true,
    recursive: true,
    categories: ['video'],
  });
  assert.deepEqual(
    buildMediaSourcePayload(applyMediaScopeChoice(withPath, 'media'), system),
    {
      paths: ['Movies'],
      mode: 'manual',
      mediaOnly: true,
      recursive: true,
      categories: [],
    },
  );
  assert.deepEqual(
    buildMediaSourcePayload(applyMediaScopeChoice(withPath, 'all-files'), system),
    {
      paths: ['Movies'],
      mode: 'manual',
      mediaOnly: false,
      recursive: true,
      categories: [],
    },
  );
  assert.equal(mediaScopeChoice(applyMediaScopeChoice(withPath, 'video-only')), 'video-only');
  assert.equal(mediaScopeChoice(applyMediaScopeChoice(withPath, 'media')), 'media');
  assert.equal(mediaScopeChoice(applyMediaScopeChoice(withPath, 'all-files')), 'all-files');
  assert.equal(mediaScopeLabel(withPath), '仅视频');

  assert.deepEqual(normalizeMediaCategories(['image', 'video', 'image']), ['video', 'image']);
  assert.throws(() => normalizeMediaCategories(['document']), /不支持的媒体类别/);
  assert.deepEqual(normalizeMediaSourceConfig({ categories: ['document'] }).categories, []);
  assert.match(
    validateMediaSourceDraft({ ...withPath, categories: ['document'] }) ?? '',
    /不支持的媒体类别/,
  );
});

test('source paths stay inside shared scopes and enforce limits, overlap and disk-root rules', () => {
  assert.equal(normalizeMediaSourcePath(''), '');
  assert.equal(normalizeMediaSourcePath(' Movies\\2026/ '), 'Movies/2026');
  assert.equal(normalizeMediaSourcePath('@root/r1/Media/'), '@root/r1/Media');

  for (const invalid of [
    '/etc',
    'C:/Media',
    'D:\\Media',
    '//server/share',
    '../secret',
    'Movies/../secret',
    '@locations',
    '@root',
    '.meridian-downloads/movie.mp4',
  ]) {
    assert.throws(() => normalizeMediaSourcePath(invalid), String(invalid));
  }

  assert.equal(mediaSourcePathsOverlap('', 'Movies'), true);
  assert.equal(mediaSourcePathsOverlap('Movies', 'Movies/Action'), true);
  assert.equal(mediaSourcePathsOverlap('Movie', 'Movies'), false);
  assert.equal(mediaSourcePathsOverlap('@root/r1/A', '@root/r1/A/B'), true);
  assert.equal(mediaSourcePathsOverlap('@root/r1/A', '@root/r2/A'), false);

  assert.equal(validateMediaSourceAdd('', [], system), null);
  assert.match(validateMediaSourceAdd('Movies', ['Movies'], system) ?? '', /已有来源/);
  assert.match(validateMediaSourceAdd('Movies/Action', ['Movies'], system) ?? '', /已有来源/);
  assert.equal(validateMediaSourceAdd('@root/r1/影视', [], system), null);

  const full = Array.from({ length: MEDIA_SOURCE_LIMIT }, (_, index) => `dir-${index}`);
  assert.match(validateMediaSourceAdd('extra', full, system) ?? '', /32/);

  const diskRoots = {
    shareRootName: '整盘',
    shareRoot: 'D:\\',
    remoteRoots: [{ id: 'disk', name: '其他盘', path: 'E:\\' }],
  };
  assert.match(validateMediaSourceAdd('', [], diskRoots) ?? '', /整盘/);
  assert.equal(validateMediaSourceAdd('Media', [], diskRoots), null);
  assert.match(validateMediaSourceAdd('@root/disk', [], diskRoots) ?? '', /整盘/);
  assert.equal(validateMediaSourceAdd('@root/disk/Media', [], diskRoots), null);

  assert.deepEqual(describeMediaSourcePath('@root/r1/影视', system), {
    scopeKind: 'remote',
    scopeLabel: '其他共享目录',
    scopeName: '影视资料',
    subpath: '影视',
    missingRoot: false,
  });
  assert.equal(describeMediaSourcePath('@root/missing/子目录', system).missingRoot, true);
});

test('primary status shows unsaved after adding a source instead of unconfigured', () => {
  const base = {
    scanning: false,
    paused: false,
    playbackPaused: false,
    hasUnsavedChanges: false,
    configured: false,
    indexEnabled: false,
  };
  assert.equal(mediaSourcePrimaryStatus(base).label, '尚未配置');
  assert.equal(
    mediaSourcePrimaryStatus({ ...base, hasUnsavedChanges: true }).label,
    '未保存',
  );
  assert.equal(
    mediaSourcePrimaryStatus({ ...base, configured: true }).label,
    '已停用',
  );
  assert.equal(
    mediaSourcePrimaryStatus({ ...base, configured: true, indexEnabled: true }).label,
    '已就绪',
  );
  assert.equal(
    mediaSourcePrimaryStatus({ ...base, scanning: true }).label,
    '扫描中',
  );
  assert.equal(
    mediaSourcePrimaryStatus({ ...base, paused: true }).label,
    '已暂停',
  );
});

test('lightweight status polling is local-only and scan list refresh stays throttled', async () => {
  assert.equal(MEDIA_SOURCE_POLL_RUNNING_ONLINE_MS, 1_500);
  assert.equal(MEDIA_SOURCE_POLL_RUNNING_OFFLINE_MS, 2_000);
  assert.equal(MEDIA_SOURCE_POLL_WATCH_ONLINE_MS, 15_000);
  assert.equal(MEDIA_SOURCE_POLL_WATCH_OFFLINE_MS, 30_000);
  assert.equal(
    mediaSourcePollInterval({ scan: { running: true }, watching: false }, true, true),
    1_500,
  );
  assert.equal(
    mediaSourcePollInterval({ scan: { running: true }, watching: false }, false, true),
    2_000,
  );
  assert.equal(
    mediaSourcePollInterval({ scan: { running: false }, watching: true }, true, true),
    15_000,
  );
  assert.equal(
    mediaSourcePollInterval(
      { scan: { running: false }, watching: false, config: { mode: 'watch' } },
      true,
      true,
    ),
    15_000,
  );
  assert.equal(
    mediaSourcePollInterval({ scan: { running: false }, watching: true }, false, false),
    false,
  );
  assert.equal(
    mediaSourcePollInterval({ scan: { running: false }, watching: false }, true, true),
    false,
  );

  assert.equal(VIDEO_SCAN_LIST_REFRESH_MS, 10_000);
  assert.equal(
    scanListRefreshDelay({ active: false, running: true, needsRefresh: true, elapsedMs: 0 }),
    null,
  );
  assert.equal(
    scanListRefreshDelay({ active: true, running: true, needsRefresh: false, elapsedMs: 0 }),
    null,
  );
  assert.equal(
    scanListRefreshDelay({ active: true, running: true, needsRefresh: true, elapsedMs: 4_000 }),
    6_000,
  );
  assert.equal(
    scanListRefreshDelay({ active: true, running: false, needsRefresh: true, elapsedMs: 1_000 }),
    0,
  );
  assert.equal(
    scanListRefreshDelay({ active: true, running: true, needsRefresh: true, elapsedMs: 20_000 }),
    0,
  );

  const [statusHook, shelves, libraryScan, libraryPage, appShell] = await Promise.all([
    readFile(new URL('../src/modules/media-sources/useMediaSources.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/videos/VideoShelfData.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/media-vault/library/useLibraryScan.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/media-vault/library/LibraryPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/platform/shell/AppShell.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(statusHook, /localAccess = false/);
  assert.match(statusHook, /const allowed = enabled && localAccess/);
  assert.match(statusHook, /enabled: allowed/);
  assert.match(shelves, /localAccess:\s*system\.localAccess === true/);
  assert.match(shelves, /system\.localAccess === true \? scanStatusQuery\.data\?\.scan : undefined/);
  assert.match(shelves, /videosQuery\.data\?\.scan/);
  assert.match(shelves, /scanListRefreshDelay/);
  assert.doesNotMatch(shelves, /refetchInterval:\s*\(/);
  assert.match(libraryScan, /localAccess = false/);
  assert.match(libraryScan, /if \(localAccess\)/);
  assert.doesNotMatch(libraryPage, /90_000/);
  assert.match(libraryPage, /enabled:\s*pageActive/);
  assert.match(appShell, /useServerEvents\(!inactive\)/);

  const libraryFilter = invalidation('library', ['library']);
  assert.equal(libraryFilter.predicate({ queryKey: ['library', 'videos', 'ws', '', 0] }), false);
  assert.equal(libraryFilter.predicate({ queryKey: ['library', 'overview'] }), true);
  assert.equal(libraryFilter.predicate({ queryKey: ['library', 'list'] }), true);
});

test('playback lease uses a random session, renews every 15 seconds and stops safely', async () => {
  assert.equal(PLAYBACK_LEASE_RENEW_MS, 15_000);
  const ids = new Set(Array.from({ length: 32 }, () => createPlaybackSessionId()));
  assert.equal(ids.size, 32);
  for (const id of ids) {
    assert.match(
      id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
  const session = createPlaybackSessionId();
  assert.deepEqual(playbackLeaseRequest('playing', session), {
    action: 'playing',
    session,
  });
  assert.deepEqual(playbackLeaseRequest('stopped', session), {
    action: 'stopped',
    session,
  });

  const [lease, watch, api] = await Promise.all([
    readFile(new URL('../src/modules/media-sources/usePlaybackLease.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/videos/WatchPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8'),
  ]);
  assert.match(lease, /if \(!enabled \|\| !localAccess \|\| !playing\) return/);
  assert.match(lease, /PLAYBACK_LEASE_RENEW_MS/);
  assert.match(lease, /sendLease\('stopped', session\)/);
  assert.match(lease, /\.catch\(\(\) => undefined\)/);
  assert.equal((watch.match(/usePlaybackLease\(/g) ?? []).length, 2);
  assert.match(watch, /localAccess: system\.localAccess === true/);
  assert.match(api, /const mediaSourcesApi = __VIDEOS__ \|\| __LIBRARY__/);
  assert.match(api, /keepalive: true/);
});

test('media source panel is split, compact, paginated and never auto-confirms maintenance', async () => {
  const paths = {
    section: '../src/pages/settings/MediaSourcesSection.tsx',
    manager: '../src/modules/media-sources/MediaSourceManager.tsx',
    sources: '../src/modules/media-sources/SourceListPanel.tsx',
    collection: '../src/modules/media-sources/CollectionSettingsPanel.tsx',
    scan: '../src/modules/media-sources/ScanControls.tsx',
    maintenance: '../src/modules/media-sources/MaintenancePanel.tsx',
    confirm: '../src/modules/media-sources/MaintenanceConfirm.tsx',
    dialog: '../src/modules/media-sources/SourceDirectoryDialog.tsx',
  };
  const files = Object.fromEntries(
    await Promise.all(
      Object.entries(paths).map(async ([key, path]) => [
        key,
        await readFile(new URL(path, import.meta.url), 'utf8'),
      ]),
    ),
  );

  assert.match(files.section, /id="media-sources"/);
  assert.match(files.manager, /lg:grid-cols-2/);
  assert.match(files.manager, /grid w-full grid-cols-2 gap-2/);
  assert.match(files.manager, /添加媒体文件夹后，可按需扫描。已有索引会保留。/);
  assert.match(files.manager, /已停止自动索引。已有记录可在下方清除。/);
  assert.match(files.manager, /待重新扫描/);
  assert.match(files.manager, /保存配置/);
  assert.match(files.manager, /保存并扫描/);
  assert.match(files.manager, /SourceListPanel/);
  assert.match(files.manager, /ScanControls/);
  assert.match(files.manager, /CollectionSettingsPanel/);
  assert.match(files.manager, /MaintenancePanel/);

  assert.match(files.sources, /添加来源/);
  assert.match(files.sources, /min-h-10/);
  assert.match(files.collection, /role="radiogroup"/);
  assert.match(files.collection, /mediaScopeChoice/);
  assert.match(files.scan, /立即扫描/);
  assert.match(files.scan, /暂停扫描/);
  assert.match(files.scan, /继续扫描/);
  assert.match(files.scan, /取消扫描/);

  assert.match(files.maintenance, /清除当前索引/);
  assert.match(files.maintenance, /压缩整个库/);
  assert.doesNotMatch(files.maintenance, /useEffect\(/);
  assert.match(files.confirm, /确认清除当前索引/);
  assert.match(files.confirm, /确认压缩整个库/);

  assert.match(files.dialog, /const PAGE_SIZE = 100/);
  assert.match(files.dialog, /offset/);
  assert.match(files.dialog, /limit: PAGE_SIZE/);
  assert.match(files.dialog, /sort: 'name-asc'/);
  assert.match(files.dialog, /entries\.every\(\(entry\) => entry\.isDir\)/);
  assert.match(files.dialog, /setOffset\(0\)/);
  assert.doesNotMatch(files.dialog, /limit: 200/);
  assert.doesNotMatch(files.dialog, /相对主共享空间|这里选择文件夹|媒体类型在上一个面板/);

  for (const source of Object.values(files)) {
    assert.doesNotMatch(source, /text-\[(?:10|11)px\]/);
  }
});

test('local-only media settings stay hidden from LAN shortcuts and command palette', async () => {
  Object.assign(globalThis, {
    __DOWNLOADS__: true,
    __LIBRARY__: true,
    __CLIPBOARD__: true,
    __BOOKS__: true,
    __VIDEOS__: true,
    __VISION__: false,
  });
  const registry = await import('../src/platform/registry.ts?media-sources=enabled');
  const section = registry.SETTINGS_SECTIONS.find((item) => item.id === 'media-sources');
  assert.equal(section?.localOnly, true);
  assert.equal(registry.settingsSectionsFor(true).some((item) => item.id === 'media-sources'), true);
  assert.equal(registry.settingsSectionsFor(false).some((item) => item.id === 'media-sources'), false);

  const [settings, palette, videos, libraryPage, toolbar, shelfStatus] = await Promise.all([
    readFile(new URL('../src/pages/settings/SettingsPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/platform/shell/CommandPalette.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/videos/VideosPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/media-vault/library/LibraryPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/videos/VideoShelfToolbar.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/videos/VideoShelfStatus.tsx', import.meta.url), 'utf8'),
  ]);
  assert.match(settings, /const MediaSourcesSection = __VIDEOS__ \|\| __LIBRARY__/);
  assert.match(settings, /settingsSectionsFor\(system\.localAccess === true\)/);
  assert.match(settings, /system\.localAccess === true && active === 'media-sources'/);
  assert.match(palette, /settingsSectionsFor\(system\.localAccess === true\)/);
  assert.match(videos, /showSourceSettings=\{system\.localAccess === true\}/);
  assert.match(libraryPage, /system\.localAccess === true/);
  assert.match(libraryPage, /\/settings#media-sources/);
  assert.match(toolbar, /\/settings#media-sources/);
  assert.match(shelfStatus, /\/settings#media-sources/);
});

test('frontend API contract keeps strict unions and conditional media endpoints', async () => {
  const [types, api, matrix] = await Promise.all([
    readFile(new URL('../src/lib/types.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/lib/api.ts', import.meta.url), 'utf8'),
    readFile(new URL('./package-matrix.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(types, /export type MediaSourceMode = 'manual' \| 'watch';/);
  assert.match(types, /export type MediaIndexAction =\s*\| 'scan'[\s\S]*\| 'stopped';/);
  assert.doesNotMatch(types, /MediaSourceMode = 'manual' \| 'watch' \| string/);
  assert.match(types, /categories\?: string\[\];/);
  assert.match(types, /watchError: string \| null;/);
  assert.match(types, /playbackPaused: boolean;/);
  assert.match(types, /indexedFiles: number;/);
  assert.match(types, /reclaimableBytes: number;/);
  assert.match(api, /const mediaSourcesApi = __VIDEOS__ \|\| __LIBRARY__/);
  assert.match(api, /request<MediaSourceStatus>\('\/api\/media\/sources', \{ method: 'PUT', body: config \}\)/);
  assert.match(api, /request<MediaSourceStatus>\('\/api\/media\/index'/);
  assert.match(matrix, /enabled\.includes\('library'\) \|\| enabled\.includes\('videos'\)/);
  assert.match(matrix, /'\/api\/media\/sources', '\/api\/media\/index'/);
});
