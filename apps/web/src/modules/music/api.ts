import { api } from '../../lib/api';
import { apiUrl, request, toQuery } from '../../lib/http';
import { getRuntime } from '../../lib/runtime';
import type { Browse, Job, Library, Page, SourceDraft, Track } from './model';
const base = '/api/music/';
const write = <T>(path: string, body: unknown, method: 'POST' | 'DELETE' = 'POST') =>
  request<T>(base + path, { method, body });
const params = (track: Track, workspace: string) => ({
  w: workspace,
  id: track.id,
  v: track.version,
  source: track.source,
});
export const musicApi = {
  library: (signal?: AbortSignal) => request<Library>(base + 'library', { signal }),
  tracks: (filter: Browse, signal?: AbortSignal) => request<Page>(base + 'tracks' + toQuery(filter), { signal }),
  addFolder: (path: string) => write<{ id: string }>('folders', { path }),
  removeFolder: (id: string) => write('folders/' + encodeURIComponent(id), undefined, 'DELETE'),
  scan: (cancel = false) => write('scan', { cancel }),
  watch: (enabled: boolean) => write('watch', { enabled }),
  source: (draft: SourceDraft) => write<{ id: string }>('sources', draft),
  removeSource: (id: string) => write('sources/' + encodeURIComponent(id), undefined, 'DELETE'),
  online: (source: string, q: string, page = 0, signal?: AbortSignal, channel = '', refresh = false) =>
    request<Page>(
      base + 'sources/' + encodeURIComponent(source) + '/tracks' + toQuery({ q, page, channel, refresh }),
      { signal },
    ),
  media: (track: Track, workspace: string, kind: 'audio' | 'cover' | 'download' = 'audio', size?: number) => {
    if (track.source === 'file') return api.files.rawUrl(track.id, { download: kind === 'download' });
    if (track.source === 'device') return '';
    return apiUrl(base + 'media', {
      ...params(track, workspace),
      kind,
      size,
      token: getRuntime().token || undefined,
    });
  },
  lyrics: (track: Track, workspace: string, signal?: AbortSignal) => {
    if (track.lyric || track.source === 'file' || track.source === 'device')
      return Promise.resolve(track.lyric || null);
    return request<{ text: string | null }>(base + 'lyrics' + toQuery(params(track, workspace)), { signal }).then(
      (r) => r.text,
    );
  },
};
export const jobsApi = __DOWNLOADS__
  ? {
      list: (signal?: AbortSignal) => request<Job[]>(base + 'jobs', { signal }),
      bandwidth: (signal?: AbortSignal) => request<{ kib: number }>(base + 'jobs/bandwidth', { signal }),
      setBandwidth: (kib: number) => write<{ kib: number }>('jobs/bandwidth', { kib }),
      start: (t: Track, directory: string) =>
        write<{ id: string }>('jobs', { source: t.source, id: t.id, version: t.version, directory }),
      control: (id: string, action: 'pause' | 'resume' | 'cancel' | 'forget') =>
        write('jobs/' + encodeURIComponent(id) + '/' + action, undefined),
    }
  : null;
