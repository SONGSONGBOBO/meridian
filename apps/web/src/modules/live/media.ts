import type Hls from 'hls.js';
import { observeFrames, qualityMeter } from '../videos/frameQuality';
import { frameHealth, videoFailure, type Failure } from './health';
import { preferMediaSource, sameTicketResource } from './policy';
import type { MediaControl, PlaybackInfo } from './session';
import type { PlayRequest, Ticket } from './types';

export function attachMedia(
  video: HTMLVideoElement, url: string, ticket: Ticket, request: PlayRequest,
  update: (status: Partial<PlaybackInfo>) => void, fail: (failure: Failure) => void,
): MediaControl {
  const started = performance.now();
  const monitor = frameHealth(started);
  const meter = qualityMeter();
  const frames = observeFrames(video, sample);
  const replay = 'recordingId' in request || request.start !== undefined;
  const events = new AbortController();
  let hls: Hls | undefined;
  let liveStart = 0;
  let blocked = false;
  let paused = false;
  let seen = false;
  let closed = false;

  function sample() {
    if (closed) return;
    const now = performance.now();
    const frame = frames.sample();
    const ended = video.ended && replay;
    const health = monitor(frame, now, document.hidden || blocked || paused || ended);
    if (health.failure) return fail(health.failure);
    if (health.first !== undefined) seen = true;
    const state = ended ? 'ended' : blocked ? 'blocked' : paused ? 'paused'
      : health.first === undefined ? 'loading' : health.buffering ? 'buffering' : 'playing';
    const seekable = video.seekable;
    const start = Math.max(liveStart, seekable.length ? seekable.start(0) : 0);
    const end = seekable.length ? seekable.end(seekable.length - 1)
      : Number.isFinite(video.duration) ? video.duration : 0;
    update({
      state, quality: meter(frame, now), position: video.currentTime, start, end,
      firstFrameMs: health.first === undefined ? undefined : Math.round(health.first - started),
    });
  }

  const tick = setInterval(sample, 500);
  const options = { signal: events.signal };
  const play = () => {
    blocked = false;
    paused = false;
    void video.play().catch((error: unknown) => {
      if (closed) return;
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        blocked = true;
        sample();
      } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
        fail(videoFailure(video.error?.code ?? 4));
      }
    });
  };

  video.addEventListener('play', () => { paused = blocked = false; sample(); }, options);
  video.addEventListener('pause', () => {
    if (video.ended || video.error || !video.readyState) return;
    paused = true;
    sample();
  }, options);
  video.addEventListener('ended', () => {
    if (!seen && video.currentTime > 0 && !video.videoWidth) fail('decode');
    else if (!replay) fail('source');
    else sample();
  }, options);
  video.addEventListener('error', () => {
    if (video.error) fail(videoFailure(video.error.code));
  }, options);
  document.addEventListener('visibilitychange', sample, options);

  function native() {
    update({ engine: ticket.format === 'hls' ? '系统 HLS' : '系统 MP4' });
    video.src = url;
    play();
  }

  async function load() {
    const nativeHls = !!(video.canPlayType('application/vnd.apple.mpegurl') ||
      video.canPlayType('application/x-mpegURL'));
    const appleMedia = 'webkitSetPresentationMode' in video || 'webkitSupportsPresentationMode' in video;
    if (!preferMediaSource(ticket, nativeHls, typeof MediaSource !== 'undefined', appleMedia)) return native();
    const { default: Hls } = await import('hls.js');
    if (closed) return;
    if (!Hls.isSupported()) return nativeHls ? native() : fail('unsupported');
    update({ engine: 'HLS.js' });
    hls = new Hls({
      enableWorker: false, debug: false, backBufferLength: 45, useMediaCapabilities: true,
      xhrSetup(xhr, resource) {
        if (!sameTicketResource(resource, url, location.href)) throw new Error('无效的媒体资源');
        xhr.withCredentials = false;
      },
    });
    hls.on(Hls.Events.LEVEL_UPDATED, (_, { details }) => {
      if (!closed && ticket.mode === 'timeshift' && details.live) {
        liveStart = Math.max(0, details.fragments[0]?.start ?? 0);
      }
    });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (!closed && data.fatal) fail(data.type === Hls.ErrorTypes.MEDIA_ERROR ? 'decode' : 'source');
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (!closed) play();
    });
    hls.attachMedia(video);
    hls.loadSource(url);
  }

  void load().catch(() => { if (!closed) fail('source'); });
  return {
    toggle() {
      if (video.paused || video.ended || blocked) play();
      else video.pause();
    },
    close() {
      closed = true;
      events.abort();
      clearInterval(tick);
      frames.stop();
      hls?.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
    },
  };
}
