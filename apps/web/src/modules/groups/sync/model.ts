export const kindLabels = {
  live: '直播源', guide: '节目单', vod: '影视源', book: '书源', music: '音乐源',
  playlist: '歌单', collection: '合集', list: '推荐列表', tag: '标签',
} as const;
export type Kind = keyof typeof kindLabels;
export const kinds = Object.keys(kindLabels) as Kind[];
export const listKinds = ['collection', 'list', 'playlist', 'tag'] as const;
export type ListKind = typeof listKinds[number];
export const isList = (kind: Kind): kind is ListKind => listKinds.some(k => k === kind);
export const isKind = (kind: unknown): kind is Kind =>
  typeof kind === 'string' && Object.hasOwn(kindLabels, kind);

export const modeLabels = { proxy: '仅代理', copy: '可复制', collab: '可协作' } as const;
export type Mode = keyof typeof modeLabels;
export const modes = Object.keys(modeLabels) as Mode[];
export const modeHints: Record<Mode, string> = {
  proxy: '本组成员可通过来源所属主机使用该来源，不分发配置。其他设备的访问范围不变。',
  copy: '只向获准的服务器提供配置，设备仍按原授权访问。撤回发布后，对方仍保有副本。',
  collab: '获准的服务器可复制配置并提交修改建议。发布者审核后才会更新，设备仍按原授权访问。',
};
export const statusLabels = {
  published: '已发布', new: '未订阅', subscribed: '已订阅', update: '有更新',
  conflict: '有冲突', withdrawn: '已撤回', pending: '待同步', blocked: '受限', edited: '本机已修改',
} as const;
export type Status = keyof typeof statusLabels;
export interface Local {
  id: string;
  uuid: string;
  kind: Kind;
  name: string;
  version: string;
  count: number;
  enabled: boolean;
  proxy: boolean;
  blocked: string | null;
  health: string | null;
  imported: boolean;
}
export interface Policy {
  publish: boolean;
  download: boolean;
  collaborate: boolean;
}
export interface Peer {
  id: string;
  name: string;
  paired: boolean;
  policy: Policy;
}
export interface Publication {
  id: string;
  kind: Kind;
  name: string;
  owner: string;
  localId: string | null;
  mode: Mode;
  revision: number;
  updatedAt: number;
  count: number;
  health: string | null;
  available: boolean;
}
export interface Entry extends Publication {
  node: string;
  mine: boolean;
  supported: boolean;
  status: Status;
  auto: boolean;
  error: string | null;
  base: number;
  versions: number[];
}
export interface Proposal {
  id: string;
  publication: string;
  name: string;
  author: string;
  base: number;
  createdAt: number;
  note: string;
}
export interface Group {
  id: string;
  name: string;
  host: string;
  owner: boolean;
  node: string;
  paired: boolean;
  policy: Policy;
  peers: Peer[];
  auto: boolean;
  lastSync: number | null;
  error: string | null;
  entries: Entry[];
  proposals: Proposal[];
}
export interface HistoryItem {
  at: number;
  group: string;
  action: string;
  name: string;
  ok: boolean;
  detail: string;
}
export interface SyncState {
  workspaceId: string;
  online: boolean;
  groups: Group[];
  sources: Local[];
  history: HistoryItem[];
  warnings: string[];
}
export interface Alternate {
  peer: string | null;
  owner: string;
  localId: string | null;
}
export interface DirectoryEntry extends Publication {
  peer: string | null;
  alternates?: Alternate[];
}
export interface DirectoryGroup extends Pick<Group, 'id' | 'name' | 'host'> {
  entries: DirectoryEntry[];
}
export interface Directory {
  groups: DirectoryGroup[];
}
export interface PublishedList {
  id: string;
  kind: ListKind;
  name: string;
  revision: number;
  lines: string[];
}
export const readableList = (item: DirectoryEntry) =>
  isList(item.kind) && (item.mode === 'copy' || item.mode === 'collab');
export interface Preview {
  name: string;
  kind: Kind;
  revision: number;
  summary: string[];
  changes: string[];
}
export interface PublicList {
  kind: ListKind;
  name: string;
  lines: string[];
  version: string;
}
export interface Result {
  message: string;
  code?: string;
  preview?: Preview;
  data?: PublicList;
}

export type Choice = 'local' | 'remote' | 'detach';
type Versioned = { id: string; revision: number };
export type Command =
  | { action: 'listRead'; localId: string }
  | { action: 'listDelete'; localId: string; version: string }
  | ({ action: 'listSave'; localId?: string } & Omit<PublicList, 'version'> & { version?: string })
  | ({ group: string } & (
    | { action: 'issue' | 'revoke'; peer: string }
    | { action: 'accept'; code: string }
    | { action: 'policy'; peer: string; policy: Policy }
    | { action: 'enable'; auto: boolean }
    | { action: 'sync' }
    | { action: 'publish'; kind: Kind; localId: string; mode: Mode }
    | { action: 'unsubscribe'; id: string }
    | { action: 'watch'; id: string; auto: boolean }
    | { action: 'decide'; proposal: string; accept: boolean }
    | (Versioned & (
      | { action: 'withdraw' | 'update' | 'pull' | 'check' }
      | { action: 'mode'; mode: Mode }
      | { action: 'rollback'; target: number }
      | { action: 'preview'; target?: number; proposal?: string }
      | { action: 'subscribe'; auto: boolean }
      | { action: 'resolve'; choice: Choice }
      | { action: 'propose'; note: string }
    ))
  ));

// Public summaries may include a provider's failure message. Drop the entire
// value when it resembles a location, credential or request header.
const sensitive = /(?:\/\/|%3a%2f|(?:data|mailto|javascript|file):|\\|(?:^|[\s:(（])\/\S|(?:\d{1,3}\.){3}\d{1,3}\b|[\w.-]+@[\w.-]+\.\w+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#:]|$)|(?:authorization|cookie|password|api[-_ ]?key|token|secret|x-meridian-[\w-]+|密钥|令牌|密码)\s*[:=：]|bearer\s+|#meridian-|mg1\.|[a-f0-9]{32,}|[\u0000-\u001f\u007f])/i;
export function safeText(value: unknown, fallback = '已隐藏敏感信息') {
  if (typeof value !== 'string' || !value.trim() || sensitive.test(value.normalize('NFKC'))) return fallback;
  return value.trim();
}
export function privateText(value: string) {
  return sensitive.test(value.normalize('NFKC')) || /(?:\/|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b|\blocalhost\b|[?&]\w+=|[\da-f]{0,4}(?::[\da-f]{0,4}){3,})/i.test(value);
}
export function listInput(name: string, text: string) {
  if (!name.trim()) return '请填写列表名称。';
  if (privateText(name)) return '名称中不能含有地址、路径或凭据。';
  const lines = text.split(/\r?\n/).map(v => v.trim());
  const index = lines.findIndex(privateText);
  if (index !== -1) return '第 ' + (index + 1) + ' 行可能含有地址、路径或凭据，请只保留标题。';
  const clean = lines.filter(Boolean);
  if (!clean.length) return '请至少填写一项，每行一个标题。';
  return { name: name.trim(), lines: clean };
}
export function normalize(value: string) {
  return value.normalize('NFKC').trim().toLowerCase();
}
export function matches(text: string, q: string) {
  const value = normalize(text);
  return normalize(q).split(/\s+/).every(word => value.includes(word));
}
export function dateLabel(at: number | null, fallback = '尚未同步') {
  if (!at || !Number.isFinite(at)) return fallback;
  return new Date(at).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}
export function countLabel(kind: Kind, count: number) {
  const unit = { live: '个频道', guide: '个节目', music: '项', vod: '项', book: '项',
    playlist: '首', collection: '项', list: '项', tag: '个标签' }[kind];
  return count < 0 ? '按需获取' : count.toLocaleString('zh-CN') + ' ' + unit;
}
export function modeBlock(group: Group, source: Local, mode: Mode) {
  if (!group.owner && !group.paired) return '请先与组主机完成同步配对。';
  if (!group.policy.publish) return '组主机尚未授予本机发布权限。';
  if (source.imported) return '订阅副本不能再次发布。';
  if (mode === 'proxy') {
    if (isList(source.kind)) return '公共列表仅支持复制或协作。';
    if (!source.enabled) return '请先在来源管理中启用此来源。';
    if (!source.proxy) {
      if (source.kind === 'book') return '私密书源不能代理，请检查书源状态。';
      if (source.kind === 'music') return '此音乐源未就绪，请在来源管理中检查连接和密钥。';
      return '此来源暂不支持组内代理，请在来源管理中检查可用状态。';
    }
  } else {
    if (source.blocked != null) return safeText(source.blocked, '此来源不允许复制。');
    if (mode === 'collab' && !group.policy.collaborate) return '组主机尚未授予本机协作权限。';
  }
  return '';
}
export function localKey(kind: Kind, id: string) {
  return kind + ':' + id;
}
export function localEntries(group?: Group) {
  const active = new Map<string, Entry>();
  for (const item of group?.entries ?? []) {
    if (item.localId && item.status !== 'withdrawn') active.set(localKey(item.kind, item.localId), item);
  }
  return active;
}
export function backups(entry: Entry) {
  return [...new Set(entry.versions)]
    .filter(v => Number.isSafeInteger(v) && v > 0 && v < entry.revision)
    .sort((a, b) => b - a);
}
export function entryBlock(group: Group, item: Entry) {
  if (item.status === 'withdrawn') return item.base ? '发布已撤回，本机副本仍保留。' : '发布者已撤回该来源。';
  if (!item.supported) return '本机未安装对应模块。';
  if (item.error) return safeText(item.error, '同步失败，请检查来源和服务器连接。');
  if (item.status === 'blocked') return '来源暂不可用，请检查服务器和共享权限。';
  if (!group.owner && !group.paired) return '请先与组主机完成同步配对。';
  if (item.mode === 'proxy' && !item.available) return '请在组内设备上访问，并保持来源所属主机在线。';
  if (!item.mine && item.mode !== 'proxy' && !group.policy.download) return '本机没有下载权限。';
  return '';
}

export type EntryTask = 'details' | 'preview' | 'withdraw' | 'update' | 'mode' | 'rollback' | 'check'
  | 'subscribe' | 'pull' | 'resolve' | 'watch' | 'unsubscribe' | 'propose' | 'decide';
export function entryActions(group: Group, item: Entry, source?: Local): EntryTask[] {
  const actions: EntryTask[] = [];
  const active = item.status !== 'withdrawn';
  const connected = group.owner || group.paired;
  const canRead = active && connected && item.supported && item.status !== 'blocked' && item.mode !== 'proxy';
  if (item.mine) {
    if (active && connected && group.policy.publish && item.supported) {
      if (source && !source.imported) {
        if (!modeBlock(group, source, item.mode)) actions.push('update');
        if (modes.some(m => m !== item.mode && !modeBlock(group, source, m))) actions.push('mode');
      }
      if (backups(item).length && !source?.imported) actions.push('rollback');
    }
  } else if (item.base > 0) {
    if (canRead && group.policy.download) {
      if (item.status === 'conflict') actions.push('resolve');
      else if (item.status === 'update' || item.base < item.revision) actions.push('pull');
      if (item.mode === 'collab' && group.policy.collaborate && item.status === 'edited') actions.push('propose');
    }
    if (canRead && (group.policy.download || item.auto)) actions.push('watch');
    actions.push('unsubscribe');
  } else if (canRead && group.policy.download && item.status !== 'pending') {
    actions.push('subscribe');
  }
  if (canRead && (item.mine || group.policy.download)) actions.push('preview', 'check');
  if (active && (item.mine || group.owner) && connected) actions.push('withdraw');
  return actions;
}
