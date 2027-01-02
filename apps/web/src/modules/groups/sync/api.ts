import { ApiError, getPinnedWorkspace, request, workspaceChanged } from '../../../lib/http';
import { hasGroupSession, isDesktop } from '../../../lib/runtime';
import {
  privateText, readableList, safeText, type Command, type Directory, type DirectoryEntry,
  type PublishedList, type Result, type SyncState,
} from './model';
import { launch, type Panel } from '../model';
import { modulePath, trustedOrigin, type Target } from './routes';

// useServerEvents invalidates the share-groups family for access and refresh
// events, including 'sync'. Keep state and directory private to the workspace.
export const queryScope = (workspace: string) => ['share-groups', 'sync', workspace] as const;

export function problem(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.code === 'workspace_changed') return '工作区已切换，请刷新后重新确认。';
    if (cause.status === 401) return '登录已过期，请重新连接主机。';
    if (cause.status === 403) return '当前权限不足，请在组主机检查设备授权和同步权限。';
    if (cause.status === 409) return '数据已变化，请关闭并重新核对最新版本。';
    if (cause.status === 404) return '未找到该项目，或服务器尚未支持数据同步。';
    if (cause.status === 429) return '请求太频繁，请稍后重试。';
    if (cause.status === 0) return '无法连接服务器，请检查网络后重试。';
    if (cause.status < 500) return safeText(cause.message, '操作未完成，请核对输入和权限。');
  }
  return '操作未完成，请检查服务器连接或刷新后重试。';
}

function ensureWorkspace(workspace: string) {
  if (!workspace || workspace !== getPinnedWorkspace()) workspaceChanged();
}
function ensureHost(workspace: string) {
  if (!isDesktop()) throw new ApiError('仅桌面主机可管理同步。', 403);
  ensureWorkspace(workspace);
}
function ensureDevice(workspace: string) {
  if (isDesktop() || hasGroupSession()) throw new ApiError('请从配对的组主机打开。', 403);
  ensureWorkspace(workspace);
}

export async function readState(workspace: string, signal: AbortSignal) {
  ensureHost(workspace);
  const state = await request<SyncState>('/api/sync/state', { signal });
  ensureHost(workspace);
  if (state.workspaceId !== workspace) workspaceChanged();
  return state;
}

export async function command(workspace: string, body: Command, signal?: AbortSignal) {
  // request sets X-Meridian-Workspace synchronously from the pin. Refuse to
  // submit a form captured under another pin, even if the server reuses IDs.
  ensureHost(workspace);
  const result = await request<Result>('/api/sync/command', { method: 'POST', body, signal });
  ensureHost(workspace);
  return result;
}

export async function readDirectory(workspace: string, signal: AbortSignal) {
  ensureDevice(workspace);
  try {
    const directory = await request<Directory>('/api/sync/directory', { signal });
    ensureDevice(workspace);
    return directory;
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return null;
    throw cause;
  }
}

// Public lists always live at the home directory, including publications
// owned by a peer. This is a read, never a delegated launch or subscription.
export async function readPublishedList(
  workspace: string, group: string, item: DirectoryEntry, signal: AbortSignal,
) {
  ensureDevice(workspace);
  if (!readableList(item) || [group, item.id].some(id => !id || id === '.' || id === '..')) {
    throw new ApiError('此列表不支持在设备上阅读。', 400);
  }
  const path = '/api/sync/directory/' + encodeURIComponent(group) + '/' + encodeURIComponent(item.id);
  const result = await request<PublishedList>(path, { signal });
  ensureDevice(workspace);
  if (result.id !== item.id || result.kind !== item.kind || result.revision !== item.revision ||
    !Array.isArray(result.lines) || !result.lines.every(line => typeof line === 'string')) {
    throw new ApiError('列表版本已变更，请刷新来源目录。', 409);
  }
  return result.lines.map(line => privateText(line) ? '已隐藏敏感信息' : safeText(line));
}

export async function openDirectorySource(
  workspace: string, group: string, target: Target & { peer: string | null },
  navigate: (path: string) => void, signal: AbortSignal,
) {
  ensureDevice(workspace);
  const path = modulePath(target);
  if (!path) throw new ApiError('此设备不支持打开该来源。', 400);
  if (signal.aborted) return;
  if (target.peer === null) {
    navigate(path);
    return;
  }
  // Revalidate the exact peer against the home directory. Never take an
  // origin from the publication or launch a peer from a different group.
  const panel = await request<Pick<Panel, 'groups' | 'active' | 'home'>>('/api/share-groups', { signal });
  if (signal.aborted) return;
  ensureDevice(workspace);
  const peer = panel.groups.find(g => g.id === group)?.servers.find(s => s.id === target.peer);
  if (!peer || !peer.id || !trustedOrigin(peer.origin) || panel.active || panel.home) {
    throw new ApiError('服务器已移除或当前设备无权访问。', 403);
  }
  await launch(peer.id, { target, expectedOrigin: peer.origin, workspace, signal });
}
