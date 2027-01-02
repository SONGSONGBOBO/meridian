// Opt-in sample of public VIDEO TRACKS ONLY. Inspect ISO box boundaries
// through the lab, decode two keyframes to a null sink in memory and stop.
// No full MP4 fetch, remote soundtrack, screenshots, or exported URLs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withLab, report } from './client.mjs';

const requireFact = (ok) => {
  if (!ok) throw Error('Unexpected video structure');
};
const read = (b, i) => b.readUInt32BE(i);
function boxes(b, start = 0) {
  const result = [];
  for (let p = start; p + 8 <= b.length; ) {
    const n = read(b, p);
    requireFact(n >= 8 && n <= b.length - p);
    result.push({ name: b.toString('latin1', p + 4, p + 8), data: b.subarray(p + 8, p + n) });
    p += n;
  }
  return result;
}
function box(b, tag, offset = 0) {
  const entry = boxes(b, offset).find((x) => x.name === tag);
  requireFact(entry);
  return entry.data;
}
function decode(format, input) {
  const r = spawnSync(
    process.env.MERIDIAN_FFMPEG || 'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-v',
      'error',
      '-xerror',
      '-progress',
      'pipe:1',
      '-max_pixels',
      '8294400',
      '-threads',
      '1',
      '-protocol_whitelist',
      'pipe',
      '-f',
      format,
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-frames:v',
      '1',
      '-f',
      'null',
      '-',
    ],
    { input, timeout: 8000, windowsHide: true, maxBuffer: 65_536 },
  );
  return r.status === 0 && /frame=\s*1\b/.test(r.stdout.toString());
}
async function bytes(url, offset, n) {
  requireFact(Number.isSafeInteger(offset) && offset >= 0 && n > 0 && n <= 1024 * 1024);
  const r = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(17000),
    headers: { range: 'bytes=' + offset + '-' + (offset + n - 1), 'accept-encoding': 'identity' },
  });
  if (
    r.status !== 206 ||
    !r.headers.get('content-range')?.startsWith('bytes ' + offset + '-' + (offset + n - 1) + '/')
  ) {
    await r.body?.cancel();
    throw Error('Invalid range response');
  }
  const b = Buffer.from(await r.arrayBuffer());
  requireFact(b.length === n);
  return b;
}

async function progressive(url) {
  let moov;
  for (let p = 0, i = 0; i < 8; i++) {
    const head = await bytes(url, p, 8),
      size = read(head, 0);
    requireFact(size >= 8);
    if (head.toString('latin1', 4, 8) === 'moov') {
      moov = await bytes(url, p + 8, size - 8);
      break;
    }
    p += size;
  }
  requireFact(moov);
  const tracks = boxes(moov)
    .filter((x) => x.name === 'trak')
    .map((t) => box(t.data, 'mdia'));
  const video = tracks.find((t) => box(t, 'hdlr').toString('latin1', 8, 12) === 'vide');
  requireFact(video);
  const stbl = box(box(video, 'minf'), 'stbl');
  const avc = box(box(stbl, 'stsd'), 'avc1', 8),
    config = box(avc, 'avcC', 78);
  const width = avc.readUInt16BE(24),
    height = avc.readUInt16BE(26),
    len = (config[4] & 3) + 1;
  const prefix = Buffer.from([0, 0, 0, 1]),
    init = [];
  let cur = 6;
  const params = (count) => {
    for (let i = 0; i < count; i++) {
      const size = config.readUInt16BE(cur);
      cur += 2;
      requireFact(cur + size <= config.length);
      init.push(prefix, config.subarray(cur, cur + size));
      cur += size;
    }
  };
  params(config[5] & 31);
  params(config[cur++]);
  const sz = box(stbl, 'stsz'),
    co = box(stbl, 'stco'),
    sc = box(stbl, 'stsc'),
    sync = box(stbl, 'stss');
  const total = read(sz, 8),
    chunks = read(co, 4),
    runs = read(sc, 4),
    keys = read(sync, 4);
  requireFact(
    total > 0 &&
      total < 150000 &&
      chunks > 0 &&
      chunks <= total &&
      keys > 1 &&
      keys <= total &&
      runs > 0 &&
      runs <= chunks,
  );
  const size = (i) => read(sz, 4) || read(sz, 12 + 4 * i);
  const samples = [];
  for (const key of [0, Math.floor(keys * 0.7)]) {
    const idx = read(sync, 8 + key * 4) - 1;
    requireFact(idx >= 0 && idx < total);
    let at = 0,
      offset = -1,
      run = 0;
    for (let i = 1; i <= chunks; i++) {
      while (run + 1 < runs && read(sc, 8 + (run + 1) * 12) <= i) run++;
      const count = read(sc, 12 + run * 12);
      if (idx < at + count) {
        offset = read(co, 8 + (i - 1) * 4);
        for (let j = at; j < idx; j++) offset += size(j);
        break;
      }
      at += count;
    }
    const frame = await bytes(url, offset, size(idx));
    const nals = init.slice();
    for (let p = 0; p < frame.length; ) {
      const n = frame.readUIntBE(p, len);
      p += len;
      requireFact(n > 0 && p + n <= frame.length);
      nals.push(prefix, frame.subarray(p, p + n));
      p += n;
    }
    samples.push({ frame: idx + 1, decoded: decode('h264', Buffer.concat(nals)) });
  }
  return { width, height, samples };
}

async function split(url) {
  const next = (parent, name) => {
    requireFact(/^\d+\.(m3u8|m4s)$/.test(name));
    return new URL(name, parent).href;
  };
  const readAsset = async (src, limit) => {
    const r = await fetch(src, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    const size = r.headers.get('content-length');
    if (r.status !== 200 || Number(size) > limit) {
      await r.body?.cancel();
      throw Error('Invalid fragment');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of r.body) {
      length += chunk.length;
      requireFact(length <= limit);
      chunks.push(chunk);
    }
    requireFact(length > 0 && (size === null || Number(size) === length));
    return Buffer.concat(chunks);
  };
  const master = (await readAsset(url, 8192)).toString();
  const variant = next(url, master.trimEnd().split('\n').at(-1));
  const text = (await readAsset(variant, 512 * 1024)).toString();
  const fragments = text.split('\n').filter((s) => s.endsWith('.m4s'));
  const init = await readAsset(next(variant, text.match(/#EXT-X-MAP:URI="([^"]+)"/)[1]), 512 * 1024);
  requireFact(init.includes('vide') && !init.includes('soun') && fragments.length > 1);
  const samples = [];
  for (const index of [0, Math.floor(fragments.length * 0.67)]) {
    const f = await readAsset(next(variant, fragments[index]), 2 * 1024 * 1024);
    samples.push({ segment: index + 1, decoded: decode('mov', Buffer.concat([init, f])) });
  }
  return { segments: fragments.length, samples };
}

if (!process.argv.includes('--public')) throw Error('Public sample reads need --public');
await withLab(async ({ base, api }) => {
  const evidence = {
    checkedAt: new Date().toISOString(),
    scope: 'Public video-only samples via local session, no audio or full-file playback',
    checks: [],
  };
  for (const [kind, value] of [
    ['hongguo', '7723533348051618840'],
    ['hongguo', '7723621462992489497'],
    ['bili', 'ep779775'],
  ]) {
    const row = { kind, sample: value };
    evidence.checks.push(row);
    let ticket;
    try {
      const book = await api('inspect', { kind, value });
      ticket = await api('play', { id: book.id, index: 0 });
      requireFact(/^\/media\/[a-f0-9]{32}\/0\.(mp4|m3u8)$/.test(ticket.url));
      const url = base + ticket.url;
      const info = kind === 'bili' ? await split(url) : await progressive(url);
      Object.assign(row, info, {
        duration: ticket.duration,
        pass: info.samples.every((s) => s.decoded),
      });
    } catch (e) {
      row.error = e.code || 'frame-check-failed';
      row.pass = false;
    } finally {
      if (ticket) await api('stop', { ticket: ticket.ticket });
    }
    console.log(row);
  }
  await report('public-video-frames.json', evidence);
  assert.ok(
    evidence.checks.every((x) => x.pass),
    'some public samples did not decode',
  );
});
