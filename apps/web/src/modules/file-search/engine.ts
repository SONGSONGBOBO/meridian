import type { FileIndexStatus, FileSearchEngine } from '../../lib/types.ts';

export const FILE_SEARCH_ENGINES: readonly FileSearchEngine[] = [
  'auto',
  'directory',
  'index',
  'everything',
];

export const FILE_SEARCH_ENGINE_LABELS: Record<FileSearchEngine, string> = {
  auto: '自动（推荐）',
  directory: '目录搜索',
  index: '内置文件索引',
  everything: 'Everything',
};

export const EVERYTHING_SETUP_HINT =
  '请设置环境变量 MERIDIAN_EVERYTHING_DLL，并确认已安装官方非 Lite 版 Everything。未就绪时不会改为磁盘扫描。';

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const FILE_SEARCH_ENGINE_CHANGE_EVENT = 'meridian:file-search-engine';

export function normalizeFileSearchEngine(value: unknown): FileSearchEngine {
  return typeof value === 'string' && FILE_SEARCH_ENGINES.includes(value as FileSearchEngine)
    ? (value as FileSearchEngine)
    : 'auto';
}

function validNamespacePart(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Stable, path-free namespace from /api/capabilities. workspaceId changes on
 * every restart and must stay limited to query caches and workspace headers.
 */
export function fileSearchEngineStorageKey(
  capabilities:
    | {
        serverId?: unknown;
        rootId?: unknown;
      }
    | null
    | undefined,
): string | null {
  const serverId = validNamespacePart(capabilities?.serverId);
  const rootId = validNamespacePart(capabilities?.rootId);
  if (!serverId || !rootId) return null;
  return [
    'meridian.file-search.engine.v2',
    encodeURIComponent(serverId),
    encodeURIComponent(rootId),
  ].join(':');
}

function defaultStorage(): PreferenceStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readFileSearchEngine(
  storageKey: string | null,
  storage: PreferenceStorage | null = defaultStorage(),
): FileSearchEngine {
  if (!storage || !storageKey) return 'auto';
  try {
    return normalizeFileSearchEngine(storage.getItem(storageKey));
  } catch {
    return 'auto';
  }
}

export function writeFileSearchEngine(
  storageKey: string | null,
  engine: FileSearchEngine,
  storage: PreferenceStorage | null = defaultStorage(),
): FileSearchEngine {
  const normalized = normalizeFileSearchEngine(engine);
  try {
    if (storage && storageKey) storage.setItem(storageKey, normalized);
  } catch {
    // Preference memory remains best-effort when webview storage is unavailable.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(FILE_SEARCH_ENGINE_CHANGE_EVENT, {
        detail: { storageKey, engine: normalized },
      }),
    );
  }
  return normalized;
}

export interface EffectiveSearchEngine {
  engine: FileSearchEngine | null;
  configured: FileSearchEngine;
  checking: boolean;
  notice: string | null;
}

export function resolveEffectiveSearchEngine({
  configured,
  localAccess,
  status,
  statusPending = false,
  statusError = false,
}: {
  configured: FileSearchEngine;
  localAccess: boolean;
  status?: Pick<FileIndexStatus, 'everythingCompiled' | 'everythingAvailable'> | null;
  statusPending?: boolean;
  statusError?: boolean;
}): EffectiveSearchEngine {
  const selected = normalizeFileSearchEngine(configured);
  if (!localAccess) {
    return { engine: 'auto', configured: selected, checking: false, notice: null };
  }
  if (selected !== 'everything') {
    return { engine: selected, configured: selected, checking: false, notice: null };
  }
  if (statusPending || !status) {
    if (statusError) {
      return {
        engine: null,
        configured: selected,
        checking: false,
        notice: '无法确认 Everything 状态，本次未执行搜索。请打开“搜索与索引”检查本机服务。',
      };
    }
    return { engine: null, configured: selected, checking: true, notice: null };
  }
  if (!status.everythingCompiled) {
    return {
      engine: 'auto',
      configured: selected,
      checking: false,
      notice: null,
    };
  }
  if (!status.everythingAvailable) {
    return {
      engine: null,
      configured: selected,
      checking: false,
      notice: `Everything 尚未就绪，本次未执行搜索。${EVERYTHING_SETUP_HINT}`,
    };
  }
  return { engine: 'everything', configured: selected, checking: false, notice: null };
}
