// Verify timestamps against synthetic, simultaneous image flashes and audio
// pulses, decoded after the actual session gateway. External media is never
// passed to this test. The two timelines are aligned to the same clip origin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { report, withLab } from './client.mjs';

async function decode(url) {
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-threads',
    '1',
    '-filter_threads',
    '1',
    '-protocol_whitelist',
    'tcp,http,crypto',
    '-i',
    url,
    '-map',
    '0:v:0',
    '-an',
    '-filter:v',
    'crop=16:16:312:172,scale=1:1:flags=area,format=gray,fps=25',
    '-c:v',
    'rawvideo',
    '-threads:v',
    '1',
    '-f',
    'rawvideo',
    'pipe:1',
    '-map',
    '0:a:0',
    '-vn',
    '-ar',
    '8000',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    '-f',
    's16le',
    'pipe:3',
  ];
  const child = spawn(process.env.MERIDIAN_FFMPEG || 'ffmpeg', args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 20000,
  });
  const v = [],
    a = [],
    error = [];
  child.stdout.on('data', (d) => v.push(d));
  child.stdio[3].on('data', (d) => a.push(d));
  child.stderr.on('data', (d) => error.push(d));
  const [code] = await once(child, 'exit');
  assert.equal(
    code,
    0,
    Buffer.concat(error)
      .toString()
      .replaceAll(/https?:\/\/\S+/g, '(local)')
      .replaceAll(/[a-f0-9]{32}/g, '[redacted]')
      .slice(-500),
  );
  const pixels = Buffer.concat(v),
    pcm = Buffer.concat(a);
  const flash = [],
    pulse = [];
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i] > 246 && (i === 0 || pixels[i - 1] <= 246)) flash.push(i * 40);
  }
  for (let b = 0; b < pcm.length - 1; b += 2) {
    const ms = b / 16;
    if (Math.abs(pcm.readInt16LE(b)) > 400 && (!pulse.length || ms > pulse.at(-1) + 600)) pulse.push(ms);
  }
  const deltas = flash.map((t, i) => Math.round((pulse[i] - t) * 10) / 10);
  assert.equal(pulse.length, 10, 'all ten audible calibration pulses');
  assert.equal(flash.length, 10, 'all ten visible calibration flashes');
  const worst = Math.max(...deltas.map(Math.abs));
  assert.ok(worst <= 85, 'A/V marker mismatch ' + JSON.stringify(deltas));
  return {
    frames: pixels.length,
    audioSamples: pcm.length / 2,
    flashCount: flash.length,
    pulseCount: pulse.length,
    offsetsMs: deltas,
    worstMs: worst,
  };
}
await withLab(async ({ api, base }) => {
  const book = await api('inspect', { kind: 'demo' });
  const checks = [];
  for (let index = 0; index < 3; index++) {
    const media = await api('play', { id: book.id, index });
    try {
      assert.ok(media.url.startsWith('/media/'));
      const stats = await decode(base + media.url);
      checks.push({ engine: media.engine, ...stats });
      console.log(
        media.engine,
        stats.flashCount,
        'flashes',
        stats.pulseCount,
        'pulses',
        stats.worstMs,
        'ms',
      );
    } finally {
      await api('stop', { ticket: media.ticket });
    }
  }
  await report('av-calibration.json', {
    when: new Date().toISOString(),
    source: 'generated flash and pulse clips',
    checks,
  });
});
