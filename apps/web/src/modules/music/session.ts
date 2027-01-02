import { createStore } from 'zustand/vanilla';
import { toast } from 'sonner';
import { getRuntime } from '../../lib/runtime';
import type { SystemInfo } from '../../lib/types';
import { errorMessage } from '../../lib/http';
import type { Equalizer, Tone } from './equalizer';
import { musicApi } from './api';
import { createPersonal, loadPreferences, savePreferences, offlineLibrary, type Preferences } from './personal';
import { moveInQueue, trackKey, sameRecording, shuffled, type Library, type Track } from './model';
import { enrich, localTags, selectedFiles } from './local';
import type { Replica } from '../groups/personal/replica';
import { musicKey, prefKey } from '../groups/personal/protocol';
import { resumeAudio, saveAudio } from '../groups/personal/music';

export interface Playback extends Omit<Preferences, 'time'> {
  current?: Track;
  pending?: Track;
  playing: boolean;
  waiting: boolean;
  error: string;
  stopAt: number;
  loopStart?: number;
  loopEnd?: number;
  compact: boolean;
  panel: 'art' | 'lyrics' | 'queue' | 'options';
  fade: number;
  sink: string;
  tone: Tone | null;
}
export type Clock = { time: number; duration: number; buffered: number };
type Slot = { audio: HTMLAudioElement; url?: string; art?: string };
const clearSlot = (slot?: Slot) => {
  if (!slot) return;
  const audio = slot.audio;
  audio.onerror =
    audio.onended =
    audio.onpause =
    audio.onplay =
    audio.onplaying =
    audio.onwaiting =
    audio.ontimeupdate =
    audio.onloadedmetadata =
    audio.ondurationchange =
    audio.onprogress =
    audio.onseeked =
    audio.oncanplay =
      null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (slot.url) URL.revokeObjectURL(slot.url);
  if (slot.art) URL.revokeObjectURL(slot.art);
};
const message = (e: unknown) => {
  if (e instanceof DOMException) {
    if (e.name === 'NotAllowedError') return '系统限制自动播放，请点播放键继续';
    if (e.name === 'NotSupportedError') return '无法解码此版本，请切换格式或来源';
  }
  return errorMessage(e);
};
function canSetVolume() {
  // Some mobile engines expose volume but only allow hardware buttons to change it.
  const probe = document.createElement('audio');
  try {
    probe.volume = 0.5;
    return Math.abs(probe.volume - 0.5) < 0.01;
  } catch {
    return false;
  }
}
function buffered(audio: HTMLAudioElement) {
  try {
    for (let i = 0; i < audio.buffered.length; i++) {
      if (audio.buffered.start(i) <= audio.currentTime && audio.buffered.end(i) > audio.currentTime)
        return audio.buffered.end(i);
    }
  } catch {
    /* removed by browser */
  }
  return 0;
}

export class MusicSession {
  readonly state;
  readonly versions = createStore<{ rows: Map<string, Track[]> }>(() => ({ rows: new Map() }));
  readonly clock;
  readonly personal;
  readonly offline;
  readonly workspace: string;
  readonly scope: string;
  readonly binding?: string;
  private replica?: Replica;
  private playGuard = 0;
  readonly lyricOffsets = new Map<string, number>();
  readonly softwareVolume = canSetVolume();
  readonly life = new AbortController();
  browser: { area: string; section: string; source: string; term: string; top: number } = {
    area: 'discover',
    section: 'all',
    source: 'all',
    term: '',
    top: 0,
  };
  private active?: Slot;
  private disconnected = false;
  private eq?: Equalizer;
  private pending?: Slot;
  private tail?: Slot;
  private prefetch?: Slot & { key: string };
  private serial = 0;
  private traversal: number[] = [];
  private backward: number[] = [];
  private nextOverride = false;
  private requested = -1;
  private timer = 0;
  private fadeTimer = 0;
  private channel?: BroadcastChannel;
  private mediaOwner = false;
  private resumeAfter?: WeakSet<HTMLMediaElement>;
  private importTask = new AbortController();
  private writeTimer = 0;
  private lastSave = 0;
  private storedQueue?: Track[];
  private fadeAttempted = false;
  private storedPosition = 0;
  private loadingTimeout = 0;
  private ownMediaActions: MediaSessionAction[] = [];
  private mediaSecond = -1;

  constructor(system: SystemInfo, library: Library, personal?: { data: Replica; binding: string }) {
    this.workspace = system.workspaceId;
    this.binding = personal?.binding;
    this.replica = personal?.data;
    const rt = getRuntime();
    this.scope =
      'meridian.music.v1.' +
      JSON.stringify([
        rt.desktop ? 'desktop' : rt.apiBase || location.origin,
        library.collection.key,
        library.device || (library.admin ? 'host' : 'fixed'),
      ]) + (this.binding ? '.personal.' + this.binding : '');
    this.personal = createPersonal(this.scope, this.replica);
    this.offline = offlineLibrary(this.scope);
    const { time, ...prefs } = loadPreferences(this.scope);
    const settings = this.replica?.get('preference', prefKey('music'))?.value;
    if (settings && 'shuffle' in settings) {
      prefs.rate = settings.rate;
      prefs.shuffle = settings.shuffle;
      prefs.repeat = settings.repeat;
    }
    if (!this.softwareVolume) {
      prefs.muted ||= prefs.volume === 0;
      prefs.volume = 1;
    }
    const current = prefs.queue[prefs.index];
    this.storedPosition = current ? this.replica ? resumeAudio(this.replica, current) : time : 0;
    this.state = createStore<Playback>(() => ({
      ...prefs,
      current,
      playing: false,
      waiting: false,
      error: '',
      stopAt: 0,
      compact: false,
      panel: 'art',
      fade: 0,
      sink: '',
      tone: null,
    }));
    this.clock = createStore<Clock>(() => ({
      time: this.storedPosition,
      duration: current?.duration || 0,
      buffered: 0,
    }));
    const { signal } = this.life;
    const replica = this.replica;
    if (replica) {
      const unsubscribe = this.state.subscribe((next, prev) => {
        if (next.rate === prev.rate && next.shuffle === prev.shuffle && next.repeat === prev.repeat) return;
        replica.put('preference', prefKey('music'), { rate: next.rate, shuffle: next.shuffle, repeat: next.repeat });
      });
      signal.addEventListener('abort', unsubscribe, { once: true });
      const wanted = new Set((['favorite', 'history'] as const)
        .flatMap(kind => replica.items(kind).filter(row => row.value?.media === 'music').map(row => row.key)));
      if (library.collection.count && wanted.size) {
        void this.restoreLibrary(signal, wanted).catch(() => { /* Also match tracks as the library is browsed. */ });
      }
    }
    document.addEventListener('playing', this.externalStarted, { capture: true, signal });
    document.addEventListener('volumechange', this.externalStarted, { capture: true, signal });
    document.addEventListener('ended', this.externalEnded, { capture: true, signal });
    document.addEventListener('visibilitychange', this.visibility, { signal });
    window.addEventListener('pagehide', this.persist, { signal });
    window.addEventListener('meridian:workspace-changed', this.dispose, { signal });
    window.addEventListener('meridian:unauthorized', this.dispose, { signal });
    try {
      this.channel = new BroadcastChannel(this.scope);
      this.channel.onmessage = (ev) => {
        if (ev.data === 'playing' && (this.pending || this.state.getState().playing)) this.pause();
      };
    } catch {
      /* isolated webview */
    }
    void this.offline
      .list()
      .then((offline) => {
        if (!signal.aborted) this.personal.store.setState({ offline });
      })
      .catch(() => {});
    this.resetOrder();
  }

  private async restoreLibrary(signal: AbortSignal, wanted: Set<string>) {
    let offset = 0;
    while (wanted.size && !signal.aborted) {
      const page = await musicApi.tracks({ offset, limit: 100 }, signal);
      if (signal.aborted) return;
      const matches = page.items.filter(track => {
        const key = musicKey(track);
        return key && wanted.delete(key);
      });
      if (matches.length) this.personal.match(matches);
      if (!page.more || !page.items.length) return;
      offset += page.items.length;
    }
  }

  private visibility = () => {
    if (document.hidden) {
      this.persist();
      this.releasePrefetch();
    } else if (this.active) this.updateClock(this.active.audio);
  };
  private position() {
    const seconds = this.active?.audio.currentTime;
    return seconds != null && Number.isFinite(seconds) ? seconds : this.clock.getState().time;
  }
  setDisconnected(value: boolean) {
    this.disconnected = value;
    if (!value) return;
    this.abortCandidate();
    this.releasePrefetch();
    this.finishFade();
    if (this.active && !this.active.url) {
      this.pause();
      this.clearMedia();
      this.eq?.detach(this.active.audio);
      clearSlot(this.active);
      this.active = undefined;
    }
  }
  private externalStarted = (e: Event) => {
    const media = e.target;
    if (!(media instanceof HTMLMediaElement) || media.muted || media.volume === 0 || media === this.active?.audio)
      return;
    if (e.type === 'volumechange' && (media.paused || media.ended || media.readyState < 2)) return;
    if (this.state.getState().playing || this.pending || this.resumeAfter) {
      if (this.state.getState().playing || this.pending) this.pause();
      // Closing another module's preview need not fire ended. Do not retain
      // that detached video, its listeners, or the rest of the old page.
      this.resumeAfter = new WeakSet([media]);
    }
    this.clearMedia();
  };
  private externalEnded = (e: Event) => {
    if (e.target instanceof HTMLMediaElement && this.resumeAfter?.has(e.target)) {
      this.resumeAfter = undefined;
      void this.resume();
    }
  };
  private persist = () => {
    clearTimeout(this.writeTimer);
    const { queue, index, volume, muted, shuffle, rate, repeat } = this.state.getState();
    const current = this.state.getState().current;
    if (this.replica && this.active && current) saveAudio(this.replica, current, this.position(), this.playGuard);
    savePreferences(
      this.scope,
      {
        queue,
        index,
        volume,
        muted,
        shuffle,
        rate,
        repeat,
        time: this.position(),
      },
      queue !== this.storedQueue,
    );
    this.storedQueue = queue;
    this.lastSave = Date.now();
  };
  private saveSoon() {
    clearTimeout(this.writeTimer);
    this.writeTimer = window.setTimeout(this.persist, 300);
  }
  dispose = () => {
    if (this.life.signal.aborted) return;
    this.persist();
    this.life.abort();
    this.importTask.abort();
    clearTimeout(this.timer);
    clearTimeout(this.writeTimer);
    this.abortCandidate();
    this.finishFade();
    this.releasePrefetch();
    clearSlot(this.active);
    this.active = undefined;
    this.channel?.close();
    this.clearMedia();
    this.eq?.close();
    this.eq = undefined;
  };

  private setPlaybackState(status: MediaSessionPlaybackState) {
    if (this.mediaOwner && navigator.mediaSession)
      try {
        navigator.mediaSession.playbackState = status;
      } catch {
        /* optional */
      }
  }
  private claimMedia(t: Track) {
    this.channel?.postMessage('playing');
    if (!('mediaSession' in navigator)) return;
    this.mediaOwner = true;
    this.mediaSecond = -1;
    try {
      // Never publish a server URL containing a bearer token to OS controls.
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist,
        album: t.album,
        artwork: t.picture?.startsWith('blob:') ? [{ src: t.picture }] : [],
      });
    } catch {
      /* optional */
    }
    const on = (action: MediaSessionAction, fn: MediaSessionActionHandler) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
        if (!this.ownMediaActions.includes(action)) this.ownMediaActions.push(action);
      } catch {
        /* OS may not support individual hardware keys */
      }
    };
    on('play', () => void this.resume());
    on('pause', () => this.pause());
    on('nexttrack', () => void this.advance(1));
    on('previoustrack', () => void this.advance(-1));
    on('seekto', (e) => this.seek(e.seekTime ?? 0));
    on('seekbackward', (e) => this.seek(this.position() - (e.seekOffset ?? 10)));
    on('seekforward', (e) => this.seek(this.position() + (e.seekOffset ?? 10)));
    on('stop', () => {
      this.pause();
      this.seek(0);
    });
    this.setPlaybackState('playing');
  }
  private clearMedia() {
    if (!this.mediaOwner || !navigator.mediaSession) return;
    this.setPlaybackState('none');
    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.setPositionState();
    } catch {
      /* optional */
    }
    for (const a of this.ownMediaActions)
      try {
        navigator.mediaSession.setActionHandler(a, null);
      } catch {
        /* optional */
      }
    this.ownMediaActions = [];
    this.mediaOwner = false;
  }
  private updateClock(el: HTMLAudioElement) {
    const d = Number.isFinite(el.duration) ? el.duration : 0;
    const t = el.currentTime || 0;
    const s = this.state.getState();
    if (s.loopStart != null && s.loopEnd != null && t >= s.loopEnd) {
      el.currentTime = s.loopStart;
      return;
    }
    // Hidden tabs keep native audio, media keys and resume checkpoints active.
    // Avoid repainting the timeline or following lyrics while no UI is visible.
    const previous = this.clock.getState();
    if (!document.hidden || el.paused || previous.duration !== d) {
      const end = buffered(el);
      if (previous.time !== t || previous.duration !== d || previous.buffered !== end)
        this.clock.setState({ time: t, duration: d, buffered: end });
    }
    if (this.mediaOwner && d && this.mediaSecond !== Math.floor(t)) {
      this.mediaSecond = Math.floor(t);
      try {
        navigator.mediaSession.setPositionState({
          duration: d,
          position: Math.min(t, d),
          playbackRate: el.playbackRate,
        });
      } catch {
        /* optional */
      }
    }
    if (!el.paused && Date.now() - this.lastSave > 15000) this.persist();
    if (!d || el.paused || s.pending || s.repeat === 'one' || s.loopStart != null) return;
    const remaining = (d - t) / s.rate;
    if (
      remaining > 0 &&
      remaining < 12 &&
      !this.disconnected &&
      !this.prefetch &&
      !document.hidden &&
      !s.shuffle &&
      !(navigator as Navigator & { connection?: { saveData: boolean } }).connection?.saveData
    ) {
      const next = s.queue[s.index + 1];
      if (next && (next.source === 'host' || next.file)) {
        const audio = new Audio();
        audio.preload = 'metadata';
        if (getRuntime().desktop) audio.crossOrigin = 'anonymous';
        const url = next.file ? URL.createObjectURL(next.file) : undefined;
        audio.src = url || musicApi.media(next, this.workspace);
        this.prefetch = { audio, url, key: JSON.stringify([trackKey(next), next.version]) };
      }
    }
    if (
      s.fade &&
      remaining <= s.fade &&
      remaining > 0.4 &&
      !this.fadeAttempted &&
      s.queue.length > 1 &&
      d / s.rate > s.fade * 2 &&
      (s.index < s.queue.length - 1 || s.repeat === 'all' || (s.shuffle && this.traversal.length > 0))
    ) {
      this.fadeAttempted = true;
      void this.advance(1, true, remaining);
    }
  }
  private bind(slot: Slot) {
    const el = slot.audio;
    el.ontimeupdate = el.onseeked = el.onprogress = el.ondurationchange = () => this.updateClock(el);
    el.onplaying = () => this.state.setState({ playing: true, waiting: false, error: '' });
    el.onwaiting = () => this.state.setState({ waiting: true });
    el.onpause = () => {
      this.state.setState({ playing: false, waiting: false });
      this.setPlaybackState('paused');
      this.saveSoon();
    };
    el.onended = () => {
      if (this.pending) return;
      if (this.replica) this.persist();
      void this.advance(1, true);
    };
    el.onerror = () => {
      this.state.setState({ playing: false, waiting: false, error: '播放中断，请重试或切换来源' });
      this.setPlaybackState('paused');
    };
  }
  private releasePrefetch() {
    clearSlot(this.prefetch);
    this.prefetch = undefined;
  }
  private abortCandidate() {
    this.serial++;
    this.requested = -1;
    clearTimeout(this.loadingTimeout);
    clearSlot(this.pending);
    this.pending = undefined;
    if (this.state.getState().pending) this.state.setState({ pending: undefined });
  }
  cancelSwitch() {
    this.abortCandidate();
  }
  private finishFade() {
    clearInterval(this.fadeTimer);
    this.eq?.detach(this.tail?.audio);
    clearSlot(this.tail);
    this.tail = undefined;
    if (this.active && this.softwareVolume) this.active.audio.volume = this.state.getState().volume;
  }
  // Keep the current audio element and queue committed until the candidate can play.
  private async switchTo(t: Track, index: number, queue?: Track[], start = 0, fade = 0) {
    if (this.life.signal.aborted || !t.playable) return false;
    if (this.replica && this.active) this.persist();
    const guard = this.replica?.guard() ?? 0;
    this.abortCandidate();
    this.resumeAfter = undefined;
    const id = this.serial;
    this.requested = queue ? -1 : index;
    const state = this.state.getState();
    this.state.setState({ pending: t, error: '' });
    let candidate: Slot | undefined;
    try {
      const saved = this.personal.store
        .getState()
        .offline.some((v) => trackKey(v) === trackKey(t) && v.version === t.version);
      const blob = t.file || (saved ? await this.offline.get(t) : undefined);
      if (this.disconnected && !blob) throw new Error('请先连接主机，或选择一首已离线的歌曲');
      if (id !== this.serial) return false;
      const preload = this.prefetch;
      if (preload?.key === JSON.stringify([trackKey(t), t.version]) && !saved && !preload.audio.error) {
        candidate = preload;
        this.prefetch = undefined;
      } else {
        this.releasePrefetch();
        const url = blob ? URL.createObjectURL(blob) : undefined;
        candidate = { audio: new Audio(), url };
        if (getRuntime().desktop) candidate.audio.crossOrigin = 'anonymous';
        candidate.audio.src = url || musicApi.media(t, this.workspace);
      }
      this.pending = candidate;
      const el = candidate.audio;
      el.preload = 'auto';
      el.playbackRate = state.rate;
      el.muted = state.muted;
      if (this.softwareVolume) el.volume = this.active && !this.active.audio.paused ? 0 : state.volume;
      if (state.sink && typeof el.setSinkId === 'function') await el.setSinkId(state.sink);
      if (id !== this.serial) return false;
      if (start > 0) {
        const seek = () => {
          if (Number.isFinite(el.duration) && start < el.duration - 0.1) el.currentTime = start;
        };
        if (el.readyState >= 1) seek();
        else el.onloadedmetadata = seek;
      }
      await Promise.race([
        el.play(),
        new Promise<never>((_, reject) => {
          this.loadingTimeout = window.setTimeout(
            () => reject(new Error('音频准备超时，请重试或切换来源')),
            20000,
          );
        }),
      ]);
      if (id !== this.serial) return false;
      clearTimeout(this.loadingTimeout);
      this.finishFade();
      if (this.eq && this.state.getState().tone) {
        try {
          if (this.eq) {
            await this.eq.ready();
            if (id !== this.serial) return false;
            this.eq.attach(el);
          }
        } catch {
          this.state.setState({ tone: null });
          toast('此版本不支持均衡器，已恢复原声');
        }
      }
      const old = this.active;
      this.pending = undefined;
      this.requested = -1;
      if (old && this.softwareVolume && fade > 0 && !old.audio.paused) {
        const out = old.audio;
        out.ontimeupdate =
          out.onpause =
          out.onended =
          out.onerror =
          out.onwaiting =
          out.onplaying =
          out.onprogress =
          out.ondurationchange =
          out.onseeked =
            null;
        this.tail = old;
        const then = performance.now();
        const remaining = (out.duration - out.currentTime) / Math.max(0.5, out.playbackRate);
        const seconds = Number.isFinite(remaining) ? Math.min(fade, remaining) : fade;
        this.fadeTimer = window.setInterval(() => {
          const delta = Math.min(1, (performance.now() - then) / Math.max(1, seconds * 1000));
          const volume = this.state.getState().volume;
          el.volume = volume * delta;
          out.volume = volume * (1 - delta);
          if (delta === 1 || out.ended) this.finishFade();
        }, 48);
      } else {
        this.eq?.detach(old?.audio);
        clearSlot(old);
        if (this.softwareVolume) el.volume = this.state.getState().volume;
      }
      const live = this.state.getState();
      el.playbackRate = live.rate;
      el.muted = live.muted;
      this.active = candidate;
      this.playGuard = guard;
      this.fadeAttempted = false;
      const current = {
        ...t,
        duration: Number.isFinite(el.duration) ? el.duration : t.duration,
        picture: undefined,
      };
      this.state.setState({
        current,
        queue: queue || live.queue,
        index,
        playing: !el.paused,
        pending: undefined,
        waiting: false,
        error: '',
        loopStart: undefined,
        loopEnd: undefined,
      });
      this.clock.setState({ time: el.currentTime, duration: current.duration, buffered: buffered(el) });
      this.bind(candidate);
      this.claimMedia(current);
      this.personal.remember(t, 'recent', false, guard);
      if (queue) this.resetOrder();
      this.saveSoon();
      if (t.file) void this.deviceMetadata(candidate, t.file);
      return true;
    } catch (err) {
      if (id !== this.serial) return false;
      clearTimeout(this.loadingTimeout);
      clearSlot(candidate);
      this.pending = undefined;
      this.requested = -1;
      const reason =
        t.file && err instanceof DOMException && err.name === 'NotSupportedError'
          ? '此设备无法解码本机文件，请更换格式，或在主机添加音乐目录后播放'
          : message(err);
      this.state.setState({ pending: undefined, error: reason });
      toast.error(reason);
      return false;
    }
  }
  private async deviceMetadata(slot: Slot, file: File) {
    try {
      const tags = await localTags(file, true);
      if (this.active !== slot) {
        if (tags.picture) URL.revokeObjectURL(tags.picture);
        return;
      }
      slot.art = tags.picture;
      const current = this.state.getState().current;
      if (current) {
        const updated = { ...current, ...tags, lyric: current.lyric || tags.lyric };
        this.state.setState({ current: updated });
        if (this.mediaOwner && this.state.getState().playing) this.claimMedia(updated);
      }
    } catch {
      /* player can still use file-name metadata */
    }
  }

  rememberVersions(groups: { copies: Track[] }[]) {
    const sets = groups.filter((g) => g.copies.length > 1);
    if (!sets.length) return;
    const rows = new Map(this.versions.getState().rows);
    for (const { copies } of sets.slice(0, 96)) {
      const visible = copies.slice(0, 32);
      for (const t of visible) {
        const key = trackKey(t);
        rows.delete(key);
        rows.set(key, visible);
      }
    }
    while (rows.size > 384) rows.delete(rows.keys().next().value!);
    this.versions.setState({ rows });
  }
  play(t: Track, keepTime = false) {
    const s = this.state.getState();
    if (s.current && trackKey(t) === trackKey(s.current) && t.version === s.current.version && !s.error) {
      if (s.playing) this.pause();
      else void this.resume();
      return;
    }
    const queue = [...s.queue];
    const replace = keepTime && s.current && sameRecording(t, s.current);
    let index = replace ? s.index : queue.findIndex((v) => trackKey(t) === trackKey(v));
    if (index === -1) {
      index = s.index + 1;
      queue.splice(index, 0, t);
    } else queue[index] = t;
    void this.switchTo(t, index, queue, replace ? this.clock.getState().time : this.replica ? resumeAudio(this.replica, t) : 0);
  }
  continueOnDevice(t: Track, position: number) {
    const s = this.state.getState(),
      queue = s.queue.slice();
    const index = s.index + 1;
    queue.splice(index, 0, t);
    return this.switchTo(t, index, queue, position);
  }
  playFrom(items: Track[], i: number) {
    const queue = items.filter((t) => t.playable).slice(0, 3000);
    const index = queue.indexOf(items[i]);
    if (index >= 0) void this.switchTo(queue[index], index, queue, this.replica ? resumeAudio(this.replica, queue[index]) : 0);
    else if (items[i]) this.play(items[i]);
  }
  playAll(items: Track[], random = false) {
    const queue = items.filter((t) => t.playable).slice(0, 3000);
    if (!queue.length) {
      toast('暂无可播放歌曲');
      return;
    }
    const index = random ? Math.floor(Math.random() * queue.length) : 0;
    void this.switchTo(queue[index], index, queue).then((ok) => {
      if (ok) {
        this.state.setState({ shuffle: random });
        this.resetOrder();
      }
    });
  }
  async resume() {
    const s = this.state.getState();
    this.resumeAfter = undefined;
    if (!s.current) return;
    if (!this.active || this.active.audio.error) {
      await this.switchTo(s.current, s.index, undefined, this.position());
      return;
    }
    const el = this.active.audio;
    try {
      if (this.eq) await this.eq.ready();
      await el.play();
      if (el === this.active?.audio) {
        this.claimMedia(s.current);
        this.state.setState({ playing: !el.paused, error: '' });
      }
    } catch (err) {
      if (el === this.active?.audio) toast.error(message(err));
    }
  }
  pause() {
    this.resumeAfter = undefined;
    this.abortCandidate();
    this.finishFade();
    this.active?.audio.pause();
    if (this.active) this.clock.setState({ time: this.position() });
    this.state.setState({ playing: false, waiting: false });
    this.setPlaybackState('paused');
    this.saveSoon();
  }
  toggle = () => {
    if (this.state.getState().playing || this.state.getState().pending) this.pause();
    else if (!this.state.getState().current && this.state.getState().queue.length) void this.go(0);
    else void this.resume();
  };
  close() {
    this.pause();
    this.clearMedia();
    this.releasePrefetch();
    this.eq?.detach(this.active?.audio);
    clearSlot(this.active);
    this.active = undefined;
    this.clock.setState({ time: 0, duration: 0, buffered: 0 });
    this.state.setState({
      queue: [],
      current: undefined,
      error: '',
      index: -1,
      panel: 'art',
      loopStart: undefined,
      loopEnd: undefined,
    });
    this.setTimer(0);
    this.resetOrder();
    this.persist();
  }
  seek(time: number) {
    if (!Number.isFinite(time)) return;
    const next = Math.max(0, Math.min(this.clock.getState().duration, time));
    if (this.active && Number.isFinite(this.active.audio.duration)) this.active.audio.currentTime = next;
    this.clock.setState({ time: next });
    this.fadeAttempted = false;
    this.saveSoon();
  }
  async go(index: number) {
    const s = this.state.getState();
    if (!s.queue[index]) return;
    if (index === s.index && this.active) {
      this.seek(0);
      await this.resume();
      return;
    }
    if (await this.switchTo(s.queue[index], index)) this.resetOrder();
  }
  async advance(direction: -1 | 1, auto = false, fade = 0) {
    const s = this.state.getState();
    if (!s.queue.length) return;
    const n = s.queue.length;
    if (auto && s.repeat === 'one' && s.current) {
      this.seek(0);
      await this.resume();
      return;
    }
    let next = (this.requested >= 0 ? this.requested : s.index) + direction;
    if (s.shuffle && !(this.nextOverride && direction > 0)) {
      if (direction < 0) next = this.backward.at(-1) ?? Math.max(0, s.index - 1);
      else {
        if (!this.traversal.length) {
          if (auto && s.repeat !== 'all') {
            this.pause();
            this.seek(0);
            return;
          }
          this.traversal = shuffled(n, s.index);
        }
        next = this.traversal[0] ?? s.index;
      }
    } else if (auto && next === n && s.repeat === 'off') {
      this.pause();
      this.seek(0);
      return;
    }
    next = (next + n) % n;
    if (next === s.index && this.active) {
      this.abortCandidate();
      this.seek(0);
      await this.resume();
      return;
    }
    if (await this.switchTo(s.queue[next], next, undefined, 0, fade)) {
      this.nextOverride = false;
      if (s.shuffle) {
        if (direction === 1) {
          this.backward.push(s.index);
          this.traversal = this.traversal.filter((i) => i !== next);
        } else {
          this.backward.pop();
          this.traversal.unshift(s.index);
        }
      }
    }
  }
  private resetOrder() {
    this.releasePrefetch();
    this.backward = [];
    this.nextOverride = false;
    const s = this.state.getState();
    this.traversal = s.shuffle ? shuffled(s.queue.length, s.index) : [];
  }
  enqueue(tracks: Track[], next = false) {
    const s = this.state.getState();
    const items = tracks.filter((t) => t.playable).slice(0, Math.max(0, 3000 - s.queue.length));
    if (!items.length) {
      toast('队列已满或没有可播放歌曲');
      return;
    }
    if (!s.current) {
      this.state.setState({ current: items[0], index: 0, queue: items });
      this.clock.setState({ duration: items[0].duration, time: 0 });
      this.resetOrder();
      this.saveSoon();
      toast('已加入队列，点播放开始');
      return;
    }
    this.abortCandidate();
    const queue = [...s.queue];
    queue.splice(next ? s.index + 1 : queue.length, 0, ...items);
    this.state.setState({ queue });
    this.resetOrder();
    this.nextOverride = next;
    this.saveSoon();
    toast(next ? '下一首 · ' + items[0].title : '已添加 ' + items.length + ' 首到队列');
  }
  editQueue(action: 'remove' | 'move' | 'clear', from = 0, to = 0) {
    const s = this.state.getState();
    if (!s.current) return;
    this.abortCandidate();
    if (action === 'clear') this.state.setState({ queue: [s.queue[s.index]], index: 0 });
    if (action === 'remove' && s.queue[from] && from !== s.index)
      this.state.setState({
        queue: s.queue.filter((_, i) => i !== from),
        index: from < s.index ? s.index - 1 : s.index,
      });
    if (action === 'move') {
      const { items, index } = moveInQueue(s.queue, s.index, from, to);
      this.state.setState({ queue: items, index });
    }
    this.resetOrder();
    this.saveSoon();
  }
  settings(change: Partial<Pick<Playback, 'repeat' | 'shuffle' | 'rate' | 'volume' | 'muted' | 'fade'>>) {
    this.state.setState(change);
    const s = this.state.getState();
    if (change.shuffle != null) this.resetOrder();
    if (this.active) {
      const el = this.active.audio;
      if (this.softwareVolume && !this.tail) el.volume = s.volume;
      el.muted = s.muted;
      el.playbackRate = s.rate;
      if (this.tail) this.tail.audio.muted = s.muted;
    }
    this.saveSoon();
  }
  setTimer(minutes: number) {
    clearTimeout(this.timer);
    this.state.setState({ stopAt: minutes > 0 ? Date.now() + 60000 * minutes : 0 });
    if (minutes > 0)
      this.timer = window.setTimeout(() => {
        this.pause();
        this.state.setState({ stopAt: 0 });
        toast('定时播放已结束');
      }, minutes * 60000);
  }
  setLoop() {
    const { loopStart, loopEnd } = this.state.getState(),
      at = this.position();
    if (loopEnd != null) this.state.setState({ loopStart: undefined, loopEnd: undefined });
    else if (loopStart == null) this.state.setState({ loopStart: at });
    else if (at > loopStart + 0.5) {
      this.state.setState({ loopEnd: at });
      this.seek(loopStart);
    } else toast('请将进度移到 A 点之后再设置 B 点');
  }
  async setTone(tone: Tone | null) {
    if (!tone) {
      this.eq?.configure(null);
      this.state.setState({ tone: null });
      return;
    }
    if (this.state.getState().sink) {
      toast('已指定输出设备，请先恢复系统默认输出');
      return;
    }
    if (this.eq && this.state.getState().tone) {
      this.eq.configure(tone);
      this.state.setState({ tone });
      return;
    }
    try {
      const { Equalizer } = await import('./equalizer');
      if (this.life.signal.aborted) return;
      const eq = (this.eq ??= new Equalizer());
      await eq.ready();
      if (this.life.signal.aborted) return;
      if (this.active) eq.attach(this.active.audio);
      eq.configure(tone);
      this.state.setState({ tone });
    } catch (e) {
      toast.error(message(e));
    }
  }
  async chooseSink() {
    if (this.eq) {
      toast('均衡器已连接，请使用系统声音设置切换输出');
      return;
    }
    try {
      const media = navigator.mediaDevices as MediaDevices & {
        selectAudioOutput?: () => Promise<MediaDeviceInfo>;
      };
      if (!media?.selectAudioOutput || !this.active?.audio.setSinkId)
        throw new Error('请通过系统菜单选择音频输出');
      const { deviceId } = await media.selectAudioOutput();
      await this.active?.audio.setSinkId(deviceId);
      this.state.setState({ sink: deviceId });
    } catch (e) {
      toast(message(e));
    }
  }
  openFiles(files: File[]) {
    const tracks = selectedFiles(files);
    if (!tracks.length) {
      const lrc = files.find((f) => /\.lrc$/i.test(f.name) && f.size <= 512 * 1024);
      if (lrc && this.state.getState().current) {
        this.attachLyrics(lrc, /\.(tr|zh|translated)\.lrc$/i.test(lrc.name));
        return;
      }
      toast.error('请选择音频文件或包含音频的文件夹');
      return;
    }
    const keys = new Set(tracks.map(trackKey));
    this.personal.store.setState((s) => ({
      local: [...tracks, ...s.local.filter((t) => !keys.has(trackKey(t)))].slice(0, 3000),
    }));
    this.importTask.abort();
    this.importTask = new AbortController();
    void enrich(tracks, this.importTask.signal, (updates) => {
      const changed = new Map(updates.map((t) => [trackKey(t), t]));
      const patch = (t: Track) => changed.get(trackKey(t)) || t;
      this.personal.store.setState((s) => ({ local: s.local.map(patch) }));
      const current = this.state.getState().current;
      if (current && changed.has(trackKey(current)))
        this.state.setState({
          current: {
            ...current,
            ...patch(current),
            picture: current.picture,
            duration: current.duration,
            lyricFile: current.lyricFile,
            translationFile: current.translationFile,
          },
        });
    });
    if (tracks.length >= 3000) toast('已加载前 3000 首，大型曲库建议使用主机目录');
    return tracks;
  }
  attachLyrics(file: File, translation = false) {
    const { current, queue, index } = this.state.getState();
    if (!current || !file.size || file.size > 512 * 1024) return toast.error('请选择不超过 512 KiB 的歌词文件');
    const patch = translation ? { translationFile: file } : { lyricFile: file };
    this.state.setState({
      current: { ...current, ...patch },
      queue: queue.map((item, i) => (i === index ? { ...item, ...patch } : item)),
      panel: 'lyrics',
    });
  }
  async removeOffline(t: Track) {
    try {
      await this.offline.remove(t);
      this.personal.store.setState({ offline: await this.offline.list() });
      toast('已移除此设备副本');
    } catch (e) {
      toast.error(message(e));
    }
  }
  private saving = new Set<string>();
  private async verifyOffline(audio: Blob, signal: AbortSignal) {
    const url = URL.createObjectURL(audio),
      probe = new Audio();
    try {
      await new Promise<void>((resolve, reject) => {
        const unsupported = () => {
          clearTimeout(timeout);
          reject(new Error('当前浏览器未能读取离线音频，请改用下载文件'));
        };
        const timeout = window.setTimeout(unsupported, 5000);
        signal.addEventListener('abort', unsupported, { once: true });
        probe.preload = 'metadata';
        probe.onerror = unsupported;
        probe.onloadedmetadata = () => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', unsupported);
          if (Number.isFinite(probe.duration) && probe.duration > 0) resolve();
          else unsupported();
        };
        probe.src = url;
        probe.load();
      });
    } finally {
      probe.onerror = probe.onloadedmetadata = null;
      probe.removeAttribute('src');
      probe.load();
      URL.revokeObjectURL(url);
    }
  }
  async saveOffline(t: Track) {
    if (this.saving.has(trackKey(t))) return;
    if (this.saving.size >= 2) {
      toast('请等待当前离线任务完成');
      return;
    }
    this.saving.add(trackKey(t));
    const controller = new AbortController(),
      abort = () => controller.abort();
    this.life.signal.addEventListener('abort', abort, { once: true });
    const opts = { action: { label: '取消', onClick: abort } };
    const id = toast.loading('正在保存到此设备 · ' + t.title, opts);
    let deadline = window.setTimeout(abort, 25000);
    try {
      const r = await fetch(musicApi.media(t, this.workspace, 'download'), { signal: controller.signal });
      if (!r.ok) throw new Error('未能下载，请检查来源或权限');
      const max = 256 * 1024 * 1024;
      if (Number(r.headers.get('content-length')) > max || !r.body) {
        await r.body?.cancel();
        throw new Error('离线音频大小限制为 256 MiB');
      }
      const reader = r.body.getReader(),
        chunks: BlobPart[] = [];
      let size = 0,
        last = 0;
      const total = Number(r.headers.get('content-length'));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
          await reader.cancel();
          throw new Error('离线音频超过 256 MiB');
        }
        window.clearTimeout(deadline);
        deadline = window.setTimeout(abort, 25000);
        if (performance.now() - last > 600) {
          last = performance.now();
          toast.loading(
            '保存到此设备 · ' +
              (total ? Math.round((100 * size) / total) + '%' : (size / 1048576).toFixed(1) + ' MiB'),
            { id, ...opts },
          );
        }
        chunks.push(value as Uint8Array<ArrayBuffer>);
      }
      if (!size || (total && total !== size)) throw new Error('未能获取完整音频');
      const audio = new Blob(chunks, { type: r.headers.get('content-type') || 'application/octet-stream' });
      chunks.length = 0;
      toast.loading('正在验证离线音频…', { id, ...opts });
      await this.verifyOffline(audio, controller.signal);
      if (controller.signal.aborted) throw new Error('已取消');
      clearTimeout(deadline);
      toast.loading('正在写入设备…', { id, action: undefined });
      await this.offline.put(t, audio);
      this.personal.store.setState({ offline: await this.offline.list() });
      toast.success('已保存到此设备 · ' + t.title, { id });
    } catch (e) {
      toast.error(controller.signal.aborted ? '离线保存已取消或超时' : message(e), { id, action: undefined });
    } finally {
      this.life.signal.removeEventListener('abort', abort);
      clearTimeout(deadline);
      this.saving.delete(trackKey(t));
    }
  }
}
