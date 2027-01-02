import type { Catalog } from './playerModel';

export type SourceKind = 'inline' | 'subscription' | 'cms' | 'xml';
export const kinds: Record<SourceKind, string> = {
  inline: '文件或粘贴',
  subscription: '片单订阅',
  cms: 'CMS · JSON',
  xml: 'CMS · XML',
};
export const shares = { private: '仅本机', selected: '指定设备', all: '全部授权设备' };
export type Share = keyof typeof shares;
export interface Measure {
  count: number;
  success: number;
  failureStreak: number;
  medianMs: number;
  maxHeight: number;
  updatedAt: number;
}
export interface Health {
  state: 'unstable' | 'slow' | 'good' | 'learning';
  search: Measure;
  read: Measure;
  play: Measure;
}
export interface Collection {
  id: string;
  name: string;
  description: string;
  category: string;
  provider: string;
  url: string;
  hosts: string[];
}
export interface Summary {
  health?: Health | null;
  collectionId?: string;
  id: string;
  version: string;
  name: string;
  enabled: boolean;
  priority: number;
  kind: SourceKind;
  count: number;
  share?: Share;
  deviceCount?: number;
  failedRefresh?: boolean;
  updatedAt: number;
  checkedAt?: number;
}
export interface Directory {
  collections?: Collection[];
  sources: Summary[];
  admin: boolean;
  workspaceId: string;
  devices: { id: string; name: string }[];
}
export interface Config {
  name: string;
  kind: SourceKind;
  url: string;
  priority: number;
  enabled: boolean;
  share: Share;
  hosts: string[];
  devices: string[];
  lan: boolean;
}
export interface Draft {
  config: Config;
  text: string;
  version?: string;
}
export interface Check {
  count: number;
  suggestedHosts?: string[];
  candidates?: number;
  skipped: number;
  preview: string[];
}
export const example = JSON.stringify(
  {
    list: [
      {
        title: '花朵',
        category: '自然短片',
        summary: '来自 MDN 的公开视频样片，可用于确认本机网络、拖动和解码。',
        total: 1,
        episodes: [
          {
            number: 1,
            title: '花朵 · 样片',
            url: 'https://developer.mozilla.org/shared-assets/videos/flower.mp4',
          },
        ],
      },
    ],
  },
  null,
  2,
);
export function blank(kind: SourceKind = 'inline'): Draft {
  return {
    config: {
      kind,
      name: '',
      url: '',
      lan: false,
      enabled: true,
      share: 'private',
      devices: [],
      hosts: [],
      priority: 50,
    },
    text: '',
  };
}
export function fromExample(): Draft {
  const d = blank();
  d.config.name = 'MDN 样片';
  d.text = example;
  return d;
}
export function input(d: Draft): Draft | string {
  const name = d.config.name.trim();
  if (!name || [...name].length > 64 || /[\u0000-\u001f]|:\/\//.test(name))
    return '请填写 1 至 64 字的来源名称。';
  const { priority, kind, lan, share } = d.config;
  if (!Number.isInteger(priority) || priority < 0 || priority > 99)
    return '请填写 0 至 99 的整数优先级。';
  const text = kind === 'inline' ? d.text.replace(/^\uFEFF/, '').trim() : '';
  if (kind === 'inline' && !text) return '请选择片单文件或粘贴视频地址。';
  if (new TextEncoder().encode(text).length > 4 * 1024 * 1024) return '片单最多 4 MiB，请拆分后导入。';
  const url = kind === 'inline' && !lan ? '' : d.config.url.trim();
  if (kind !== 'inline' || lan) {
    if (!url) return '请填写来源地址。';
    try {
      const u = new URL(url);
      if (
        (u.protocol !== 'https:' && (!lan || u.protocol !== 'http:')) ||
        u.password ||
        u.username ||
        u.hash
      )
        return '请检查协议，移除地址中的账号和片段标记。';
    } catch {
      return '需要完整的 HTTP 或 HTTPS 地址。';
    }
  }
  if (share === 'selected' && !d.config.devices.length) return '请至少选择一台设备，或改为仅本机。';
  return {
    text,
    version: d.version,
    config: {
      ...d.config,
      name,
      url,
      devices: share === 'selected' ? d.config.devices : [],
      hosts: [...new Set(d.config.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))],
    },
  };
}

export interface Film {
  updatedAt?: number;
  uid: string;
  title: string;
  year: string;
  area: string;
  language: string;
  edition: string;
  category: string;
  note: string;
  summary: string;
  cast: string;
  total: number | null;
  listed: number;
  available: number;
  pending: boolean;
  numbered: boolean;
  hasPoster: boolean;
  index: number;
}
export interface Hit extends Film {
  batch: string;
  source: Summary;
}
export interface Page {
  suggestedHosts?: string[];
  unmatched?: boolean;
  sourceId: string;
  version: string;
  batch: string | null;
  page: number;
  hasMore: boolean;
  total: number | null;
  skipped: number;
  hits: Film[];
}
export interface State {
  suggestedHosts?: string[];
  unmatched?: boolean;
  source: Summary;
  hits: Hit[];
  status: 'queued' | 'loading' | 'ready' | 'failed' | 'stopped';
  page: number;
  hasMore: boolean;
  skipped: number;
  error?: string;
}
export interface Book extends Catalog {
  uid: string;
  info?: Film;
  poster?: string;
  sourceIds?: string[];
  saved?: Saved | null;
}
export type Position = Omit<Continue, 'uid'>;
export interface Saved {
  uid: string;
  sourceIds: string[];
  title: string;
  year: string;
  area: string;
  edition: string;
  language: string;
  favorite: boolean;
  following: boolean;
  watched: number[];
  newEpisodes: number[];
  available: number;
  changedAt: number;
  checkedAt: number;
  position: Position | null;
}
export interface Shelf {
  enabled: boolean;
  items: Saved[];
}
export type Mark =
  | { action: 'favorite' | 'follow'; value: boolean }
  | { action: 'read' | 'clearProgress' }
  | { action: 'watched'; index: number; value: boolean }
  | { action: 'progress'; index: number; seconds: number; duration: number; finished: boolean };
export function episodeNote(n: number[]) {
  if (!n.length) return '';
  if (n.length > 3) return '新增 ' + n.length + ' 集';
  return '新增第 ' + n.join('、') + ' 集';
}
export function forgetLocal(key: string | null, uid: string) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(restore(key).filter((p) => p.uid !== uid)));
  } catch {
    /* ephemeral storage */
  }
}
export const genres = ['电影', '电视剧', '动漫', '短剧', '综艺', '纪录片'] as const;
export function genreOf(s: string) {
  for (const [name, re] of [
    ['动漫', /动漫|动画|番剧|国创|卡通|anim(e|ation)/i],
    ['短剧', /短剧|微剧|短片|短视频|竖屏|mini.series/i],
    ['纪录片', /纪录|纪实|科教|人文|自然|documentary/i],
    ['综艺', /综艺|真人秀|晚会|脱口秀|variety/i],
    [
      '电视剧',
      /连续剧|电视剧|网剧|国产剧|美剧|韩剧|英剧|日剧|泰剧|港台剧|台剧|港剧|欧美剧|series|tv剧/i,
    ],
    [
      '电影',
      /电影|动作片|剧情片|爱情片|恐怖片|奇幻片|科幻片|喜剧片|战争片|犯罪片|悬疑片|惊悚片|冒险片|movie|film/i,
    ],
  ] as const)
    if (re.test(s)) return name;
  return '其他';
}
export function normalize(s: string) {
  return s.toLowerCase().replace(/\s/g, '');
}
export function compatible(a: Hit, b: Hit) {
  if (a.source.id === b.source.id || normalize(a.title) !== normalize(b.title)) return false;
  const fields = ['year', 'area', 'language', 'edition'] as const;
  if (
    fields.some(
      (k) => normalize(a[k]) !== normalize(b[k]) && ((!a.pending && !b.pending) || (a[k] && b[k])),
    )
  )
    return false;
  if (a.pending || b.pending) return !(a.total && b.total && a.total !== b.total);
  return !!a.total && a.total === b.total && a.numbered && b.numbered;
}
export function description(hit: Film) {
  return [hit.year, hit.area, hit.language, hit.edition, hit.category].filter(Boolean).join(' · ');
}
export function availability(hit: Film) {
  if (hit.pending) return '打开查看线路';
  if (!hit.total) return hit.available === 1 ? '1 项有线路' : hit.available + ' 项有线路';
  if (hit.total === 1) return '单集';
  return hit.available + ' / ' + hit.total + ' 集有线路';
}
export function applyPage(s: State, p: Page): State {
  if (
    p.sourceId !== s.source.id ||
    p.version !== s.source.version ||
    p.page !== s.page + 1 ||
    (!p.batch && p.hits.length)
  )
    throw new Error('来源已更新，请重新搜索。');
  const seen = new Set(s.hits.map((h) => h.uid));
  const found = p.hits
    .filter((h) => {
      if (seen.has(h.uid)) return false;
      seen.add(h.uid);
      return true;
    })
    .map((h) => ({ ...h, batch: p.batch!, source: s.source }));
  return {
    ...s,
    hits: [...s.hits, ...found],
    status: 'ready',
    page: p.page,
    error: undefined,
    skipped: s.skipped + p.skipped,
    unmatched: p.unmatched,
    suggestedHosts: [...new Set([...(s.suggestedHosts || []), ...(p.suggestedHosts || [])])].slice(
      0,
      16,
    ),
    // A fully filtered page can precede playable results. A CMS that keeps
    // returning the same IDs even as pg increases must not loop forever.
    hasMore: p.hasMore && (found.length > 0 || (!p.hits.length && p.skipped > 0)),
  };
}
export interface Cluster {
  name: string;
  versions: Hit[];
}
export function cluster(states: State[], filter: string, category: string) {
  const groups = new Map<string, Cluster>();
  for (const state of states) {
    if (filter && state.source.id !== filter) continue;
    for (const hit of state.hits) {
      if (category && hit.category !== category) continue;
      const name = normalize(hit.title);
      let group = groups.get(name);
      if (!group) {
        group = { name, versions: [] };
        groups.set(name, group);
      }
      group.versions.push(hit);
    }
  }
  return [...groups.values()];
}
export function sourceKey(sources: Summary[]) {
  return JSON.stringify(
    sources
      .map((s) => [s.id, s.version, s.enabled])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

export interface Continue {
  uid: string;
  index: number;
  seconds: number;
  duration: number;
  updated: number;
  finished: boolean;
}
export function restore(key: string | null): Continue[] {
  if (!key) return [];
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(data)) return [];
    return data
      .filter(
        (p) =>
          p &&
          typeof p.uid === 'string' &&
          /^[0-9a-f]{64}$/.test(p.uid) &&
          Number.isInteger(p.index) &&
          p.index >= 0 &&
          p.index < 2000 &&
          Number.isFinite(p.seconds) &&
          p.seconds >= 0 &&
          Number.isFinite(p.duration) &&
          p.seconds <= p.duration + 1 &&
          p.duration > 0 &&
          p.duration < 86400 &&
          typeof p.finished === 'boolean' &&
          Number.isFinite(p.updated),
      )
      .slice(0, 150);
  } catch {
    return [];
  }
}
export function remember(key: string | null, p: Continue) {
  if (!key) return;
  try {
    localStorage.setItem(
      key,
      JSON.stringify([p, ...restore(key).filter((x) => x.uid !== p.uid)].slice(0, 150)),
    );
  } catch {
    /* Private mode can disallow persistence. */
  }
}
export function continuation(episodes: Catalog['episodes'], progress?: Continue) {
  const start = Math.max(
    0,
    episodes.findIndex((e) => e.lines > 0),
  );
  if (!progress || !episodes[progress.index]?.lines) return { index: start, seconds: 0 };
  if (progress.finished && episodes[progress.index + 1]?.lines)
    return { index: progress.index + 1, seconds: 0 };
  return {
    index: progress.index,
    seconds:
      !progress.finished && progress.seconds >= 2 && progress.seconds < progress.duration - 1
        ? progress.seconds
        : 0,
  };
}
