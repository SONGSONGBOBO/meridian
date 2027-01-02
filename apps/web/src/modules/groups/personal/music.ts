import type { Track } from '../../music/model';
import type { Replica } from './replica';
import { musicKey } from './protocol.ts';

export function resumeAudio(data: Replica, track: Track) {
  const key = musicKey(track);
  if (!key) return 0;
  const saved = data.get('playback', key)?.value;
  if (!saved || saved.seconds < 3 || saved.seconds >= saved.duration - 2) return 0;
  if (track.duration > 0 && Math.abs(track.duration - saved.duration) > 2) return 0;
  return saved.seconds;
}

export function saveAudio(data: Replica, track: Track, seconds: number, guard: number) {
  const key = musicKey(track);
  if (!key || track.duration <= 0 || !Number.isFinite(seconds)) return;
  const duration = track.duration;
  const at = seconds >= duration - 2 ? 0 : Math.max(0, seconds);
  data.put('playback', key, { seconds: at, duration }, guard);
}

export function resolveMusic(
  data: Replica,
  known: Map<string, Track>,
  kind: 'favorite' | 'history',
  current: Track[],
) {
  const device = current.filter((t) => !musicKey(t));
  const tracks = data.items(kind).flatMap((row) => {
    const item = row.value?.media === 'music' && known.get(row.key);
    return item ? [item] : [];
  });
  return [...device, ...tracks].slice(0, kind === 'favorite' ? 3000 : 150);
}
