import type {
  MediaCategory,
  MediaSourceConfig,
  MediaSourceStatus,
  SharedRootInfo,
  SystemInfo,
} from '../../lib/types';

export const MEDIA_SOURCE_LIMIT = 32;
export const MEDIA_SOURCE_CATEGORIES = ['video', 'audio', 'image'] as const;
export const MEDIA_SOURCE_POLL_RUNNING_ONLINE_MS = 1_500;
export const MEDIA_SOURCE_POLL_RUNNING_OFFLINE_MS = 2_000;
export const MEDIA_SOURCE_POLL_WATCH_ONLINE_MS = 15_000;
export const MEDIA_SOURCE_POLL_WATCH_OFFLINE_MS = 30_000;

export type MediaScopeChoice = 'video-only' | 'media' | 'all-files';

export interface MediaScopeOption {
  value: MediaScopeChoice;
  label: string;
  description: string;
}

export const MEDIA_SCOPE_OPTIONS: readonly MediaScopeOption[] = [
  {
    value: 'video-only',
    label: '仅视频',
    description: '只收录视频文件。',
  },
  {
    value: 'media',
    label: '常用媒体',
    description: '收录视频、音频和图片文件。',
  },
  {
    value: 'all-files',
    label: '所有文件',
    description: '收录所有类型文件。',
  },
];

const RESERVED_SEGMENTS = new Set(['.meridian-downloads', '.meridian-uploads']);
const REMOTE_ROOT_ID = /^[A-Za-z0-9._-]+$/;

function pathErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizePathSegments(value: string): string[] {
  const trimmed = value.replace(/\/+$/, '');
  if (!trimmed) return [];
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (!segment) throw new Error('路径中包含空目录名');
    if (segment === '.' || segment === '..') {
      throw new Error('媒体来源不能包含相对路径跳转（. 或 ..）');
    }
    if (/[\u0000-\u001f\u007f]/.test(segment)) {
      throw new Error('媒体来源路径包含非法字符');
    }
    if (RESERVED_SEGMENTS.has(segment.toLowerCase())) {
      throw new Error('不能选择 Meridian 的私有传输目录');
    }
  }
  return segments;
}

export function normalizeMediaSourcePath(raw: string): string {
  if (typeof raw !== 'string') throw new Error('媒体来源路径必须是字符串');
  const value = raw.trim().replace(/\\/g, '/');
  if (!value) return '';
  if (value.length > 4096) throw new Error('媒体来源路径过长');
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('~')) {
    throw new Error('媒体来源只能选择共享范围内的文件夹，不能使用绝对路径');
  }
  if (value === '@locations' || value.startsWith('@locations/')) {
    throw new Error('不能把虚拟位置目录设为媒体来源');
  }
  if (value === '@root' || value.startsWith('@root/')) {
    const rest = value.slice(6);
    const [id, ...segments] = rest.split('/');
    if (!id || !REMOTE_ROOT_ID.test(id)) {
      throw new Error('其他共享目录的来源路径无效');
    }
    const clean = normalizePathSegments(segments.join('/'));
    return ['@root', id, ...clean].join('/');
  }
  if (value.startsWith('@')) {
    throw new Error('不能把虚拟目录设为媒体来源');
  }
  return normalizePathSegments(value).join('/');
}

export function normalizeMediaCategories(
  raw: readonly string[] | null | undefined,
): MediaCategory[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('媒体类别必须是字符串列表');
  const selected = new Set<string>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !MEDIA_SOURCE_CATEGORIES.includes(item as MediaCategory)
    ) {
      throw new Error(`不支持的媒体类别：${String(item)}`);
    }
    selected.add(item);
  }
  return MEDIA_SOURCE_CATEGORIES.filter((category) => selected.has(category));
}

export function normalizeMediaSourceConfig(
  config: Partial<MediaSourceConfig> | null | undefined,
): MediaSourceConfig {
  const paths = Array.isArray(config?.paths)
    ? config.paths.map((path) => normalizeMediaSourcePath(path))
    : [];
  let categories: MediaCategory[] = [];
  try {
    categories = normalizeMediaCategories(config?.categories);
  } catch {
    categories = [];
  }
  return {
    paths,
    mode: config?.mode === 'watch' ? 'watch' : 'manual',
    mediaOnly: config?.mediaOnly !== false,
    recursive: config?.recursive !== false,
    categories,
  };
}

export function initialMediaSourceDraft(
  status: MediaSourceStatus | null | undefined,
): MediaSourceConfig {
  if (status?.configured) return normalizeMediaSourceConfig(status.config);
  return {
    paths: [],
    mode: 'manual',
    mediaOnly: true,
    recursive: true,
    categories: ['video'],
  };
}

export function applyMediaScopeChoice(
  config: MediaSourceConfig,
  choice: MediaScopeChoice,
): MediaSourceConfig {
  if (choice === 'video-only') {
    return { ...config, mediaOnly: true, categories: ['video'] };
  }
  if (choice === 'all-files') {
    return { ...config, mediaOnly: false, categories: [] };
  }
  return { ...config, mediaOnly: true, categories: [] };
}

export function mediaScopeChoice(config: MediaSourceConfig): MediaScopeChoice {
  const categories = normalizeMediaCategories(config.categories);
  if (categories.length === 1 && categories[0] === 'video') return 'video-only';
  return config.mediaOnly ? 'media' : 'all-files';
}

export function mediaScopeLabel(config: MediaSourceConfig): string {
  const choice = mediaScopeChoice(config);
  return MEDIA_SCOPE_OPTIONS.find((option) => option.value === choice)?.label ?? '所有文件';
}

export interface MediaSourcePathScope {
  kind: 'primary' | 'remote';
  rootId: string | null;
  rootPath: string;
  subpath: string;
}

export function mediaSourcePathScope(path: string): MediaSourcePathScope {
  const normalized = normalizeMediaSourcePath(path);
  if (!normalized.startsWith('@root/')) {
    return {
      kind: 'primary',
      rootId: null,
      rootPath: '',
      subpath: normalized,
    };
  }
  const rest = normalized.slice('@root/'.length);
  const [id, ...segments] = rest.split('/');
  return {
    kind: 'remote',
    rootId: id,
    rootPath: `@root/${id}`,
    subpath: segments.join('/'),
  };
}

export function isFilesystemRootPath(raw: string | null | undefined): boolean {
  const value = (raw ?? '').trim().replace(/\\/g, '/');
  if (!value) return false;
  return value === '/' || /^[A-Za-z]:\/?$/.test(value);
}

export type MediaSourceRootContext = Pick<
  SystemInfo,
  'shareRootName' | 'shareRoot' | 'remoteRoots'
>;

export function isWholeDiskMediaSource(
  path: string,
  context?: MediaSourceRootContext | null,
): boolean {
  if (!context) return false;
  const scope = mediaSourcePathScope(path);
  if (scope.kind === 'primary') {
    return scope.subpath === '' && isFilesystemRootPath(context.shareRoot);
  }
  if (scope.subpath !== '') return false;
  const root = context.remoteRoots.find((item) => item.id === scope.rootId);
  return Boolean(root && isFilesystemRootPath(root.path));
}

export function mediaSourcePathsOverlap(left: string, right: string): boolean {
  const a = mediaSourcePathScope(left);
  const b = mediaSourcePathScope(right);
  if (a.kind !== b.kind || a.rootId !== b.rootId) return false;
  if (!a.subpath || !b.subpath) return true;
  return (
    a.subpath === b.subpath ||
    a.subpath.startsWith(`${b.subpath}/`) ||
    b.subpath.startsWith(`${a.subpath}/`)
  );
}

export function sourcePathLabel(path: string, system: MediaSourceRootContext): string {
  const scope = mediaSourcePathScope(path);
  if (scope.kind === 'primary') {
    const rootName = system.shareRootName?.trim() || '主共享空间';
    return scope.subpath ? `${rootName} / ${scope.subpath}` : `${rootName} / 根目录`;
  }
  const root = system.remoteRoots.find((item) => item.id === scope.rootId);
  const rootName = root?.name?.trim() || '已撤销的共享目录';
  return scope.subpath ? `${rootName} / ${scope.subpath}` : `${rootName} / 根目录`;
}

export interface MediaSourceDescription {
  scopeKind: 'primary' | 'remote';
  scopeLabel: string;
  scopeName: string;
  subpath: string;
  missingRoot: boolean;
}

export function describeMediaSourcePath(
  path: string,
  system: MediaSourceRootContext,
): MediaSourceDescription {
  const scope = mediaSourcePathScope(path);
  if (scope.kind === 'primary') {
    return {
      scopeKind: 'primary',
      scopeLabel: '主共享空间',
      scopeName: system.shareRootName?.trim() || '共享根目录',
      subpath: scope.subpath || '根目录',
      missingRoot: false,
    };
  }
  const root = system.remoteRoots.find((item) => item.id === scope.rootId);
  return {
    scopeKind: 'remote',
    scopeLabel: '其他共享目录',
    scopeName: root?.name?.trim() || '共享目录（权限已撤销或已移除）',
    subpath: root ? scope.subpath || '根目录' : scope.rootId || '未知目录',
    missingRoot: !root,
  };
}

export function validateMediaSourceAdd(
  rawPath: string,
  existingPaths: readonly string[],
  system?: MediaSourceRootContext | null,
): string | null {
  let path: string;
  try {
    path = normalizeMediaSourcePath(rawPath);
  } catch (error) {
    return pathErrorMessage(error);
  }
  if (existingPaths.length >= MEDIA_SOURCE_LIMIT) {
    return `最多配置 ${MEDIA_SOURCE_LIMIT} 个媒体来源`;
  }
  if (existingPaths.some((item) => mediaSourcePathsOverlap(item, path))) {
    return '该目录与已有来源相同或互相包含，请只保留范围更合适的目录';
  }
  if (isWholeDiskMediaSource(path, system)) {
    return '不能把磁盘整盘根目录设为媒体来源，请进入一个子文件夹';
  }
  return null;
}

export function validateMediaSourceDraft(
  config: MediaSourceConfig,
  system?: MediaSourceRootContext | null,
): string | null {
  if (config.mode !== 'manual' && config.mode !== 'watch') {
    return '更新方式只能是手动或监听变化';
  }
  try {
    normalizeMediaCategories(config.categories);
  } catch (error) {
    return pathErrorMessage(error);
  }
  if (!Array.isArray(config.paths) || config.paths.length > MEDIA_SOURCE_LIMIT) {
    return `最多配置 ${MEDIA_SOURCE_LIMIT} 个媒体来源`;
  }
  const normalized: string[] = [];
  for (const raw of config.paths) {
    let path: string;
    try {
      path = normalizeMediaSourcePath(raw);
    } catch (error) {
      return pathErrorMessage(error);
    }
    if (normalized.some((item) => mediaSourcePathsOverlap(item, path))) {
      return '媒体来源目录不能相同或互相包含';
    }
    if (isWholeDiskMediaSource(path, system)) {
      return '不能把磁盘整盘根目录设为媒体来源，请选择共享位置中的子文件夹';
    }
    normalized.push(path);
  }
  return null;
}

export function buildMediaSourcePayload(
  config: MediaSourceConfig,
  system?: MediaSourceRootContext | null,
): MediaSourceConfig {
  const error = validateMediaSourceDraft(config, system);
  if (error) throw new Error(error);
  return {
    paths: config.paths.map((path) => normalizeMediaSourcePath(path)),
    mode: config.mode,
    mediaOnly: config.mediaOnly,
    recursive: config.recursive,
    categories: normalizeMediaCategories(config.categories),
  };
}

export function mediaSourceConfigsEqual(
  left: MediaSourceConfig | null | undefined,
  right: MediaSourceConfig | null | undefined,
): boolean {
  if (!left || !right) return false;
  try {
    const a = normalizeMediaSourceConfig(left);
    const b = normalizeMediaSourceConfig(right);
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function mediaSourceRootOptions(
  system: Pick<SystemInfo, 'shareRootName' | 'shareRoot' | 'remoteRoots'>,
): Array<{ id: string; name: string; path: string; rootPath: string; absolutePath: string }> {
  return [
    {
      id: 'primary',
      name: system.shareRootName?.trim() || '主共享空间',
      path: '',
      rootPath: '',
      absolutePath: system.shareRoot,
    },
    ...system.remoteRoots.map((root: SharedRootInfo) => ({
      id: `remote:${root.id}`,
      name: root.name,
      path: `@root/${root.id}`,
      rootPath: `@root/${root.id}`,
      absolutePath: root.path,
    })),
  ];
}

export function mediaSourcePollInterval(
  status: Pick<MediaSourceStatus, 'scan' | 'watching' | 'config'> | null | undefined,
  online: boolean,
  pollWhenWatching: boolean,
): number | false {
  if (status?.scan.running) {
    return online
      ? MEDIA_SOURCE_POLL_RUNNING_ONLINE_MS
      : MEDIA_SOURCE_POLL_RUNNING_OFFLINE_MS;
  }
  if (
    pollWhenWatching &&
    (status?.watching || status?.config?.mode === 'watch')
  ) {
    return online
      ? MEDIA_SOURCE_POLL_WATCH_ONLINE_MS
      : MEDIA_SOURCE_POLL_WATCH_OFFLINE_MS;
  }
  return false;
}

export interface MediaSourcePrimaryStatus {
  label: string;
  tone: 'info' | 'warning' | 'neutral' | 'success';
}

export function mediaSourcePrimaryStatus({
  scanning,
  paused,
  playbackPaused,
  hasUnsavedChanges,
  configured,
  indexEnabled,
}: {
  scanning: boolean;
  paused: boolean;
  playbackPaused: boolean;
  hasUnsavedChanges: boolean;
  configured: boolean;
  indexEnabled: boolean;
}): MediaSourcePrimaryStatus {
  if (scanning) return { label: '扫描中', tone: 'info' };
  if (paused) return { label: '已暂停', tone: 'warning' };
  if (playbackPaused) return { label: '播放中，索引暂缓', tone: 'info' };
  if (hasUnsavedChanges) return { label: '未保存', tone: 'info' };
  if (!configured) return { label: '尚未配置', tone: 'neutral' };
  if (!indexEnabled) return { label: '已停用', tone: 'neutral' };
  return { label: '已就绪', tone: 'success' };
}
