import type { Catalog, Kind, Media, Ticket, Matches } from './model';

const nonce = document.querySelector<HTMLMetaElement>('meta[name="meridian-vod"]')?.content || '';
const headers = { 'Content-Type': 'application/json', 'X-Meridian-VOD': nonce };
async function post<T>(action: string, payload: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch('/api/' + action, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) {
    const failure = await res.json().catch(() => null);
    throw new Error(
      failure?.message ||
        (res.status === 413 ? '片单超过大小限制，请减少条目。' : '验证服务不可用，请重新打开验证版。'),
    );
  }
  return res.json();
}
export const inspect = (kind: Kind, value: string, signal: AbortSignal) =>
  post<Catalog>('inspect', { kind, value }, signal);
export const search = (value: string, keyword: string, signal: AbortSignal) =>
  post<Matches>('search', { value, keyword }, signal);
export const combine = (id: string, indexes: number[], signal: AbortSignal) =>
  post<Catalog>('combine', { id, indexes }, signal);
export const probe = (id: string, index: number, line: number, signal: AbortSignal) =>
  post<Media>('probe', { id, index, line }, signal);
export async function play(id: string, index: number, line: number, height: number) {
  const data = await post<Ticket>('play', { id, index, line, height });
  if (
    !/^[a-f0-9]{32}$/.test(data.ticket) ||
    !['mp4', 'hls'].includes(data.format) ||
    data.url !== '/media/' + data.ticket + '/0.' + (data.format === 'mp4' ? 'mp4' : 'm3u8')
  )
    throw new Error('无效的播放会话。');
  return data;
}
export function release(ticket: string) {
  void fetch('/api/stop', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ticket }),
    keepalive: true,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  }).catch(() => {});
}
export function message(e: unknown) {
  return e instanceof Error && !(e instanceof TypeError) ? e.message : '验证服务已关闭或连接中断。';
}
