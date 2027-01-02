import type { Share, Source, SourceInput, SourceKind } from './types';

export const maxFileSize = 16 * 1024 * 1024;
// Do not turn a small compressed schedule into an unbounded allocation in a
// TV browser. Enforce the byte budget before appending each decompressed chunk.
export async function readSourceFile(file: Blob, limit = maxFileSize): Promise<string> {
  if (file.size > limit) throw new RangeError('file');
  const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) return utf8.decode(await file.arrayBuffer());
  if (typeof DecompressionStream === 'undefined') throw new Error('no-gzip');
  const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let count = 0;
  const text: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > limit) throw new RangeError('expanded');
      text.push(utf8.decode(value, { stream: true }));
    }
    text.push(utf8.decode());
    return text.join('');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export const kindLabel: Record<SourceKind, string> = {
  list: '本地频道', subscription: '频道订阅', guide: 'XMLTV 节目单', xtream: 'Xtream',
};
export const shareLabel: Record<Share, string> = {
  private: '仅主机', selected: '指定设备', all: '所有授权设备',
};
export type ImportMethod = 'link' | 'file' | 'paste' | 'xtream';
export type ContentKind = 'channels' | 'guide' | 'single';
export interface SourceDraft {
  name: string;
  method: ImportMethod;
  content: ContentKind;
  url: string;
  text: string;
  username: string;
  password: string;
  refreshHours: number;
  share: Share;
  devices: string[];
  direct: boolean;
  lan: boolean;
  enabled: boolean;
}

export function initialSource(source?: Source, guide = false): SourceDraft {
  return {
    name: source?.name ?? '',
    method: source?.kind === 'xtream' ? 'xtream' : source && !source.url ? 'file' : 'link',
    content: source?.kind === 'guide' || guide ? 'guide' : 'channels',
    url: source?.url ?? '', text: '', username: '', password: '',
    refreshHours: source?.refreshHours ?? 24, share: source?.share ?? 'private',
    devices: source?.devices ?? [], direct: source?.direct ?? false, lan: source?.lan ?? false,
    enabled: source?.enabled ?? true,
  };
}

export function detectContent(text: string, fileName = ''): ContentKind {
  return /\.(?:xml|xmltv)(?:\.gz)?$/i.test(fileName) || /<tv(?:\s|>)/i.test(text.slice(0, 4096)) ? 'guide' : 'channels';
}

export function sourceKind(draft: SourceDraft): SourceKind {
  if (draft.method === 'xtream') return 'xtream';
  if (draft.content === 'guide') return 'guide';
  return draft.method === 'link' && draft.content !== 'single' ? 'subscription' : 'list';
}

// Early, actionable feedback only. DNS, IP ranges, redirects and related
// resources are always validated by the host's network policy.
export function addressIssue(url: string, kind: SourceKind, lan: boolean) {
  if (!url || /[\s\\\u0000-\u001f]/.test(url)) return '请填写完整地址，不要包含空格或换行。';
  let parsed: URL;
  try { parsed = new URL(url); } catch { return '请填写完整的来源地址。'; }
  if (parsed.username || parsed.password) return '请勿在地址中包含账号和密码。';
  const http = ['http:', 'https:'].includes(parsed.protocol);
  if (!http && kind !== 'list') return '请使用 HTTP 或 HTTPS 地址。';
  if (!http && !['rtsp:', 'rtmp:', 'udp:', 'rtp:', 'srt:'].includes(parsed.protocol)) {
    return '不支持此协议，请使用 HTTP、HTTPS、UDP、RTP、RTSP、RTMP 或 SRT。';
  }
  if (parsed.hash || !parsed.hostname || parsed.port === '0') return '请检查地址，移除片段标记并填写有效主机和端口。';
  const local = /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[(?:::1\]|f[cd]))/i.test(parsed.hostname);
  if ((!http || local) && !lan) return '此地址需要局域网访问。请先确认来源可信，再开启该来源的局域网选项。';
  if (!http && parsed.search) return '内网流地址不能附加协议参数。';
  if (kind === 'xtream' && parsed.search) return '请只填 Xtream 服务地址，移除查询参数。';
  if (kind === 'xtream' && !local && parsed.protocol !== 'https:') return '公网 Xtream 服务需使用 HTTPS 地址。';
  return '';
}

export function sourceInput(draft: SourceDraft, existing?: Source): SourceInput | string {
  const kind = sourceKind(draft);
  const { method, share, devices, enabled, lan } = draft;
  const network = method === 'link' || method === 'xtream';
  const refresh = network && kind !== 'list';
  const name = draft.name.trim();
  if (!name || name.length > 128) return '请填写不超过 128 字的名称。';
  if (share === 'selected' && !devices.length) return '请至少选择一台设备，或改为仅主机。';
  if (refresh && (!Number.isInteger(draft.refreshHours) || draft.refreshHours < 0 || draft.refreshHours > 8760)) {
    return '自动更新间隔应为 0 至 8760 小时，0 表示只手动更新。';
  }
  const result: SourceInput = {
    name, kind, enabled, lan, share, devices: share === 'selected' ? devices : [],
    refreshHours: refresh ? draft.refreshHours : 0,
    direct: kind !== 'xtream' && kind !== 'guide' && draft.direct,
  };
  if (network) {
    const url = draft.url.trim();
    const issue = addressIssue(url, kind, lan);
    if (issue) return issue;
    if (kind === 'xtream') {
      if (existing?.url !== url && (!draft.username.trim() || !draft.password)) {
        return '新服务地址需要重新输入账号和密码。';
      }
      if (draft.username.trim()) result.username = draft.username.trim();
      if (draft.password) result.password = draft.password;
    }
    if (kind === 'list') result.text = '#EXTM3U\n#EXTINF:-1,' + name + '\n' + url;
    else result.url = url;
  } else if (!existing) {
    const text = draft.text.trim();
    if (!text) return method === 'file' ? '请选择一个频道或节目单文件。' : '请粘贴频道列表、直播地址或节目单。';
    if (new TextEncoder().encode(text).byteLength > maxFileSize) return '请将内容拆分为不超过 16 MiB 的文件。';
    if (kind === 'list' && /^#EXT-X-/im.test(text)) return '这是 HLS 播放清单，请改为添加原始直播地址。';
    if (kind === 'list' && method === 'paste' && /^[a-z]+:\/\/\S+$/i.test(text)) {
      const issue = addressIssue(text, kind, lan);
      if (issue) return issue;
      result.text = '#EXTM3U\n#EXTINF:-1,' + name + '\n' + text;
    } else result.text = text;
  }
  return result;
}

export function sourcePatch(input: SourceInput, before: Source) {
  const { kind: _kind, text: _text, ...fields } = input;
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(before[key as keyof Source])));
}
