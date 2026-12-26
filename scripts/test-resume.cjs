// Run from the repository root after building the release server. Requires Node 22+, yt-dlp, ffmpeg and ffprobe.
const fs = require('node:fs'),
  path = require('node:path'),
  { spawn, execFileSync } = require('node:child_process'),
  { once } = require('node:events'),
  { setTimeout: wait } = require('node:timers/promises'),
  { randomUUID, createHash } = require('node:crypto'),
  assert = require('node:assert/strict'),
  http = require('node:http');
const suffix = process.platform === 'win32' ? '.exe' : '';
const bin = path.resolve(process.env.QA_BIN || 'target/release/meridian-server' + suffix);
const tool = path.resolve(process.env.QA_YTDLP || 'resources/bin/yt-dlp' + suffix);
const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'meridian-resume-')),
  files = path.join(base, 'files'),
  fixture = path.join(base, 'fixtures'),
  token = randomUUID();
// Use independent fixtures and a separate SQLite database. Keep request logs
// in the printed directory so failed transfers can be investigated.
fs.mkdirSync(fixture);
function generate(args) {
  execFileSync('ffmpeg', ['-v', 'error', ...args], { cwd: fixture, windowsHide: true });
}
generate([
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=640x360:rate=25',
  '-f',
  'lavfi',
  '-i',
  'anullsrc=channel_layout=stereo:sample_rate=44100',
  '-t',
  '24',
  '-c:v',
  'libx264',
  '-g',
  '25',
  '-crf',
  '21',
  '-preset',
  'ultrafast',
  '-c:a',
  'aac',
  '-movflags',
  'faststart',
  'sample.mp4',
]);
generate([
  '-i',
  'sample.mp4',
  '-c',
  'copy',
  '-hls_time',
  '1',
  '-hls_playlist_type',
  'vod',
  '-hls_list_size',
  '0',
  'playlist.m3u8',
]);
generate([
  '-i',
  'sample.mp4',
  '-c',
  'copy',
  '-seg_duration',
  '1',
  '-use_timeline',
  '1',
  '-f',
  'dash',
  'stream.mpd',
]);
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(MERIDIAN_|FAKE_YTDLP_)/i.test(k)),
  ),
  MERIDIAN_TOKEN: token,
  MERIDIAN_DISABLE_LEGACY_IMPORT: '1',
};
// A single origin lets the tests record every requested byte range and segment.
let app,
  url,
  workspace = '',
  phase = 'start',
  slow = true,
  requests = [],
  ignore = false,
  drop = false,
  changed = false;
const server = http.createServer(async (req, res) => {
  if (req.url === '/video.html') {
    const version = phase === 'expired initial' ? '1' : '2';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Fixture</title></head><body><video controls src="http://127.0.0.1:' + server.address().port + '/sample.mp4?v=' + version + '"></video></body></html>');
    return;
  }
  if (phase === 'expired resume' && req.url !== '/sample.mp4?v=2') {
    res.writeHead(403).end();
    return;
  }
  const name = path.basename(req.url.split('?')[0]);
  if (!/^[a-zA-Z0-9-]+\.(mp4|m3u8|ts|mpd|m4s)$/.test(name)) {
    res.writeHead(404).end();
    return;
  }
  const file = path.join(fixture, name),
    range = req.headers.range || '',
    size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (!size) {
    res.writeHead(404).end();
    return;
  }
  const match = !ignore && /^bytes=(\d+)-(\d*)/.exec(range),
    start = match ? +match[1] : 0,
    end = match && match[2] ? +match[2] : size - 1;
  const item = { phase, name, url: req.url, range, start, method: req.method, sent: 0 };
  requests.push(item);
  if (start >= size) {
    res.writeHead(416).end();
    return;
  }
  res.writeHead(match ? 206 : 200, {
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    'Content-Type':
      {
        '.mp4': 'video/mp4',
        '.m3u8': 'application/vnd.apple.mpegurl',
        '.ts': 'video/mp2t',
        '.mpd': 'application/dash+xml',
        '.m4s': 'video/iso.segment',
      }[path.extname(file)] || 'application/octet-stream',
    ...(match ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const data = fs.readFileSync(file);
  if (changed && match) data[start] ^= 255;
  for (let i = start; i <= end && !res.destroyed; i += 16384) {
    let chunk = data.subarray(i, Math.min(i + 16384, end + 1));
    res.write(chunk);
    item.sent += chunk.length;
    if (drop && item.sent > 1536000) {
      drop = false;
      res.destroy();
      return;
    }
    if (size > 150000) await wait(slow ? 17 : 1);
  }
  res.end();
});
async function req(p, method = 'GET', body) {
  const res = await fetch(url + '/api/' + p, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'X-Meridian-Workspace': workspace,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const txt = await res.text();
  if (!res.ok) throw Error(p + ' ' + res.status + ' ' + txt.slice(0, 380));
  return txt && JSON.parse(txt);
}
async function start() {
  app = spawn(
    bin,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--yt-dlp',
      tool,
      '--root',
      files,
      '--data-dir',
      path.join(base, 'data'),
    ],
    { env, cwd: base, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  for (const s of [app.stdout, app.stderr])
    s.on('data', (b) => {
      log += b;
      fs.appendFileSync(path.join(base, 'app.log'), b);
    });
  for (let i = 0; i < 250 && app.exitCode === null && !log.match(/http:\/\/127\.0\.0\.1:\d+/); i++)
    await wait(50);
  url = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  if (!url) throw Error(log.slice(-300));
  workspace = (await req('system')).workspaceId;
  console.log('server', app.pid, url);
}
// Only terminate the test process we launched. On Windows this also exercises
// download Job Object cleanup. Unix process-tree crashes need a separate test.
async function stop() {
  if (!app || app.exitCode !== null || app.signalCode) return;
  let gone = once(app, 'exit');
  app.kill();
  await gone;
  await wait(350);
}
async function until(fn, desc) {
  for (let i = 0; i < 410; i++) {
    const v = await fn();
    if (v) return v;
    await wait(100);
  }
  throw Error('timeout ' + desc);
}
async function run(name, mode) {
  slow = true;
  phase = mode + ' initial';
  const [item] = await req('parse-items', 'POST', {
    url: 'http://127.0.0.1:' + server.address().port + '/' + (mode === 'expired' ? 'video.html' : name),
  });
  await until(async () => {
    const p = (await req('parse-items')).items.find((p) => p.id === item.id);
    if (p?.status === 'error') throw Error(p.error);
    return p?.status === 'ready';
  }, 'parse');
  if (mode === 'disconnect') drop = true;
  const job = await req('downloads/start', 'POST', {
    parseId: item.id,
    downloadDir: mode,
    fragmentThreads: 1,
  });
  const dir = path.join(files, '.meridian-downloads', job.id);
  async function find() {
    let j = (await req('downloads')).items.find((j) => j.id === job.id);
    if (!j) {
      const result = (await req('history/downloads')).items.find((h) => h.id === job.id);
      if (result?.status !== 'done') throw Error(result?.error || 'lost');
      return result;
    }
    if (
      ['interrupted', 'restart_required', 'retry_wait'].includes(j.status) &&
      !((ignore || changed) && j.status === 'restart_required') &&
      !(mode === 'disconnect' && j.status === 'retry_wait')
    )
      throw Error(j.status + ' ' + j.error);
    return j;
  }
  const partial = () =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((n) => n.endsWith('.part'))
          .reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0)
      : 0;
  await until(async () => {
    const j = await find();
    if (j.status === 'done') throw Error('finished early');
    return partial() > 900000;
  }, 'partial');
  const control = (action) => req('downloads/' + job.id + '/control/' + action, 'POST');
  if (mode === 'disconnect') {
    await until(async () => (await find()).status === 'retry_wait', 'retry');
  } else if (mode === 'crash') {
    await stop();
  } else {
    await control('pause');
    await until(async () => (await find()).status === 'paused', 'paused');
  }
  const before = partial();
  const indexes = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.ytdl'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f))).downloader.current_fragment.index);
  console.log('stopped', name, mode, before, indexes);
  assert(before > 0);
  await wait(250);
  assert.equal(partial(), before);
  phase = mode + ' resume';
  slow = false;
  if (mode === 'crash') {
    await start();
  } else if (mode !== 'disconnect') {
    if (mode === 'pause') {
      await stop();
      await start();
      assert.equal((await find()).status, 'paused');
    }
    if (mode === 'noRange') ignore = true;
    if (mode === 'changed') changed = true;
    await control('resume');
    if (ignore || changed) {
      await until(async () => (await find()).status === 'restart_required', 'restart required');
      assert.equal(partial(), before);
      ignore = false;
      changed = false;
      await control('restart');
    }
  }
  const result = await until(async () => {
    const j = await find();
    return j.status === 'done' ? j : null;
  }, 'complete');
  if (mode === 'disconnect') assert.equal(result.retryCount, 1);
  const final = path.join(files, result.fileRel);
  const duration = +execFileSync('ffprobe', [
    '-v',
    'error',
    '-of',
    'default=nw=1:nk=1',
    '-show_entries',
    'format=duration',
    final,
  ])
    .toString()
    .trim();
  const tail = requests.filter((r) => r.phase === phase && r.method === 'GET');
  console.log(
    'done',
    name,
    mode,
    result.fileSize,
    duration,
    tail
      .filter((r) => r.sent > 50000)
      .map((r) => r.name + ' ' + r.range)
      .slice(0, 3),
  );
  assert(Math.abs(duration - 24) < 0.25);
  const decoded = (filename) =>
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      filename,
      '-map',
      '0:v:0',
      '-f',
      'hash',
      '-hash',
      'sha256',
      '-',
    ])
      .toString()
      .trim();
  assert.equal(decoded(final), decoded(path.join(fixture, 'sample.mp4')));
  if (name === 'sample.mp4') {
    assert.equal(
      createHash('sha256').update(fs.readFileSync(final)).digest('hex'),
      createHash('sha256')
        .update(fs.readFileSync(path.join(fixture, name)))
        .digest('hex'),
    );
    if (mode !== 'noRange' && mode !== 'changed')
      assert(
        tail.some((r) => r.start === before && r.sent === result.fileSize - before),
        'missing resumed Range',
      );
  } else {
    assert(indexes[0] > 0);
    const segments = tail.filter((r) =>
      mode === 'hls' ? r.name.endsWith('.ts') : r.name.startsWith('chunk-stream0-'),
    );
    const number = Number(segments[0].name.match(/(\d+)\.[^.]+$/)[1]);
    assert.equal(number, indexes[0], 'expected first uncommitted segment');
  }
  await until(() => !fs.existsSync(dir), 'cleanup');
}
// Specify one or more case names on the command line to run a subset.
(async () => {
  console.log(base);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await start();
    for (const [name, mode] of [
      ['sample.mp4', 'pause'],
      ['sample.mp4', 'crash'],
      ['playlist.m3u8', 'hls'],
      ['stream.mpd', 'dash'],
      ['sample.mp4', 'noRange'],
      ['sample.mp4', 'changed'],
      ['sample.mp4', 'disconnect'],
      ['sample.mp4', 'expired'],
    ])
      if (
        (mode !== 'crash' || process.platform === 'win32') &&
        (!process.argv[2] || process.argv.slice(2).includes(mode))
      )
        await run(name, mode);
  } finally {
    await stop();
    server.closeAllConnections();
    server.close();
    fs.writeFileSync(path.join(base, 'requests.json'), JSON.stringify(requests, null, 2));
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
