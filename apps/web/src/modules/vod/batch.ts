// Interpret only a small declarative subset. Remote code, parser hooks,
// spider extensions, credentials and imported device grants never run.
import { blank, input, kinds, type Draft, type SourceKind } from './model.ts';

export interface Candidate {
  number: number;
  name: string;
  detail: string;
  draft?: Draft;
  reason?: string;
}
type Dict = Record<string, unknown>;
function record(o: unknown): o is Dict {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}
const safeKey = (raw: unknown, defaultName: string) =>
  typeof raw === 'string' ? raw.trim().slice(0, 64) : defaultName;
export function candidates(raw: string, existing: string[]): Candidate[] {
  if (new TextEncoder().encode(raw).length > 4194304) throw new Error('配置文件超过 4 MiB。');
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法读取 JSON，请检查配置格式。');
  }
  const sites = record(json) && Array.isArray(json.sites);
  const rows = Array.isArray(json) ? json : record(json) ? (sites ? json.sites : json.sources) : null;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500)
    throw new Error('需要包含 1–500 项的 sources 或 sites 数组。单部作品请用「添加影视源」。');
  const names = new Set(existing.map((s) => s.trim().toLowerCase()));
  const addresses = new Set<string>();
  return rows.map((raw, i) => {
    const number = i + 1;
    const o = record(raw) ? raw : {};
    const name = safeKey(o.name, '来源 ' + number);
    const reject = (reason: string): Candidate => ({ number, name, detail: '', reason });
    if (!record(raw) || !name) return reject('缺少名称或格式错误');
    if (
      [
        'ext',
        'spider',
        'jar',
        'script',
        'headers',
        'header',
        'cookie',
        'playUrl',
        'password',
        'authorization',
      ].some((k) => o[k])
    )
      return reject('含插件、请求头、凭据或自定义解析');
    let kind: SourceKind,
      url = '',
      text = '';
    if (sites || o.api) {
      if (o.type !== 0 && o.type !== 1 && o.type !== '0' && o.type !== '1')
        return reject('仅支持标准 CMS 类型 0 和 1');
      kind = Number(o.type) === 0 ? 'xml' : 'cms';
      if (typeof o.api !== 'string') return reject('缺少接口地址');
      url = o.api;
    } else if (Array.isArray(o.list) || Array.isArray(o.items) || Array.isArray(o.episodes)) {
      kind = 'inline';
      text = JSON.stringify(o.list || o.items ? { list: o.list ?? o.items } : o);
    } else if (o.kind === 'inline' && typeof o.text === 'string') {
      kind = 'inline';
      text = o.text;
    } else if (typeof o.endpoint === 'string' || typeof o.url === 'string') {
      kind = o.kind === 'xml' ? 'xml' : o.kind === 'subscription' ? 'subscription' : 'cms';
      if (o.kind !== undefined && !['cms', 'xml', 'subscription'].includes(String(o.kind)))
        return reject('不支持的来源类型');
      url = String(o.endpoint ?? o.url);
    } else return reject('缺少标准片单或接口');
    if (o.lan) return reject('内网地址需要在添加来源时单独确认');
    if (kind !== 'inline') {
      try {
        const u = new URL(url);
        if (
          u.protocol !== 'https:' ||
          u.port ||
          u.hash ||
          u.username ||
          u.password ||
          u.hostname.endsWith('.local') ||
          u.hostname === 'localhost' ||
          /^(?:\d+\.|127\.|0\.|\[)/.test(u.hostname)
        )
          return reject('需要不含账号的公网 HTTPS 域名');
        if (
          kind !== 'subscription' &&
          !/\/api\.php\/provide\/vod\/?$/i.test(u.pathname) &&
          (sites || o.api)
        )
          return reject('非标准 CMS 路径，请单独确认');
        if (kind !== 'subscription') {
          for (const p of ['wd', 'pg', 'ac', 'at', 'ids', 'pagesize']) u.searchParams.delete(p);
        }
        if (
          [...u.searchParams.keys()].some((k) => /token|password|authorization|cookie|secret/i.test(k))
        )
          return reject('链接含敏感参数，请单独配置');
        url = u.toString();
      } catch {
        return reject('地址格式错误');
      }
    }
    if (names.has(name.toLowerCase())) return reject('名称已使用');
    if (url && addresses.has(url)) return reject('配置内地址重复');
    const d = blank(kind);
    d.text = text;
    Object.assign(d.config, { name, url, priority: typeof o.priority === 'number' ? o.priority : 50 });
    const draft = input(d);
    if (typeof draft === 'string') return reject(draft);
    names.add(name.toLowerCase());
    if (url) addresses.add(url);
    return { number, name, draft, detail: kinds[kind] + (url ? ' · ' + new URL(url).hostname : '') };
  });
}
