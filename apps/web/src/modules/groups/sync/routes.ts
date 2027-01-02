import { isKind, isList, type DirectoryEntry, type Kind } from './model.ts';

export interface Target {
  kind: Kind;
  localId: string | null;
}
export interface Modules {
  videos: boolean;
  books: boolean;
  music: boolean;
}
export const modules: Modules = {
  videos: typeof __VIDEOS__ !== 'undefined' && __VIDEOS__,
  books: typeof __BOOKS__ !== 'undefined' && __BOOKS__,
  music: typeof __MUSIC__ !== 'undefined' && __MUSIC__,
};

// Only business IDs belong in a navigation URL. In particular, never accept
// a URL, a path, or a raw source definition as a redirect parameter.
export function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-][a-z0-9_.:-]{0,255}$/i.test(value)
    && !value.startsWith('mg1.') && !value.includes('..');
}
export function sourceLink(kind: Kind, localId: string) {
  if (!isKind(kind) || !safeId(localId)) return '/groups/sync?view=local';
  return '/groups/sync?' + new URLSearchParams({ view: 'local', kind, localId });
}
export function modulePath(target: Target, installed: Modules = modules) {
  const { kind, localId } = target;
  if (!isKind(kind) || isList(kind) || (localId != null && !safeId(localId))) return null;
  const source = localId ? '?source=' + encodeURIComponent(localId) : '';
  switch (kind) {
    case 'book': return installed.books ? '/books?view=discover' + (localId ? '&site=' + encodeURIComponent(localId) : '') : null;
    case 'music': return installed.music ? '/music' + source : null;
    case 'vod': return installed.videos ? '/videos/online' + source : null;
    case 'live': return installed.videos ? '/live' + source : null;
    // A programme guide is matched by channel on the destination, not by line source.
    case 'guide': return installed.videos ? '/live?panel=guide' : null;
  }
}
export function directoryTargets(item: DirectoryEntry, installed: Modules = modules) {
  if (!isKind(item.kind) || isList(item.kind)) return [];
  return [item, ...(item.alternates ?? [])].map((target, index) => ({
    peer: target.peer, localId: target.localId, owner: target.owner, primary: index === 0,
    usable: (index > 0 || item.available) && (target.peer === null || !!target.peer)
      && !!modulePath({ kind: item.kind, localId: target.localId }, installed),
  }));
}
export function trustedOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !/^http:\/\/\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/.test(value)) return false;
  try {
    const address = new URL(value);
    return address.port !== '0' && (address.origin === value || address.origin + ':80' === value);
  } catch { return false; }
}
export function launchUrl(origin: string, token: string, target?: Target, expected?: string) {
  const path = target ? modulePath(target) : '/';
  if (!path || !trustedOrigin(origin) || (expected !== undefined && origin !== expected) ||
      typeof token !== 'string' || !/^mg1\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)) {
    throw Error('服务器地址或授权信息无效');
  }
  return origin + path + '#meridian-access=' + token;
}
