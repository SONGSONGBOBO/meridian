import { ApiError, apiUrl, getPinnedWorkspace, readResponse, request, toQuery, workspaceChanged } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import { logoPath } from './policy';
import type {
  Catalog, ChannelInput, ExportFormat, PlayRequest, Probe, Program, Schedule, Settings, SourceInput, Ticket,
} from './types';

// Never display upstream error bodies. They can contain subscription addresses,
// credentials, FFmpeg command lines or short-lived playback tickets.
export function problem(error: unknown) {
  if (!(error instanceof ApiError)) return '请求未完成，请检查主机连接后重试。';
  if (error.code === 'workspace_changed') return '工作区已切换，请刷新后重新操作。';
  if (error.code === 'tool_unavailable') return '主机的媒体处理工具不可用，请检查 FFmpeg 和硬件编码器。';
  if (error.status === 401) return '登录已过期，请重新连接主机。';
  if (error.status === 403) return '此设备没有权限，请在主机检查共享范围。';
  if (error.status === 404) return '项目已移除或主机未开启电视直播，请刷新列表。';
  if (error.status === 409) return '主机上的数据已变化，请刷新后重试。';
  if (error.status === 413) return '文件太大，请拆分后再导入。';
  if (error.status === 429) return '主机正忙，请稍后重试。';
  if (error.status === 400 || error.status === 422) return '主机无法处理这些内容，请检查格式、地址和访问设置。';
  if (error.status >= 500) return '主机处理失败，请检查来源是否可访问以及 FFmpeg 是否可用。';
  return '无法连接主机，请检查网络后重试。';
}

export function logoUrl(path: string) {
  const safe = logoPath(path);
  return safe ? apiUrl(safe, { token: getRuntime().token }) : undefined;
}

function checkWorkspace(id: string) {
  const pinned = getPinnedWorkspace();
  if (!id || (pinned && id !== pinned)) workspaceChanged();
}

async function catalog(workspaceId: string, signal: AbortSignal) {
  checkWorkspace(workspaceId);
  const result = await request<Catalog>('/api/live/catalog', { signal });
  if (result.workspaceId !== workspaceId) workspaceChanged();
  checkWorkspace(workspaceId);
  const admin = result.admin === true;
  const channels = result.channels.map(channel => {
    // Some native clients can opt into the original provider URL. Do not
    // retain that grant in the browser's query cache or playback controls.
    const lines = (channel.lines ?? []).map(line => ({
      id: line.id, name: line.name, protocol: line.protocol, sourceId: line.sourceId, enabled: line.enabled,
      ...(admin ? { url: line.url, catchup: line.catchup, managed: line.managed } : {}),
    }));
    const { logoUrl, ...view } = channel;
    return admin ? { ...view, logoUrl, lines } : { ...view, lines };
  });
  return {
    ...result, admin,
    channels: channels.sort((a, b) => a.number - b.number),
    sources: admin ? result.sources ?? [] : [],
    devices: admin ? result.devices ?? [] : [],
  };
}

// Capture the workspace from the read that supplied the controls. Never use a
// newer global pin for an older form, pending probe, or deferred session stop.
async function scoped(workspace: string, path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body?: unknown, signal?: AbortSignal, keepalive = false) {
  checkWorkspace(workspace);
  const { token } = getRuntime();
  const headers = new Headers({ 'X-Meridian-Workspace': workspace });
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(apiUrl('/api/live/' + path), {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, keepalive,
    redirect: 'error', cache: 'no-store', credentials: 'omit',
  });
}

async function write<T = unknown>(workspace: string, path: string, method: 'POST' | 'PUT' | 'DELETE',
  body?: unknown, signal?: AbortSignal, keepalive = false) {
  return readResponse<T>(await scoped(workspace, path, method, body, signal, keepalive));
}

async function download(workspace: string, format: ExportFormat, signal: AbortSignal) {
  const response = await scoped(workspace, 'export' + toQuery({ format }), 'GET', undefined, signal);
  if (!response.ok) return readResponse<void>(response);
  const data = await response.blob();
  checkWorkspace(workspace);
  if (signal.aborted) return;
  const link = document.createElement('a');
  link.download = 'Meridian-' + new Date().toISOString().slice(0, 10) + '.' + format;
  link.href = URL.createObjectURL(data);
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 15_000);
}

const item = encodeURIComponent;
type ImportResult = { id: string; count: number };
export const liveApi = {
  catalog, download,
  guide: (channelId: string, signal: AbortSignal) =>
    request<{ programs: Program[] }>('/api/live/guide' + toQuery({ channelId }), { signal }),
  play: (w: string, body: PlayRequest, signal: AbortSignal) =>
    write<Ticket>(w, 'play', 'POST', body, signal),
  stop: (w: string, sessionId: string) =>
    write(w, 'stop', 'POST', { sessionId }, undefined, true),
  addSource: (w: string, body: SourceInput) =>
    write<ImportResult>(w, 'sources', 'POST', body),
  changeSource: (w: string, id: string, body: Partial<Omit<SourceInput, 'text' | 'kind'>>) =>
    write<ImportResult>(w, 'sources/' + item(id), 'PUT', body),
  refreshSource: (w: string, id: string) => write(w, 'sources/' + item(id) + '/refresh', 'POST', {}),
  deleteSource: (w: string, id: string) => write(w, 'sources/' + item(id), 'DELETE'),
  changeChannel: (w: string, id: string, body: ChannelInput) => write(w, 'channels/' + item(id), 'PUT', body),
  deleteChannel: (w: string, id: string) => write(w, 'channels/' + item(id), 'DELETE'),
  probe: (w: string, channelId: string, lineId: string, signal: AbortSignal) =>
    write<Probe>(w, 'probe', 'POST', { channelId, lineId }, signal),
  saveSettings: (w: string, settings: Settings) => write(w, 'settings', 'PUT', settings),
  record: (w: string, schedule: Schedule) => write<{ id: string }>(w, 'recordings', 'POST', schedule),
  stopRecording: (w: string, id: string) => write(w, 'recordings/' + item(id) + '/stop', 'POST', {}),
  deleteRecording: (w: string, id: string) => write(w, 'recordings/' + item(id), 'DELETE'),
};
