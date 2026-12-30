import type {
  FileIndexCommand,
  FileIndexKind,
  FileIndexStatus,
  SystemInfo,
} from '../../lib/types.ts';

export const FILE_INDEX_POLL_RUNNING_MS = 1_000;
export const FILE_INDEX_POLL_WATCHING_MS = 15_000;
export const FILE_INDEX_KINDS: readonly FileIndexKind[] = [
  'video',
  'audio',
  'image',
  'document',
];
export const FILE_INDEX_KIND_LABELS: Record<FileIndexKind, string> = {
  video: '视频',
  audio: '音频',
  image: '图片',
  document: '文档',
};

export type FileIndexTargetConfirmation = 'none' | 'volume';
export type FileIndexTargetKind =
  | 'primary-root'
  | 'primary-dir'
  | 'remote-root'
  | 'remote-dir'
  | 'drive-root'
  | 'filesystem-root'
  | 'network-root'
  | 'local-dir';

export interface FileIndexTargetInfo {
  path: string;
  physicalPath: string;
  label: string;
  kind: FileIndexTargetKind;
  confirmation: FileIndexTargetConfirmation;
  watchAllowed: boolean;
}

export type FileIndexEnvironment = Pick<
  SystemInfo,
  'shareRootName' | 'shareRoot' | 'remoteRoots'
>;

const RESERVED_SEGMENTS = new Set(['.meridian-downloads', '.meridian-uploads']);
const REMOTE_ROOT_ID = /^[A-Za-z0-9._-]+$/;

function invalidPath(message: string): never {
  throw new Error(message);
}

function normalizeSegments(parts: readonly string[], allowDriveColon = false): string[] {
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') invalidPath('目录不能包含相对跳转（..）');
    if (part.length > 255) invalidPath('目录名称过长');
    if (part.includes(':') && !allowDriveColon) invalidPath('目录名称不能包含冒号');
    if (RESERVED_SEGMENTS.has(part.toLowerCase())) {
      invalidPath('不能索引 Meridian 的私有传输目录');
    }
    normalized.push(part);
  }
  return normalized;
}

/**
 * Normalize a selectable index root. Empty string is the primary share root.
 * Virtual lists and malformed drive prefixes are rejected instead of guessed.
 */
export function normalizeFileIndexPath(raw: string): string {
  if (typeof raw !== 'string') invalidPath('索引路径必须是字符串');
  const value = raw.replace(/\\/g, '/').trim();
  if (!value) return '';
  if (value.length > 4096) invalidPath('索引路径过长');
  if (/[\u0000-\u001f\u007f]/.test(value)) invalidPath('索引路径包含非法字符');
  if (value === '@locations' || value.startsWith('@locations/')) {
    invalidPath('“位置”是浏览入口，请进入具体文件夹或磁盘');
  }
  if (value === '@root') invalidPath('请选择具体的共享目录');
  if (value.startsWith('@root/')) {
    const [id, ...rest] = value.slice('@root/'.length).split('/');
    if (!id || !REMOTE_ROOT_ID.test(id)) invalidPath('其他共享目录标识无效');
    const segments = normalizeSegments(rest);
    return segments.length > 0 ? ['@root', id, ...segments].join('/') : `@root/${id}`;
  }
  if (value.startsWith('@')) {
    invalidPath('不支持此虚拟目录，请选择实际文件夹或磁盘');
  }

  if (/^[A-Za-z]:/.test(value)) {
    if (!/^[A-Za-z]:\//.test(value)) {
      invalidPath('盘符路径需要包含根斜杠，例如 C:/');
    }
    const drive = value[0]!.toUpperCase();
    const segments = normalizeSegments(value.slice(3).split('/'));
    return `${drive}:/${segments.join('/')}`;
  }

  if (value.startsWith('//')) {
    const [server, share, ...rest] = value.slice(2).split('/');
    if (!server || !share || server === '.' || server === '..' || share === '.' || share === '..') {
      invalidPath('网络目录路径格式无效');
    }
    const segments = normalizeSegments(rest);
    const base = `//${server}/${share}`;
    return segments.length > 0 ? `${base}/${segments.join('/')}` : base;
  }

  if (value.startsWith('/')) {
    const segments = normalizeSegments(value.split('/'));
    return segments.length > 0 ? `/${segments.join('/')}` : '/';
  }

  return normalizeSegments(value.split('/')).join('/');
}

function normalizedPhysical(raw: string): string {
  const value = (raw ?? '').replace(/\\/g, '/').trim();
  if (/^[A-Za-z]:\/?$/.test(value)) return `${value[0]!.toUpperCase()}:/`;
  if (/^[A-Za-z]:\//.test(value)) {
    return `${value[0]!.toUpperCase()}:/${value.slice(3).replace(/\/+$/, '')}`;
  }
  if (value === '/') return '/';
  return value.replace(/\/+$/, '');
}

export function isWholeFilesystemPath(raw: string | null | undefined): boolean {
  const value = normalizedPhysical(raw ?? '');
  return value === '/' || /^[A-Za-z]:\/$/.test(value);
}

function joinPhysical(root: string, suffix: string): string {
  const base = normalizedPhysical(root);
  if (!suffix) return base;
  if (!base) return suffix;
  return base.endsWith('/') ? `${base}${suffix}` : `${base}/${suffix}`;
}

export function describeFileIndexTarget(
  raw: string,
  system: FileIndexEnvironment,
): FileIndexTargetInfo {
  const path = normalizeFileIndexPath(raw);
  const rootName = system.shareRootName?.trim() || '主共享空间';
  const shareRoot = system.shareRoot?.trim() || '';

  if (!path) {
    const whole = isWholeFilesystemPath(shareRoot);
    return {
      path: '',
      physicalPath: shareRoot,
      label: whole ? (rootName || shareRoot || '整盘根目录') : rootName,
      kind: whole ? 'drive-root' : 'primary-root',
      confirmation: whole ? 'volume' : 'none',
      watchAllowed: !whole,
    };
  }

  if (path.startsWith('@root/')) {
    const [id, ...rest] = path.slice('@root/'.length).split('/');
    const root = system.remoteRoots.find((item) => item.id === id);
    if (!root) invalidPath('该共享目录已不存在或访问已撤销');
    const suffix = rest.join('/');
    const physicalPath = joinPhysical(root.path, suffix);
    if (!suffix) {
      const whole = isWholeFilesystemPath(root.path);
      return {
        path,
        physicalPath: root.path,
        label: root.name || id,
        kind: 'remote-root',
        confirmation: whole ? 'volume' : 'none',
        watchAllowed: !whole,
      };
    }
    return {
      path,
      physicalPath,
      label: `${root.name || id} / ${suffix}`,
      kind: 'remote-dir',
      confirmation: 'none',
      watchAllowed: true,
    };
  }

  if (/^[A-Za-z]:\//.test(path)) {
    const drive = path[0]!.toUpperCase();
    const suffix = path.slice(3);
    if (!suffix) {
      return {
        path,
        physicalPath: path,
        label: `本地磁盘 (${drive}:)`,
        kind: 'drive-root',
        confirmation: 'volume',
        watchAllowed: false,
      };
    }
    return {
      path,
      physicalPath: path,
      label: path,
      kind: 'local-dir',
      confirmation: 'none',
      watchAllowed: true,
    };
  }

  if (path === '/') {
    return {
      path,
      physicalPath: '/',
      label: '文件系统根目录',
      kind: 'filesystem-root',
      confirmation: 'volume',
      watchAllowed: false,
    };
  }

  if (path.startsWith('//')) {
    const [server, share, ...rest] = path.slice(2).split('/');
    if (!server || !share) invalidPath('网络目录路径格式无效');
    const suffix = rest.join('/');
    if (!suffix) {
      return {
        path,
        physicalPath: path,
        label: `网络共享根目录 ${path}`,
        kind: 'network-root',
        confirmation: 'none',
        watchAllowed: true,
      };
    }
    return {
      path,
      physicalPath: path,
      label: path,
      kind: 'local-dir',
      confirmation: 'none',
      watchAllowed: true,
    };
  }

  if (path.startsWith('/')) {
    return {
      path,
      physicalPath: path,
      label: path,
      kind: 'local-dir',
      confirmation: 'none',
      watchAllowed: true,
    };
  }

  return {
    path,
    physicalPath: joinPhysical(shareRoot, path),
    label: `${rootName} / ${path}`,
    kind: 'primary-dir',
    confirmation: 'none',
    watchAllowed: true,
  };
}

export function describeFileIndexLocation(
  path: string,
  system: FileIndexEnvironment,
): { label: string; detail: string; available: boolean } {
  try {
    const target = describeFileIndexTarget(path, system);
    return {
      label: target.label,
      detail: target.physicalPath || system.shareRoot,
      available: true,
    };
  } catch {
    return {
      label: path || '主共享根',
      detail: '位置不可用或共享目录已被移除',
      available: false,
    };
  }
}

export function normalizeFileIndexKinds(raw: unknown): FileIndexKind[] {
  if (!Array.isArray(raw)) return [];
  const selected = new Set(raw);
  return FILE_INDEX_KINDS.filter((kind) => selected.has(kind));
}

export function toggleFileIndexKind(
  current: readonly FileIndexKind[],
  kind: FileIndexKind,
): FileIndexKind[] {
  const selected = normalizeFileIndexKinds(current);
  if (selected.length === 0) return [kind];
  if (selected.includes(kind)) return selected.filter((item) => item !== kind);
  return normalizeFileIndexKinds([...selected, kind]);
}

export function buildFileIndexCommand({
  target,
  persistent,
  watch,
  confirmed,
  kinds = [],
}: {
  target: FileIndexTargetInfo;
  persistent: boolean;
  watch: boolean;
  confirmed: boolean;
  kinds?: readonly FileIndexKind[];
}): FileIndexCommand {
  const needsConfirmation = target.confirmation !== 'none';
  if (needsConfirmation && !confirmed) {
    throw new Error('索引整盘前需要再次确认');
  }
  return {
    action: 'build',
    path: target.path,
    persistent,
    watch: Boolean(watch && persistent && target.watchAllowed),
    confirmVolume: needsConfirmation && confirmed,
    kinds: normalizeFileIndexKinds(kinds),
  };
}

export function fileIndexControlCommand(
  action: Exclude<FileIndexCommand['action'], 'build'>,
): FileIndexCommand {
  return {
    action,
    path: '',
    persistent: false,
    watch: false,
    confirmVolume: false,
    kinds: [],
  };
}

export function fileIndexSettingsPath(path: string): string {
  const search = new URLSearchParams({ indexPath: path }).toString();
  return `/settings?${search}#file-index`;
}

export function readFileIndexDeepLink(
  search: string,
): { present: boolean; raw: string | null } {
  const params = new URLSearchParams(search);
  if (!params.has('indexPath')) return { present: false, raw: null };
  return { present: true, raw: params.get('indexPath') ?? '' };
}

export function fileIndexPollInterval(
  status: Pick<FileIndexStatus, 'running' | 'watching'> | null | undefined,
): number | false {
  if (!status) return false;
  if (status.running) return FILE_INDEX_POLL_RUNNING_MS;
  if (status.watching) return FILE_INDEX_POLL_WATCHING_MS;
  return false;
}

export function fileIndexStatusBadge(
  status: Pick<
    FileIndexStatus,
    'ready' | 'running' | 'paused' | 'playbackPaused' | 'dirty' | 'watching' | 'error'
  >,
): {
  label: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
} {
  if (status.running) {
    if (status.paused) {
      return {
        label: status.playbackPaused ? '播放时已暂停' : '已暂停',
        tone: 'warning',
      };
    }
    return { label: '正在建立', tone: 'info' };
  }
  if (status.error) return { label: '索引出错', tone: 'danger' };
  if (status.ready) {
    if (status.dirty) return { label: '有变化', tone: 'warning' };
    return status.watching
      ? { label: '可用 · 监听中', tone: 'success' }
      : { label: '索引可用', tone: 'success' };
  }
  return { label: '尚未建立', tone: 'neutral' };
}

export function initialFileIndexBuildOptions(
  status: Pick<
    FileIndexStatus,
    'ready' | 'persistent' | 'watching' | 'watchSupported' | 'kinds'
  > | null | undefined,
): { persistent: boolean; watch: boolean; kinds: FileIndexKind[] } {
  if (!status?.ready) return { persistent: false, watch: false, kinds: [] };
  return {
    persistent: status.persistent,
    watch: status.persistent && status.watching && status.watchSupported,
    kinds: normalizeFileIndexKinds(status.kinds),
  };
}

export function canClearFileIndex(
  status: Pick<FileIndexStatus, 'ready' | 'persistent' | 'diskBytes' | 'error'>,
): boolean {
  return Boolean(status.ready || status.persistent || status.diskBytes > 0 || status.error);
}
