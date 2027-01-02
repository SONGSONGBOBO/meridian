import { isTrack, isPersistent, trackKey, type Track, type Source } from './model.ts';

// Both directions use this allowlist. File paths, auth headers, source URLs,
// object URLs, embedded lyrics and device-only handles never enter a playlist.
function publicTrack(t: Track): Track {
  return {
    id: t.id,
    source: t.source,
    version: t.version,
    title: t.title.slice(0, 256),
    artist: t.artist.slice(0, 256),
    album: t.album.slice(0, 256),
    albumArtist: t.albumArtist.slice(0, 256),
    quality: t.quality.slice(0, 100),
    recording: t.recording.slice(0, 256),
    disc: Number.isSafeInteger(t.disc) ? t.disc : 0,
    number: Number.isSafeInteger(t.number) ? t.number : 0,
    duration: Math.max(0, Math.min(t.duration, 604800)),
    cover: t.cover === true,
    playable: true,
    downloadable: t.downloadable === true,
  };
}
export function exportList(name: string, items: Track[], workspace: string) {
  const tracks = items.filter((t) => isPersistent(t) && t.playable).map(publicTrack);
  return JSON.stringify({ format: 'meridian.music/1', workspace, name, tracks }, null, 2);
}
export function importList(json: string, workspace: string, sources: Source[]) {
  if (json.length > 4 * 1024 ** 2) throw new Error('歌单文件过大');
  const raw = JSON.parse(json);
  if (
    raw?.format !== 'meridian.music/1' ||
    !Array.isArray(raw.tracks) ||
    raw.tracks.length > 3000 ||
    typeof raw.name !== 'string' ||
    !raw.name.trim()
  )
    throw new Error('请选择 Meridian 导出的歌单，最多 3000 首');
  if (raw.workspace !== workspace) throw new Error('这份歌单属于另一台主机或另一个共享目录');
  const items = new Map<string, Track>();
  for (const t of raw.tracks) {
    if (!isTrack(t) || !t.playable || !t.id || t.id.length > 256 || t.version.length > 128) continue;
    const online = sources.find((v) => t.source === v.id && v.enabled && t.version === v.revision);
    if (!online && (t.source !== 'host' || !/^\d+$/.test(t.id) || !/^\d+-\d+$/.test(t.version))) continue;
    const track = publicTrack(t);
    if (online && !online.downloads) track.downloadable = false;
    items.set(trackKey(track), track);
  }
  if (raw.tracks.length && !items.size) throw new Error('没有可用的曲目，先检查音乐源及访问权限');
  return {
    name: raw.name.trim().slice(0, 60) as string,
    items: [...items.values()],
    skipped: raw.tracks.length - items.size,
  };
}
