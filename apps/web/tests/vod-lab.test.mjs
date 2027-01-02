import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adjacentRange,
  compatible,
  phase,
  report,
  samplePositions,
} from '../src/modules/vod-lab/model.ts';

const episode = { title: '第1集', number: 1, lines: 1, state: 'candidate', labels: [] };
const media = { engine: 'MP4', format: 'mp4', preview: false, line: 0, attempts: 1, bytes: 4000 };
const observed = {
  firstFrameMs: 180,
  width: 640,
  height: 360,
  duration: 12,
  decodedAudio: true,
  seeked: true,
  finished: false,
};

test('sample the first, fourth, middle and last provided positions without rounding outside the season', () => {
  assert.deepEqual(samplePositions(83), [0, 3, 41, 82]);
  assert.deepEqual(samplePositions(195), [0, 3, 97, 194]);
  assert.deepEqual(samplePositions(28), [0, 3, 13, 27]);
  assert.deepEqual(samplePositions(4), [0, 1, 3]);
  assert.deepEqual(samplePositions(1), [0]);
  assert.deepEqual(samplePositions(0), []);
});

test('evidence of a media URL or a partial playback never makes the UI claim the full episode', () => {
  assert.equal(phase(episode), 'candidate');
  assert.equal(phase(episode, { media }), 'read');
  assert.equal(phase(episode, { media, observation: observed }), 'frame');
  assert.equal(phase(episode, { media: { ...media, preview: true }, observation: observed }), 'preview');
  assert.equal(phase(episode, { media, observation: observed, error: '预览失效' }), 'failed');
  assert.equal(phase({ ...episode, lines: 0, state: 'listed' }), 'listed');
});

test('the auto-next queue ends at both sides of a gap', () => {
  const gap = { ...episode, state: 'missing', lines: 0 };
  const rows = [episode, episode, gap, episode, gap, episode];
  assert.deepEqual(adjacentRange(rows, 1), { lo: 0, hi: 1 });
  assert.deepEqual(adjacentRange(rows, 3), { lo: 3, hi: 3 });
  assert.deepEqual(adjacentRange(rows, 5), { lo: 5, hi: 5 });
});

test('edition, exact total and explicit numbering are required before joining identically titled hits', () => {
  const a = { title: '片名', source: 'A', total: 18, edition: '2026', numbered: true };
  assert.ok(compatible(a, { ...a, source: 'B' }));
  for (const b of [
    { edition: '2027' },
    { numbered: false },
    { total: 17 },
    { title: '片名 特别版' },
    { total: null },
  ])
    assert.equal(compatible(a, { ...a, ...b }), false);
  assert.equal(compatible({ ...a, total: null }, { ...a, total: null }), false);
});

test('report exports observed results without a playback capability, raw input or browser token', () => {
  const doc = report(
    { provider: 'standard', title: '示例', id: 'private', episodes: [episode], total: null },
    {
      0: {
        media: { ...media, url: 'https://secret.invalid/?key=1', ticket: 'ticket-value' },
        observation: observed,
      },
    },
  );
  assert.doesNotMatch(JSON.stringify(doc), /ticket|https:|private|secret/);
  assert.equal(doc.episodes[0].playback.seeked, true);
  assert.equal(doc.episodes[0].status, '已出画');
});
