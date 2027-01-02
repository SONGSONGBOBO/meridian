import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as cycle } from 'node:timers/promises';
import {
  frameHealth, frameProgress, startupMs, stallMs, bufferingMs, apiFailure, videoFailure,
} from '../src/modules/live/health.ts';
import { attempts, tune, ticketPath, logoPath, sameTicketResource, preferMediaSource } from '../src/modules/live/policy.ts';
import { openSession } from '../src/modules/live/session.ts';
import { qualityMeter, observeFrames } from '../src/modules/videos/frameQuality.ts';

const line = n => ({
  id: 'line' + n, sourceId: 's', protocol: 'hls', name: '线路 ' + n,
  url: 'https://example.invalid/list?secret=private', directUrl: 'https://example.invalid/direct',
});
const channel = { id: 'channel', lines: Array.from({ length: 30 }, (_, i) => line(i + 1)) };
const request = { channelId: 'channel', lineId: 'line1', mode: 'auto' };
const ticket = id => ({ sessionId: id, path: '/api/live/stream/' + id + '/index.m3u8', mode: 'proxy', format: 'hls' });
const sample = { width: 640, height: 360, mediaTime: 0, readyState: 3, presented: 1, dropped: 0 };

test('short fMP4 live windows use MSE in Chromium, preserving native Apple HLS and recording playback', () => {
  const stream = ticket('abc');
  assert.equal(preferMediaSource(stream, true, true, false), false);
  for (const mode of ['timeshift', 'remux', 'audio', 'hardware', 'software']) {
    const live = { ...stream, mode };
    assert.equal(preferMediaSource(live, true, true, false), true);
    assert.equal(preferMediaSource(live, true, false, false), false);
    assert.equal(preferMediaSource(live, true, true, true), false);
  }
  assert.equal(preferMediaSource(stream, false, true, false), true);
  assert.equal(preferMediaSource({ ...stream, format: 'mp4' }, false, true, false), false);
});

test('only the paired ticket and its nested HLS resources are media URLs', () => {
  const valid = ticket('ab-cd');
  assert.equal(ticketPath(valid), valid.path);
  assert.equal(ticketPath({ ...valid, format: 'mp4', path: '/api/live/stream/ab-cd/recording.mp4' }),
    '/api/live/stream/ab-cd/recording.mp4');
  for (const path of [
    'https://other.invalid/' + valid.path, '/' + valid.path, valid.path + '?token=abc',
    '/api/live/stream/other/index.m3u8', '/api/live/stream/ab-cd/../index.m3u8',
    '/api/live/logo/ab-cd', '/api/live/stream/ab-cd/recording.mp4',
  ]) assert.equal(ticketPath({ ...valid, path }), null, path);
  assert.equal(ticketPath(ticket('../unsafe')), null);
  assert.equal(logoPath('/api/live/logo/station-id'), '/api/live/logo/station-id');
  for (const bad of ['https://other.invalid/image', '//other.invalid/', '/api/live/logo/..',
    '/api/live/logo/a?token=secret', '/api/live/logo/a%2fother', '/api/live/stream/abc/index.m3u8']) {
    assert.equal(logoPath(bad), null, bad);
  }
  const origin = 'https://paired.invalid';
  assert.ok(sameTicketResource('part00000001.m4s', valid.path, origin));
  assert.ok(sameTicketResource(origin + '/api/live/stream/ab-cd/init.mp4', valid.path, origin));
  assert.ok(sameTicketResource('http://127.0.0.1:9301/api/live/stream/ab-cd/key.bin',
    'http://127.0.0.1:9301' + valid.path, 'tauri://localhost/live'));
  for (const url of ['//outside.invalid/stream', 'https://name:password@paired.invalid' + valid.path,
    '../foreign/seg.ts', '%2Fhidden.ts', 'seg.ts?token=value', 'blob:null/id', 'https://[bad']) {
    assert.equal(sameTicketResource(url, valid.path, origin), false, url);
  }
});

test('automatic attempts are finite, ordered and never contain source, direct or admin URLs', () => {
  const selection = tune(channel, 'line7');
  const plan = attempts(selection, channel, true, true);
  assert.equal(plan.length, 8);
  assert.deepEqual(plan.slice(0, 4).map(r => r.lineId), ['line7', 'line1', 'line2', 'line3']);
  assert.deepEqual(plan.map(r => r.mode), ['auto', 'auto', 'auto', 'auto', 'remux', 'audio', 'hardware', 'software']);
  assert.equal(plan.at(-1).lineId, 'line7');
  assert.ok(plan.every(r => Object.keys(r).sort().join() === 'channelId,lineId,mode'));
  assert.equal(attempts(selection, channel, true, false).at(-1).mode, 'hardware');
  assert.equal(attempts(selection, channel, false, true).length, 4);
  assert.deepEqual(attempts(tune(channel, 'line2', 'software'), channel, true, false), []);
  assert.deepEqual(attempts(tune(channel, 'line2', 'timeshift'), channel, true, true),
    [{ ...request, lineId: 'line2', mode: 'timeshift' }]);
  assert.deepEqual(attempts(selection, { ...channel, id: 'different' }, true, true), []);
  assert.deepEqual(attempts(selection, { ...channel, lines: [{ ...line(7), enabled: false }] }, true, true), []);
});

test('catch-up preserves programme boundaries on remote readers without exposing template data', () => {
  const program = { title: '昨天', start: 100, end: 200, description: '节目', catchup: true };
  const plan = attempts(tune(channel, 'line1', 'auto', program), channel, true, false);
  assert.equal(plan[1].lineId, 'line2');
  assert.ok(plan.every(p => p.start === 100 && p.end === 200 && !('title' in p)));
  assert.deepEqual(attempts({ recordingId: 'job' }, undefined, true, true), [{ recordingId: 'job' }]);
});

test('metadata, playing and advancing audio do not establish video or suppress startup failure', () => {
  const audio = { ...sample, width: 0, height: 0, mediaTime: 2 };
  assert.equal(frameProgress(sample, audio), false);
  assert.equal(frameProgress(undefined, { ...sample, readyState: 1 }), false);
  assert.equal(frameProgress(sample, { ...sample, mediaTime: 3 }), false);
  const health = frameHealth(0);
  assert.equal(health(audio, 1000, false).first, undefined);
  assert.equal(health({ ...audio, mediaTime: 16 }, startupMs, false).failure, 'decode');
  assert.equal(frameHealth(0)({ ...audio, readyState: 0, mediaTime: 0 }, startupMs, false).failure, 'source');
  const legacy = { ...sample, presented: undefined };
  assert.equal(frameProgress(undefined, legacy), false);
  assert.equal(frameProgress(legacy, { ...legacy, mediaTime: 0.2 }), true);
  assert.equal(frameProgress(legacy, { ...legacy, mediaTime: 0.2, height: 0 }), false);
});

test('stalled video is detected even while audio advances, with grace for pauses and backgrounding', () => {
  const health = frameHealth(0);
  assert.equal(health(sample, 400, false).first, 400);
  assert.equal(health(sample, 400 + bufferingMs, false).buffering, true);
  assert.equal(health({ ...sample, mediaTime: 9 }, 400 + stallMs, false).failure, 'stall');
  const held = frameHealth(0);
  held(sample, 1000, false);
  assert.equal(held(sample, 300_000, true).failure, undefined);
  assert.equal(held(sample, 301_000, false).buffering, false);
  held(sample, 301_001, true);
  assert.equal(held(sample, 650_000, false).failure, undefined);
  const advancing = { ...sample, presented: 2 };
  assert.equal(held(advancing, 658_000, false).failure, undefined);
  assert.equal(held(advancing, 660_000, false).buffering, false);
  assert.equal(videoFailure(3), 'decode');
  assert.equal(videoFailure(2), 'source');
  assert.equal(apiFailure({ status: 403 }), 'denied');
  assert.equal(apiFailure({ status: 409 }), 'busy');
  assert.equal(apiFailure({ status: 503, code: 'tool_unavailable' }), 'processor');
  assert.equal(apiFailure({ status: 404 }), 'missing');
});

test('quality reports observed presentation rate, dropped frames and unknowns without guessing a decoder', () => {
  const meter = qualityMeter();
  assert.equal(meter(sample, 0).fps, undefined);
  assert.equal(meter({ ...sample, presented: 31 }, 1000).fps, 30);
  assert.equal(meter({ ...sample, presented: 32 }, 1200).fps, 30);
  assert.equal(meter({ ...sample, presented: 0 }, 2000).fps, undefined);
  const video = {
    videoWidth: 720, videoHeight: 576, currentTime: 2, readyState: 4,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 30, droppedVideoFrames: 4 }),
  };
  const frames = observeFrames(video);
  assert.equal(frames.sample().presented, 26);
  assert.equal(frames.sample().dropped, 4);
  frames.stop();
  let callback;
  let stopped = false;
  const withCallback = observeFrames({
    ...video,
    requestVideoFrameCallback(cb) { callback = cb; return 9; },
    cancelVideoFrameCallback(id) { assert.equal(id, 9); stopped = true; },
  });
  assert.equal(withCallback.sample().presented, 0);
  callback(1, { presentedFrames: 12003 });
  assert.equal(withCallback.sample().presented, 1);
  callback(2, { presentedFrames: 12005 });
  assert.equal(withCallback.sample().presented, 3);
  withCallback.stop();
  assert.ok(stopped);
});

test('a late ticket from an obsolete tune is released once and never attached', async () => {
  const issued = Promise.withResolvers();
  const released = [], states = [];
  const session = openSession({
    queue: [request], play: () => issued.promise,
    release: async id => released.push(id), changed: info => states.push(info.state),
    attach: () => assert.fail('stale playback'),
  });
  session.close();
  session.close();
  issued.resolve(ticket('late'));
  await cycle();
  assert.deepEqual(released, ['late']);
  assert.deepEqual(states, ['loading']);
});

test('a fatal callback closes only its own media, retries once, and cannot overwrite a later session', async () => {
  const ready = Promise.withResolvers();
  const released = [], states = [], calls = [], closed = [];
  let obsolete;
  const session = openSession({
    queue: [request, { ...request, lineId: 'line2' }], retryDelay: 0,
    play: async req => { calls.push(req.lineId); return ticket(req.lineId); },
    release: async id => released.push(id), changed: info => states.push(info),
    attach: (t, req, update, fail) => {
      if (req.lineId === 'line1') {
        obsolete = { update, fail };
        queueMicrotask(() => { fail('decode'); fail('source'); });
      } else {
        update({ state: 'playing', firstFrameMs: 500 });
        ready.resolve();
      }
      return { toggle() {}, close() { closed.push(t.sessionId); } };
    },
  });
  await ready.promise;
  obsolete.fail('source');
  obsolete.update({ state: 'failed' });
  assert.equal(states.at(-1).state, 'playing');
  assert.equal(states.at(-1).attempt, 2);
  assert.deepEqual(released, ['line1']);
  session.close();
  session.close();
  assert.deepEqual(calls, ['line1', 'line2']);
  assert.deepEqual(released, calls);
  assert.deepEqual(closed, calls);
});

test('unauthorized sessions and malformed tickets never advance to a different line', async () => {
  for (const error of ['denied', 'ticket']) {
    const released = [];
    const changes = [];
    let calls = 0;
    const control = openSession({
      queue: [request, request], retryDelay: 0,
      play: async () => {
        calls++;
        if (error === 'denied') throw { status: 403 };
        return { ...ticket('invalid'), path: 'https://example.invalid' };
      },
      release: async id => released.push(id),
      changed: info => changes.push(info),
      attach: () => assert.fail('must not attach'),
    });
    await cycle();
    assert.equal(changes.at(-1).state, 'failed');
    assert.equal(changes.at(-1).issue, error);
    assert.equal(calls, 1);
    assert.deepEqual(released, error === 'ticket' ? ['invalid'] : []);
    control.close();
  }
});
