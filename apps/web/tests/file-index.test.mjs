import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  FILE_INDEX_KIND_LABELS,
  buildFileIndexCommand,
  canClearFileIndex,
  describeFileIndexLocation,
  describeFileIndexTarget,
  fileIndexControlCommand,
  fileIndexPollInterval,
  fileIndexSettingsPath,
  fileIndexStatusBadge,
  normalizeFileIndexKinds,
  initialFileIndexBuildOptions,
  normalizeFileIndexPath,
  readFileIndexDeepLink,
  toggleFileIndexKind,
} from '../src/modules/file-index/model.ts';
import {
  EVERYTHING_SETUP_HINT,
  fileSearchEngineStorageKey,
  normalizeFileSearchEngine,
  readFileSearchEngine,
  resolveEffectiveSearchEngine,
  writeFileSearchEngine,
} from '../src/modules/file-search/engine.ts';
import { fileSearchQuery } from '../src/lib/fileSearch.ts';
import {
  fileSearchStatusText,
  searchCompactScope,
  searchNoticeText,
  searchScopeLabel,
} from '../src/modules/file-search/presentation.ts';
import {
  indexedVideoSearchParams,
  videosFromIndexedEntries,
} from '../src/modules/videos/indexedSearch.ts';

const normalSystem = {
  shareRootName: '主空间',
  shareRoot: 'D:\\Share',
  remoteRoots: [
    { id: 'media', name: '影片', path: 'E:\\Media' },
    { id: 'disk', name: '整盘', path: 'F:\\' },
  ],
};

const baseStatus = {
  ready: false,
  path: '',
  persistent: false,
  running: false,
  paused: false,
  playbackPaused: false,
  visited: 0,
  files: 0,
  directories: 0,
  memoryBytes: 0,
  diskBytes: 0,
  builtAt: null,
  dirty: false,
  watching: false,
  watchSupported: true,
  skipped: 0,
  error: null,
  everythingCompiled: true,
  everythingAvailable: false,
  kinds: [],
};

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

function fileEntry(path, extra = {}) {
  return {
    name: path.split('/').pop(),
    path,
    isDir: false,
    size: 100,
    modifiedAt: 1000,
    kind: 'video',
    extension: 'mp4',
    tags: [],
    video: null,
    ...extra,
  };
}

test('index paths and volume confirmation recognize real roots without mislabeling shared folders', () => {
  assert.equal(normalizeFileIndexPath(''), '');
  assert.equal(normalizeFileIndexPath(' Movies\\2026/ '), 'Movies/2026');
  assert.equal(normalizeFileIndexPath('@root/media/影视/'), '@root/media/影视');
  assert.equal(normalizeFileIndexPath('e:\\Movies'), 'E:/Movies');
  assert.equal(normalizeFileIndexPath('e:\\'), 'E:/');
  for (const invalid of [
    '@locations',
    '@locations/',
    '@root',
    '@root/bad id/x',
    '@bad/x',
    'C:',
    '../secret',
    'Movies/../secret',
    '.meridian-downloads/a',
  ]) {
    assert.throws(() => normalizeFileIndexPath(invalid), String(invalid));
  }

  const sharedRoot = describeFileIndexTarget('', normalSystem);
  assert.equal(sharedRoot.path, '');
  assert.equal(sharedRoot.physicalPath, 'D:\\Share');
  assert.equal(sharedRoot.label, '主空间');
  assert.equal(sharedRoot.confirmation, 'none');
  assert.equal(sharedRoot.watchAllowed, true);

  const regular = describeFileIndexTarget('E:/Users/me', normalSystem);
  assert.equal(regular.kind, 'local-dir');
  assert.equal(regular.confirmation, 'none');
  assert.equal(regular.watchAllowed, true);

  const driveRoot = describeFileIndexTarget('E:/', normalSystem);
  assert.equal(driveRoot.confirmation, 'volume');
  assert.equal(driveRoot.watchAllowed, false);

  assert.equal(describeFileIndexTarget('/', normalSystem).confirmation, 'volume');
  assert.equal(describeFileIndexTarget('@root/media', normalSystem).confirmation, 'none');
  assert.equal(describeFileIndexTarget('@root/media/子目录', normalSystem).confirmation, 'none');
  assert.equal(describeFileIndexTarget('@root/disk', normalSystem).confirmation, 'volume');
  assert.equal(describeFileIndexTarget('@root/disk', normalSystem).watchAllowed, false);

  const volumePrimary = {
    shareRootName: 'D:',
    shareRoot: 'D:\\',
    remoteRoots: [],
  };
  const primaryVolume = describeFileIndexTarget('', volumePrimary);
  assert.equal(primaryVolume.confirmation, 'volume');
  assert.equal(primaryVolume.watchAllowed, false);

  assert.deepEqual(describeFileIndexLocation('', normalSystem), {
    label: '主空间',
    detail: 'D:\\Share',
    available: true,
  });
  assert.equal(describeFileIndexLocation('@root/missing', normalSystem).available, false);
});

test('commands keep temporary defaults, inherit rebuild options and gate clear by real state', () => {
  assert.deepEqual(initialFileIndexBuildOptions(null), {
    persistent: false,
    watch: false,
    kinds: [],
  });
  assert.deepEqual(
    initialFileIndexBuildOptions({
      ready: false,
      persistent: true,
      watching: true,
      watchSupported: true,
      kinds: ['video'],
    }),
    { persistent: false, watch: false, kinds: [] },
  );
  assert.deepEqual(
    initialFileIndexBuildOptions({
      ready: true,
      persistent: true,
      watching: true,
      watchSupported: true,
      kinds: ['image', 'video', 'image'],
    }),
    { persistent: true, watch: true, kinds: ['video', 'image'] },
  );
  assert.deepEqual(
    initialFileIndexBuildOptions({
      ready: true,
      persistent: true,
      watching: true,
      watchSupported: false,
      kinds: [],
    }),
    { persistent: true, watch: false, kinds: [] },
  );
  assert.deepEqual(normalizeFileIndexKinds(undefined), []);
  assert.deepEqual(Object.values(FILE_INDEX_KIND_LABELS), ['视频', '音频', '图片', '文档']);
  assert.deepEqual(
    normalizeFileIndexKinds(['document', 'bad', 'video', 'document']),
    ['video', 'document'],
  );
  assert.deepEqual(toggleFileIndexKind([], 'video'), ['video']);
  assert.deepEqual(toggleFileIndexKind(['video'], 'audio'), ['video', 'audio']);
  assert.deepEqual(toggleFileIndexKind(['video', 'audio'], 'video'), ['audio']);
  assert.deepEqual(toggleFileIndexKind(['audio'], 'audio'), []);

  assert.equal(
    canClearFileIndex({ ready: false, persistent: false, diskBytes: 0, error: null }),
    false,
  );
  assert.equal(
    canClearFileIndex({ ready: true, persistent: false, diskBytes: 0, error: null }),
    true,
  );
  assert.equal(
    canClearFileIndex({ ready: false, persistent: false, diskBytes: 12, error: null }),
    true,
  );
  assert.equal(
    canClearFileIndex({ ready: false, persistent: false, diskBytes: 0, error: 'broken' }),
    true,
  );

  const normalTarget = describeFileIndexTarget('', normalSystem);
  assert.deepEqual(
    buildFileIndexCommand({
      target: normalTarget,
      persistent: false,
      watch: true,
      confirmed: true,
      kinds: ['audio', 'video'],
    }),
    {
      action: 'build',
      path: '',
      persistent: false,
      watch: false,
      confirmVolume: false,
      kinds: ['video', 'audio'],
    },
  );

  const volumeTarget = describeFileIndexTarget('E:/', normalSystem);
  assert.throws(
    () =>
      buildFileIndexCommand({
        target: volumeTarget,
        persistent: true,
        watch: true,
        confirmed: false,
      }),
    /确认/,
  );
  assert.deepEqual(
    buildFileIndexCommand({
      target: volumeTarget,
      persistent: true,
      watch: true,
      confirmed: true,
      kinds: ['image'],
    }),
    {
      action: 'build',
      path: 'E:/',
      persistent: true,
      watch: false,
      confirmVolume: true,
      kinds: ['image'],
    },
  );

  for (const action of ['pause', 'resume', 'cancel', 'clear']) {
    assert.deepEqual(fileIndexControlCommand(action), {
      action,
      path: '',
      persistent: false,
      watch: false,
      confirmVolume: false,
      kinds: [],
    });
  }

  assert.equal(fileIndexPollInterval({ running: true, watching: false }), 1000);
  assert.equal(fileIndexPollInterval({ running: false, watching: true }), 15000);
  assert.equal(fileIndexPollInterval({ running: false, watching: false }), false);

  assert.equal(fileIndexStatusBadge(baseStatus).label, '尚未建立');
  assert.equal(
    fileIndexStatusBadge({ ...baseStatus, ready: true, watching: true }).label,
    '可用 · 监听中',
  );
  assert.equal(
    fileIndexStatusBadge({ ...baseStatus, ready: true, dirty: true }).label,
    '有变化',
  );
  assert.equal(
    fileIndexStatusBadge({
      ...baseStatus,
      running: true,
      paused: true,
      playbackPaused: true,
    }).label,
    '播放时已暂停',
  );

  assert.equal(fileIndexSettingsPath('Movies/2026'), '/settings?indexPath=Movies%2F2026#file-index');
  assert.equal(fileIndexSettingsPath(''), '/settings?indexPath=#file-index');
  assert.deepEqual(readFileIndexDeepLink('?indexPath='), { present: true, raw: '' });
  assert.deepEqual(readFileIndexDeepLink('?foo=1'), { present: false, raw: null });
});

test('file search query preserves empty q and the exact engine, kind and scope parameters', () => {
  assert.equal(
    fileSearchQuery({ engine: 'index', kind: 'video', global: true, q: '' }),
    '?engine=index&kind=video&global=true&q=',
  );
  assert.equal(
    fileSearchQuery({ engine: 'index', kind: 'video', global: true, q: '', limit: 24 }),
    '?engine=index&kind=video&global=true&q=&limit=24',
  );
  assert.equal(
    fileSearchQuery({ q: 'clip', limit: 8, global: true }),
    '?global=true&q=clip&limit=8',
  );
  assert.equal(
    fileSearchQuery({ q: 'clip', engine: 'directory', limit: 8 }),
    '?engine=directory&q=clip&limit=8',
  );
  assert.equal(
    fileSearchQuery({ path: 'Movies/2026', q: 'a b', limit: 200 }),
    '?path=Movies%2F2026&q=a+b&limit=200',
  );
  assert.equal(
    fileSearchQuery({ q: 'x', engine: 'everything', global: true, refresh: true }),
    '?engine=everything&global=true&q=x&refresh=true',
  );
  assert.equal(fileSearchQuery({ q: 'x', engine: 'auto' }), '?q=x');
});

test('engine preference uses stable capability identity and Everything is never implicit', () => {
  const key = fileSearchEngineStorageKey({ serverId: 'server-a', rootId: 'root-a' });
  assert.equal(key, 'meridian.file-search.engine.v2:server-a:root-a');
  assert.equal(key.includes('D:'), false);
  assert.equal(key.includes('token'), false);
  assert.notEqual(key, fileSearchEngineStorageKey({ serverId: 'server-a', rootId: 'root-b' }));
  assert.equal(fileSearchEngineStorageKey(null), null);
  assert.equal(fileSearchEngineStorageKey({ serverId: '', rootId: 'root' }), null);
  assert.equal(normalizeFileSearchEngine('garbage'), 'auto');

  const storage = memoryStorage();
  assert.equal(readFileSearchEngine(key, storage), 'auto');
  writeFileSearchEngine(key, 'index', storage);
  assert.equal(readFileSearchEngine(key, storage), 'index');
  storage.setItem(key, 'bad-value');
  assert.equal(readFileSearchEngine(key, storage), 'auto');

  assert.equal(
    resolveEffectiveSearchEngine({
      configured: 'everything',
      localAccess: false,
      status: null,
    }).engine,
    'auto',
  );
  assert.equal(
    resolveEffectiveSearchEngine({ configured: 'auto', localAccess: true }).engine,
    'auto',
  );
  assert.equal(
    resolveEffectiveSearchEngine({ configured: 'index', localAccess: true }).engine,
    'index',
  );
  const pending = resolveEffectiveSearchEngine({
    configured: 'everything',
    localAccess: true,
    statusPending: true,
  });
  assert.equal(pending.engine, null);
  assert.equal(pending.checking, true);

  const notCompiled = resolveEffectiveSearchEngine({
    configured: 'everything',
    localAccess: true,
    status: { ...baseStatus, everythingCompiled: false },
  });
  assert.equal(notCompiled.engine, 'auto');
  assert.equal(notCompiled.notice, null);

  const unavailable = resolveEffectiveSearchEngine({
    configured: 'everything',
    localAccess: true,
    status: {
      ...baseStatus,
      everythingCompiled: true,
      everythingAvailable: false,
    },
  });
  assert.equal(unavailable.engine, null);
  assert.match(unavailable.notice ?? '', /MERIDIAN_EVERYTHING_DLL/);
  assert.match(unavailable.notice ?? '', /官方非 Lite/);
  assert.equal(EVERYTHING_SETUP_HINT.includes('MERIDIAN_EVERYTHING_DLL'), true);

  const ready = resolveEffectiveSearchEngine({
    configured: 'everything',
    localAccess: true,
    status: {
      ...baseStatus,
      everythingCompiled: true,
      everythingAvailable: true,
    },
  });
  assert.equal(ready.engine, 'everything');
  assert.equal(ready.notice, null);

  assert.match(
    searchNoticeText('索引不可用', 'everything', 'none') ?? '',
    /MERIDIAN_EVERYTHING_DLL/,
  );
  assert.equal(searchNoticeText('目录范围有限', 'auto', 'directory'), '目录范围有限');
});

test('search scope labels explain auto, directory, index and Everything scopes', () => {
  assert.equal(
    searchScopeLabel({ engine: 'auto', global: true, system: normalSystem }),
    '主共享根：主空间（D:\\Share）',
  );
  assert.equal(
    searchScopeLabel({ engine: 'directory', global: true, system: normalSystem }),
    '主共享根（有界搜索）',
  );
  assert.equal(
    searchScopeLabel({
      engine: 'index',
      global: true,
      responsePath: 'Movies',
      system: normalSystem,
    }),
    '当前索引：主空间 / Movies（D:/Share/Movies）',
  );
  assert.equal(
    searchScopeLabel({
      engine: 'directory',
      path: 'Movies',
      global: false,
      system: normalSystem,
    }),
    '当前路径：主空间 / Movies（D:/Share/Movies）',
  );
  assert.deepEqual(
    searchCompactScope({
      engine: 'index',
      global: true,
      responsePath: 'Movies',
      system: normalSystem,
    }),
    {
      source: '文件索引',
      scope: '主空间 / Movies',
      title: '主空间 / Movies（D:/Share/Movies）',
    },
  );
  assert.deepEqual(
    searchCompactScope({
      engine: 'directory',
      global: true,
      system: normalSystem,
    }),
    {
      source: '目录搜索',
      scope: '主共享根',
      title: '主共享根（有界搜索）',
    },
  );
  assert.deepEqual(
    searchCompactScope({ engine: 'none', system: normalSystem }),
    { source: '未执行搜索', scope: '', title: '未执行搜索' },
  );
  assert.equal(
    fileSearchStatusText({
      checking: false,
      blocked: true,
      error: false,
      fetching: false,
      pageVisible: true,
      response: undefined,
    }),
    '未执行搜索',
  );
  assert.equal(
    fileSearchStatusText({
      checking: false,
      blocked: false,
      error: true,
      fetching: false,
      pageVisible: true,
      response: undefined,
    }),
    '搜索失败',
  );
  assert.equal(
    fileSearchStatusText({
      checking: false,
      blocked: false,
      error: false,
      fetching: true,
      pageVisible: true,
      response: undefined,
    }),
    '正在搜索…',
  );
  assert.equal(
    fileSearchStatusText({
      checking: false,
      blocked: false,
      error: false,
      fetching: false,
      pageVisible: false,
      response: undefined,
    }),
    '已暂停',
  );
});

test('indexed video search sends index/video/global and rejects non-playable entries', () => {
  assert.deepEqual(indexedVideoSearchParams('  clips '), {
    engine: 'index',
    kind: 'video',
    global: true,
    q: 'clips',
    limit: 24,
  });
  assert.equal(indexedVideoSearchParams('').q, '');
  assert.equal(
    fileSearchQuery(indexedVideoSearchParams('')),
    '?engine=index&kind=video&global=true&q=&limit=24',
  );

  const entries = [
    fileEntry('Movies/one.mp4', {
      video: {
        videoId: 1,
        sourceId: 'one',
        extractor: 'local',
        title: '正式标题',
        uploader: null,
        durationSecs: 90,
      },
    }),
    fileEntry('Movies/one.mp4'),
    fileEntry('Movies/two.mkv', { size: 200, modifiedAt: 2000, extension: 'mkv' }),
    fileEntry('Movies/dir.mp4', { isDir: true, kind: 'folder' }),
    fileEntry('Movies/not-video.mp4', { kind: 'image' }),
    fileEntry('Movies/not-video.txt', { kind: 'video', extension: 'txt' }),
    fileEntry('Movies/empty.mp4', { size: 0 }),
    fileEntry('../escape.mp4'),
    fileEntry('C:\\Movies\\backslash.mp4'),
    fileEntry('https://example.com/movie.mp4'),
  ];

  assert.deepEqual(videosFromIndexedEntries(entries), [
    {
      path: 'Movies/one.mp4',
      title: '正式标题',
      size: 100,
      modifiedAt: 1000,
      duration: 90,
    },
    {
      path: 'Movies/two.mkv',
      title: 'two',
      size: 200,
      modifiedAt: 2000,
    },
  ]);
});

test('settings expose a local-only lazy index section with the simplified empty and rebuild states', async () => {
  Object.assign(globalThis, {
    __DOWNLOADS__: true,
    __LIBRARY__: true,
    __CLIPBOARD__: true,
    __BOOKS__: true,
    __VIDEOS__: true,
    __VISION__: false,
  });
  const registry = await import('../src/platform/registry.ts?file-index=enabled');
  const section = registry.SETTINGS_SECTIONS.find((item) => item.id === 'file-index');
  assert.equal(section?.label, '搜索与索引');
  assert.equal(section?.group, '媒体与工具');
  assert.equal(section?.localOnly, true);
  assert.equal(registry.settingsSectionsFor(true).some((item) => item.id === 'file-index'), true);
  assert.equal(registry.settingsSectionsFor(false).some((item) => item.id === 'file-index'), false);

  const files = Object.fromEntries(
    await Promise.all(
      Object.entries({
        settings: '../src/pages/settings/SettingsPage.tsx',
        section: '../src/pages/settings/FileIndexSection.tsx',
        manager: '../src/modules/file-index/FileIndexManager.tsx',
        overview: '../src/modules/file-index/FileIndexOverview.tsx',
        form: '../src/modules/file-index/FileIndexTargetForm.tsx',
        runtime: '../src/modules/file-index/FileIndexRuntimeControls.tsx',
        engine: '../src/modules/file-index/SearchEngineSettings.tsx',
        picker: '../src/modules/file-index/FileIndexPickerDialog.tsx',
        clear: '../src/modules/file-index/FileIndexClearDialog.tsx',
        summary: '../src/modules/file-search/SearchResultSummary.tsx',
        types: '../src/lib/types.ts',
        api: '../src/lib/api.ts',
      }).map(async ([key, path]) => [
        key,
        await readFile(new URL(path, import.meta.url), 'utf8'),
      ]),
    ),
  );

  assert.match(files.settings, /const FileIndexSection = lazy\(/);
  assert.match(files.settings, /import\('\.\/FileIndexSection'\)/);
  assert.match(files.settings, /system\.localAccess === true && active === 'file-index'/);
  assert.match(files.section, /id="file-index"/);
  assert.match(files.section, /本机专用/);

  assert.match(files.types, /export interface FileIndexCommand/);
  assert.match(files.types, /confirmVolume: boolean;/);
  assert.match(files.types, /export type FileIndexKind = 'video' \| 'audio' \| 'image' \| 'document';/);
  assert.equal((files.types.match(/kinds: FileIndexKind\[\];/g) ?? []).length, 2);
  assert.match(files.types, /export interface FileIndexStatus/);
  assert.match(files.types, /everythingCompiled: boolean;/);
  assert.match(files.types, /everythingAvailable: boolean;/);
  assert.match(files.types, /export interface FileIndexCoverCache/);
  assert.match(files.types, /bytes: number;/);
  assert.match(files.types, /files: number;/);
  assert.match(files.types, /engine: FileSearchResultEngine;/);
  assert.match(files.types, /notice\?: string \| null;/);
  assert.match(files.api, /request<FileIndexStatus>\('\/api\/search\/index', \{ signal \}\)/);
  assert.match(
    files.api,
    /request<FileIndexStatus>\('\/api\/search\/index', \{ method: 'POST', body: command \}\)/,
  );
  assert.match(
    files.api,
    /request<FileIndexCoverCache>\('\/api\/search\/index\/cover-cache', \{ signal \}\)/,
  );
  assert.match(files.api, /fileSearchQuery\(params\)/);
  assert.match(files.api, /X-Meridian-Workspace/);

  assert.match(files.manager, /initialFileIndexBuildOptions\(status\)/);
  assert.match(files.manager, /setKinds\(initial\.kinds\)/);
  assert.match(files.manager, /canClearFileIndex\(status\)/);
  assert.match(files.manager, /readFileIndexDeepLink/);
  assert.match(files.manager, /initialPath=\{target\?\.path \?\? ''\}/);
  assert.match(files.manager, /!running \?/);
  assert.match(files.manager, /kinds=\{kinds\}/);
  assert.match(files.manager, /onKindsChange=\{\(value\) => \{/);
  assert.match(
    files.manager,
    /buildFileIndexCommand\(\{ target, persistent, watch, confirmed, kinds \}\)/,
  );
  const kindsHandler =
    files.manager.match(/onKindsChange=\{\(value\) => \{([\s\S]*?)\}\}/)?.[1] ?? '';
  assert.match(kindsHandler, /setKinds\(value\)/);
  assert.doesNotMatch(kindsHandler, /setConfirmed/);
  assert.match(files.manager, /<FileIndexOverview/);
  assert.match(files.manager, /<FileIndexTargetForm/);
  assert.match(files.manager, /<SearchEngineSettings/);
  assert.ok(
    files.manager.indexOf('<FileIndexTargetForm') <
      files.manager.indexOf('<SearchEngineSettings'),
  );
  assert.equal((files.manager.match(/api\.fileIndex\.command/g) ?? []).length, 1);
  assert.doesNotMatch(files.manager, /useEffect\([^)]*api\.fileIndex\.command/);

  assert.match(files.overview, /if \(!status\.ready && !status\.running\) return null;/);
  assert.equal((files.overview.match(/<StatusPill/g) ?? []).length, 1);
  assert.match(files.overview, /text-lg font-semibold/);
  assert.match(files.overview, /formatBytes\(status\.memoryBytes\)/);
  assert.match(files.overview, /formatBytes\(status\.diskBytes\)/);
  assert.match(files.overview, /fileIndexStatusBadge\(status\)/);
  assert.match(files.overview, /status\.skipped > 0/);
  assert.match(files.overview, /useQuery/);
  assert.match(files.overview, /enabled: coverCacheRequested/);
  assert.match(files.overview, /api\.fileIndex\.coverCache\(signal\)/);
  assert.match(files.overview, /refetchOnWindowFocus: false/);
  assert.match(files.overview, /refetchOnReconnect: false/);
  assert.match(files.overview, /refetchInterval: false/);
  assert.match(files.overview, /gcTime: 0/);
  assert.match(files.overview, /统计封面缓存/);
  assert.match(files.overview, /formatBytes\(coverCacheQ\.data\.bytes\)/);
  assert.match(files.overview, /countLabel\(coverCacheQ\.data\.files\)/);
  assert.match(files.overview, /coverCacheRequested && coverCacheQ\.isError/);
  assert.equal((files.overview.match(/api\.fileIndex\.coverCache/g) ?? []).length, 1);
  assert.doesNotMatch(files.manager, /coverCache/);

  assert.match(files.form, /选择文件夹或磁盘/);
  assert.match(files.form, /role="group"/);
  assert.match(files.form, /aria-label="收录内容"/);
  assert.match(files.form, /aria-pressed=\{allKinds\}/);
  assert.match(files.form, /aria-pressed=\{selectedKinds\.includes\(kind\)\}/);
  assert.match(files.form, /全部/);
  assert.match(files.form, /FILE_INDEX_KINDS\.map/);
  assert.match(files.form, /toggleFileIndexKind\(selectedKinds, kind\)/);
  assert.match(files.form, /仅影响收录，重建后生效/);
  assert.match(files.form, /flex flex-wrap items-center gap-1\.5/);
  assert.ok(
    files.form.indexOf('aria-label="收录内容"') <
      files.form.indexOf('保存到磁盘'),
  );
  assert.match(files.form, /保存到磁盘/);
  assert.match(files.form, /监听变化/);
  assert.match(files.form, /立即建立索引/);
  assert.match(files.form, /重建索引/);
  assert.match(files.form, /target\?\.confirmation === 'volume'/);
  assert.doesNotMatch(files.form, /confirmation === 'root'/);
  assert.match(files.form, /canClear && !locked/);
  assert.match(files.form, /整盘不能启用文件监听/);

  assert.match(files.runtime, /if \(!status\.running\) return null;/);
  assert.doesNotMatch(files.runtime, /运行与维护/);
  assert.doesNotMatch(files.runtime, /清除当前索引/);

  assert.doesNotMatch(files.engine, /Everything 已编译|适配/);
  assert.match(files.engine, /if \(status\.everythingCompiled\)/);
  assert.match(files.engine, /selectableEngine === 'everything' && !status\.everythingAvailable/);
  assert.match(files.engine, /EVERYTHING_SETUP_HINT/);
  assert.equal((files.engine.match(/EVERYTHING_SETUP_HINT/g) ?? []).length, 2);

  assert.match(files.picker, /api\.systemDirs\(browsePath, signal\)/);
  assert.match(files.picker, /setBrowsePath\(initialPath\)/);
  assert.match(files.picker, /atLocations \? '位置列表'/);
  assert.doesNotMatch(files.picker, /atLocations \? '@locations'/);
  assert.doesNotMatch(files.picker, /api\.files\.search/);
  assert.match(files.clear, /确认清除/);
  assert.match(files.clear, /不会删除源文件、媒体来源或资料库索引/);

  assert.match(files.summary, /searchCompactScope/);
  assert.match(files.summary, /title=\{compactScope\.title\}/);
  assert.match(files.summary, /truncate text-muted-foreground/);
  assert.match(files.summary, /结果不完整/);
  assert.match(files.summary, /resolvedNotice && !hideNotice/);
  assert.doesNotMatch(files.summary, /来源：|范围：/);
});

test('file page, Ctrl+K and videos integrate index engines with bounded fallbacks and abort handling', async () => {
  const [filesPage, palette, videosPage, videoData, videoSearch, videoToolbar, toolbar] =
    await Promise.all([
      readFile(
        new URL('../src/modules/media-vault/files/FilesPage.tsx', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/platform/shell/CommandPalette.tsx', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/modules/videos/VideosPage.tsx', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/modules/videos/VideoShelfData.ts', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/modules/videos/useIndexedVideoSearch.ts', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/modules/videos/VideoIndexSearch.tsx', import.meta.url),
        'utf8',
      ),
      readFile(
        new URL('../src/modules/videos/VideoShelfToolbar.tsx', import.meta.url),
        'utf8',
      ),
    ]);

  assert.match(filesPage, /useFileSearchEngine/);
  assert.match(filesPage, /useEffectiveFileSearchEngine/);
  assert.match(filesPage, /useDocumentVisible/);
  assert.match(filesPage, /cancelQueries/);
  assert.match(filesPage, /fileSearchStatusText/);
  assert.doesNotMatch(filesPage, /正在搜索…/);
  assert.match(filesPage, /fileIndexSettingsPath\(targetPath\)/);
  assert.match(filesPage, /openIndexSettings\(path\)/);
  assert.match(filesPage, /索引此目录/);
  assert.match(filesPage, /engine: effectiveSearch\.engine/);
  assert.match(filesPage, /path,\s*q: search/);
  assert.doesNotMatch(filesPage, /global:\s*true/);
  assert.match(filesPage, /diskRootTarget/);
  assert.match(filesPage, /为此磁盘建立索引/);
  assert.match(filesPage, /改用目录搜索/);
  assert.match(filesPage, /SearchResultSummary/);

  assert.match(palette, /useFileSearchEngine/);
  assert.match(palette, /useEffectiveFileSearchEngine/);
  assert.match(palette, /useDocumentVisible/);
  assert.match(palette, /cancelQueries/);
  assert.match(palette, /effectiveSearch\.engine === 'directory'/);
  assert.match(palette, /useGlobalScope \? \{ global: true \}/);
  assert.match(palette, /改用目录搜索/);
  assert.match(palette, /打开搜索与索引/);
  assert.match(palette, /SearchResultSummary/);

  assert.match(videoData, /archiveEnabled = true/);
  assert.match(videoData, /isServerTab && pageVisible && archiveEnabled/);
  assert.match(videoData, /enabled: pageVisible && archiveEnabled/);
  assert.match(videosPage, /archiveEnabled: !indexMode/);
  assert.match(videosPage, /localAccess && tab === 'home' && fileIndexMode/);
  assert.match(videosPage, /VideoIndexModeSwitch/);
  assert.match(videosPage, /VideoIndexSearchBody/);
  assert.match(videosPage, /indexedSearch\.items/);
  assert.match(videosPage, /searchPlaceholder=\{indexMode/);
  assert.match(videosPage, /VideoShelfEmptyLibrary/);
  assert.match(toolbar, /搜索标题或路径/);

  assert.match(videoSearch, /active && localAccess && backgroundActive && documentVisible/);
  assert.match(videoSearch, /api\.files\.search\(indexedVideoSearchParams\(normalizedQuery\), signal\)/);
  assert.match(videoSearch, /cancelQueries/);
  assert.match(toolbar, /searchPlaceholder = '搜索标题或路径'/);
  assert.match(toolbar, /placeholder=\{searchPlaceholder\}/);
  assert.match(videoToolbar, /VideoShelfCard/);
  assert.match(videoToolbar, /\/settings#file-index/);
  assert.match(videoToolbar, /返回媒体资料库/);
  assert.match(videoToolbar, />范围<\/span>/);
  assert.match(videoToolbar, /bg-muted p-0\.5/);
});

test('engine preference is keyed by serverId and rootId while query caches stay workspace-scoped', async () => {
  const [hook, indexHook, palette, filesPage] = await Promise.all([
    readFile(
      new URL('../src/modules/file-search/useFileSearchEngine.ts', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/file-index/useFileIndex.ts', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/platform/shell/CommandPalette.tsx', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/media-vault/files/FilesPage.tsx', import.meta.url),
      'utf8',
    ),
  ]);
  assert.match(hook, /queryKey: \['file-search-capabilities', workspaceId\]/);
  assert.match(hook, /enabled: localAccess && Boolean\(workspaceId\)/);
  assert.match(hook, /storageKeyForCapabilities\(capabilitiesQuery\.data\)/);
  assert.doesNotMatch(hook, /engine\.v1/);
  assert.match(indexHook, /fileIndexStatusKey\(workspaceId\)/);
  assert.match(palette, /system\.workspaceId/);
  assert.match(filesPage, /system\.workspaceId/);
});
