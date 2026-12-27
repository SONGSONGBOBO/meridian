import { invoke } from '@tauri-apps/api/core';
import { request } from '../../lib/api';
import { isDesktop, rememberGroupHome } from '../../lib/runtime';
import type { DevicePermissions, NetworkShareState, ShareDevice } from '../../lib/types';
export interface Peer {
  id: string;
  name: string;
  origin: string;
  lastContact: number | null;
}
export interface Group {
  id: string;
  name: string;
  host: string;
  members: string[];
  servers: Peer[];
}
export interface LinkInfo {
  id: string;
  name: string;
  groupName: string;
  hostOrigin: string;
  origin: string;
  limits: DevicePermissions;
}
export interface Panel {
  groups: Group[];
  joined: LinkInfo[];
  devices: ShareDevice[];
  share?: NetworkShareState;
  active?: string;
  home?: string;
}
export type Invitation = { code: string; expiresAt: number };
export const admin = <T = void>(action: string, fields: object = {}) =>
  invoke<T>('share_groups', { command: { action, ...fields } });

export async function loadPanel(): Promise<Panel> {
  if (!isDesktop()) {
    const list = await request<Pick<Panel, 'groups' | 'home' | 'active'>>('/api/share-groups');
    if (list.home) rememberGroupHome(list.home);
    return { ...list, joined: [], devices: [] };
  }
  const [list, devices, share] = await Promise.all([
    admin<Pick<Panel, 'groups' | 'joined'>>('list'),
    invoke<ShareDevice[]>('list_share_devices'),
    invoke<NetworkShareState>('get_network_share_state'),
  ]);
  return { ...list, devices, share };
}
export async function launch(peer: string) {
  const { origin, token } = await request<{ origin: string; token: string }>(
    '/api/share-groups/launch',
    { method: 'POST', body: { peer } },
  );
  if (
    !/^http:\/\/\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(origin) ||
    !/^mg1\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)
  ) {
    throw Error('服务器地址或授权信息无效');
  }
  location.assign(origin + '/#meridian-access=' + token);
}
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const rules = {
  write: '文件写入',
  delete: '文件删除',
  downloads: '下载管理',
  clipboard: '剪贴板',
};
export function summary(p: DevicePermissions) {
  const active = (Object.keys(rules) as (keyof DevicePermissions)[])
    .filter((k) => p[k])
    .map((k) => rules[k]);
  return active.length ? active.join('、') : '仅浏览';
}
