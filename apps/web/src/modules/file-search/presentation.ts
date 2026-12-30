import type {
  FileSearchEngine,
  FileSearchResultEngine,
  SearchResponse,
  SystemInfo,
} from '../../lib/types.ts';
import { describeFileIndexLocation } from '../file-index/model.ts';
import { EVERYTHING_SETUP_HINT } from './engine.ts';

export type SearchPathContext = Pick<
  SystemInfo,
  'shareRootName' | 'shareRoot' | 'remoteRoots'
>;

export function searchEngineLabel(
  engine: FileSearchResultEngine | FileSearchEngine | null | undefined,
): string {
  switch (engine) {
    case 'directory':
      return '目录搜索';
    case 'index':
      return '内置文件索引';
    case 'everything':
      return 'Everything';
    case 'none':
      return '未执行搜索';
    case 'auto':
      return '自动';
    default:
      return '文件搜索';
  }
}

export function searchLocationLabel(
  path: string,
  system?: SearchPathContext | null,
): string {
  if (!system) return path || '主共享根';
  const location = describeFileIndexLocation(path, system);
  if (!location.available) return location.label;
  if (location.label === location.detail || !location.detail) return location.label;
  return `${location.label}（${location.detail}）`;
}

export function searchScopeLabel({
  engine,
  global = false,
  path,
  responsePath,
  system,
}: {
  engine: FileSearchResultEngine | FileSearchEngine | null | undefined;
  global?: boolean;
  path?: string;
  responsePath?: string;
  system?: SearchPathContext | null;
}): string {
  if (engine === 'none') return '未确定搜索范围';
  if (engine === 'everything' || engine === 'auto') {
    if (engine === 'everything' || global) {
      const root = system?.shareRoot?.trim();
      const name = system?.shareRootName?.trim() || '主共享根';
      return `主共享根：${name}${root ? `（${root}）` : ''}`;
    }
  }
  if (engine === 'index') {
    if (responsePath !== undefined) {
      return `当前索引：${searchLocationLabel(responsePath, system)}`;
    }
    return '当前文件索引';
  }
  if (global) return '主共享根（有界搜索）';
  const actualPath = responsePath ?? path ?? '';
  return `当前路径：${searchLocationLabel(actualPath, system)}`;
}

export function searchCompactScope({
  engine,
  global = false,
  path,
  responsePath,
  system,
}: {
  engine: FileSearchResultEngine | FileSearchEngine | null | undefined;
  global?: boolean;
  path?: string;
  responsePath?: string;
  system?: SearchPathContext | null;
}): { source: string; scope: string; title: string } {
  const source =
    engine === 'index'
      ? '文件索引'
      : engine === 'directory'
        ? '目录搜索'
        : engine === 'everything'
          ? 'Everything'
          : engine === 'none'
            ? '未执行搜索'
            : '文件搜索';

  if (engine === 'none') {
    return { source, scope: '', title: source };
  }
  if (engine === 'everything' || engine === 'auto') {
    if (engine === 'everything' || global) {
      const name = system?.shareRootName?.trim() || '主共享根';
      const root = system?.shareRoot?.trim();
      return {
        source,
        scope: '主共享根',
        title: root ? `主共享根：${name}（${root}）` : `主共享根：${name}`,
      };
    }
  }
  if (engine === 'index') {
    if (responsePath === undefined) {
      return { source, scope: '当前索引', title: '当前索引' };
    }
    const location = system
      ? describeFileIndexLocation(responsePath, system)
      : { label: responsePath || '主共享根', detail: '', available: true };
    return {
      source,
      scope: location.label,
      title:
        location.detail && location.detail !== location.label
          ? `${location.label}（${location.detail}）`
          : location.label,
    };
  }
  if (global) {
    return { source, scope: '主共享根', title: searchScopeLabel({ engine, global, system }) };
  }
  const actualPath = responsePath ?? path ?? '';
  if (!system) {
    const label = actualPath || '主共享根';
    return { source, scope: label, title: label };
  }
  const location = describeFileIndexLocation(actualPath, system);
  return {
    source,
    scope: location.label,
    title:
      location.detail && location.detail !== location.label
        ? `${location.label}（${location.detail}）`
        : location.label,
  };
}

export function searchNoticeText(
  notice: string | null | undefined,
  requestedEngine: FileSearchEngine | null | undefined,
  actualEngine: FileSearchResultEngine | null | undefined,
): string | null {
  const trimmed = typeof notice === 'string' ? notice.trim() : '';
  const pieces = trimmed ? [trimmed] : [];
  if (
    requestedEngine === 'everything' &&
    actualEngine &&
    actualEngine !== 'everything' &&
    !trimmed.includes('MERIDIAN_EVERYTHING_DLL')
  ) {
    pieces.push(`Everything 未就绪：${EVERYTHING_SETUP_HINT}`);
  }
  return pieces.length > 0 ? pieces.join(' ') : null;
}

export function searchIncompleteText(
  response: Pick<SearchResponse, 'items' | 'total' | 'truncated'> | null | undefined,
): string | null {
  if (!response?.truncated) return null;
  const shown = response.items.length;
  if (response.total > shown) {
    return `结果不完整：显示前 ${shown} 项，共 ${response.total} 项。`;
  }
  return `结果不完整：仅显示前 ${shown} 项。`;
}

export function fileSearchStatusText({
  checking,
  blocked,
  error,
  fetching,
  pageVisible,
  response,
  diskRoot = false,
}: {
  checking: boolean;
  blocked: boolean;
  error: boolean;
  fetching: boolean;
  pageVisible: boolean;
  response?: Pick<SearchResponse, 'engine'> | null;
  diskRoot?: boolean;
}): string {
  if (!pageVisible) return '已暂停';
  if (checking) return '正在准备搜索…';
  if (blocked) return '未执行搜索';
  if (error) return '搜索失败';
  if (!response) return fetching ? '正在搜索…' : '等待搜索';
  if (response.engine === 'index') return '搜索当前文件索引';
  if (response.engine === 'everything') return 'Everything · 主共享根';
  if (response.engine === 'none') return '未执行搜索';
  if (response.engine === 'directory') {
    return diskRoot ? '磁盘根有界搜索，不默认深扫' : '递归搜索 · 当前目录';
  }
  return '文件搜索';
}
