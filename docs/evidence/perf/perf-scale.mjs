// Scale trend batch for one dataset size: 500, 2000 or 5000 files.
// Usage: node .scratch/perf-scale.mjs <500|2000|5000>
// Seeds synthetic metadata directly into the isolated perf SQLite DB via node:sqlite.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  CWD, isoNow, makeSink, saveSink, runTests, addProc, readFailedTests, startOwnServer, round,
} from './perf-common.mjs';
import { stopServer, getProcInfo, jsonValidator, expect } from './perf-lib.mjs';

const N = Number(process.argv[2]);
const DATASETS = {
  500: { share: '.scratch/perf-share-500', data: '.scratch/perf-data-500' },
  2000: { share: '.scratch/perf-share-2000', data: '.scratch/perf-data-2000' },
  5000: { share: '.scratch/perf-share', data: '.scratch/perf-data' },
};
if (!DATASETS[N]) throw new Error(`unsupported dataset size: ${process.argv[2]} (use 500, 2000 or 5000)`);
const { share: ROOT_REL, data: DATA_REL } = DATASETS[N];
const PORTS = [8804, 8805, 8808, 8809, 8802, 8803, 8806, 8807];
const H = Math.round(N / 5);
const SEARCH_HITS = Math.ceil(N / 20);
const TAGS = 50;
const UPLOADERS = 20;
const token = crypto.randomBytes(24).toString('hex');
const rawName = `perf-raw-scale-${N}.json`;
const datasetLabel = `N=${N} files + ${TAGS} tags (${Math.round(N * 2.1)} file_tags) + ${N} videos + ${H} download_history rows (seeded)`;

function rootFileForIndex(idx) {
  const id = String(idx).padStart(5, '0');
  return idx % 20 === 0 ? `file-${id}-scalehit.txt` : `file-${id}.txt`;
}

const shareAbs = path.resolve(CWD, ROOT_REL);
const dataAbs = path.resolve(CWD, DATA_REL);
if (!dataAbs.startsWith(path.resolve(CWD, '.scratch', 'perf-data'))) throw new Error('refusing unexpected data dir');
const dirCount = fs.readdirSync(shareAbs, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
const rootFileCount = fs.readdirSync(shareAbs, { withFileTypes: true }).filter((d) => d.isFile()).length;
const subFileCount = fs.readdirSync(path.join(shareAbs, 'sub'), { withFileTypes: true }).filter((d) => d.isFile()).length;

const sink = makeSink({
  phase: `scale-${N}`,
  rawName,
  meta: {
    portsAllowed: PORTS, root: ROOT_REL, dataDir: DATA_REL, N, H, TAGS, UPLOADERS, dataset: datasetLabel,
    rootFileCount, subFileCount, rootDirectories: dirCount, expectedRootEntries: rootFileCount + dirCount,
    seeding: 'node:sqlite DatabaseSync direct INSERT transaction into isolated perf DB after schema init; synthetic videos/tags/history, no product source or demo data touched',
    tokenPolicy: 'random per server start, Authorization Bearer; never recorded',
    httpClient: 'Node 24 node:http keep-alive Agent; full response body read; latency includes full body',
    setup: 'wipe perf data dir -> start release server once to create schema -> stop -> seed SQLite -> start release server on a verified free port in 8802-8809',
  },
});

let srv = null;
const wall0 = Date.now();

function seedDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  const COLOR_PALETTE = ['#0A84FF', '#5E5CE6', '#30B0C7', '#32ADE6', '#FF9F0A', '#FF375F', '#BF5AF2', '#248A3D'];
  const counts = {};
  try {
    db.exec('PRAGMA busy_timeout=10000');
    db.exec('BEGIN IMMEDIATE');
    const insTag = db.prepare('INSERT INTO tags(name, key, color, created_at) VALUES(?, ?, ?, ?)');
    for (let t = 0; t < TAGS; t++) {
      const name = `perf-tag-${String(t).padStart(2, '0')}`;
      insTag.run(name, name.toLowerCase(), COLOR_PALETTE[t % COLOR_PALETTE.length], now - 86400000 + t);
    }
    const tagIds = db.prepare('SELECT id FROM tags ORDER BY id ASC').all().map((r) => r.id);
    if (tagIds.length !== TAGS) throw new Error(`expected ${TAGS} tag ids, got ${tagIds.length}`);

    const insFileTag = db.prepare('INSERT INTO file_tags(file_key, tag_id, file_rel, created_at) VALUES(?, ?, ?, ?)');
    let fileTagCount = 0;
    let seq = 0;
    for (let i = 0; i < N; i++) {
      const rel = rootFileForIndex(i);
      const key = rel.toLowerCase();
      const a = i % TAGS;
      const b = (i * 7 + 3) % TAGS;
      insFileTag.run(key, tagIds[a], rel, now - 3600000 + (seq++));
      insFileTag.run(key, tagIds[b], rel, now - 3600000 + (seq++));
      fileTagCount += 2;
      if (i % 10 === 0) {
        const subRel = `sub/sub-${String(i).padStart(5, '0')}.dat`;
        insFileTag.run(subRel, tagIds[a], subRel, now - 3600000 + (seq++));
        fileTagCount++;
      }
    }
    counts.fileTags = fileTagCount;

    const insVideo = db.prepare(
      'INSERT INTO videos(extractor, source_id, title, uploader, duration_secs, upload_date, view_count, description, webpage_url, thumbnail_url, is_live, formats_count, metadata_json, first_seen_at, last_parsed_at, parsed_count) ' +
      'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < N; i++) {
      const id = String(i).padStart(6, '0');
      const pad5 = String(i).padStart(5, '0');
      insVideo.run(
        'perf', `perf-vid-${id}`, `Perf Video ${pad5} synthetic benchmark clip`, `PerfUploader ${String(i % UPLOADERS).padStart(2, '0')}`,
        60 + (i % 540), '20260101', 1000 + i,
        `Synthetic metadata row for Meridian performance dataset ${N}, item ${pad5}.`, `https://example.test/watch/perf-vid-${id}`,
        null, 0, 3, '{}', now - 86400000 + i * 1000, now - i * 1000, 1,
      );
    }
    counts.videos = N;

    const hCols = ['id', 'parse_id', 'video_id', 'url', 'title', 'uploader', 'extractor', 'source_id', 'thumbnail_url', 'duration_secs', 'format_key', 'format_label', 'format_selector', 'merge_ext', 'download_dir', 'status', 'error', 'downloaded_bytes', 'total_bytes', 'speed_bps', 'eta_secs', 'fragment_threads', 'output_stem', 'page_url', 'file_name', 'file_rel', 'file_size', 'created_at', 'started_at', 'updated_at', 'finished_at', 'archived_at'];
    const insHistory = db.prepare(`INSERT INTO download_history(${hCols.join(', ')}) VALUES (${hCols.map(() => '?').join(', ')})`);
    for (let i = 0; i < H; i++) {
      const id = String(i).padStart(6, '0');
      const mod = i % 10;
      const status = mod === 0 ? 'error' : mod === 1 ? 'canceled' : 'done';
      const archivedAt = now - i * 600000;
      const createdAt = archivedAt - 105000;
      const startedAt = archivedAt - 95000;
      const finishedAt = archivedAt - 1000;
      const size = 10485760 + (i % 100) * 4096;
      const done = status === 'done';
      const stem = `PerfUploader ${String(i % UPLOADERS).padStart(2, '0')} - Perf Video ${String(i).padStart(5, '0')} synthetic benchmark clip [hist-${id}]`;
      const fileName = done ? `${stem}.mp4` : null;
      insHistory.run(
        `hist-${id}`, null, null, `https://example.test/watch/hist-${id}`, `Perf History Video ${String(i).padStart(5, '0')}`,
        `PerfUploader ${String(i % UPLOADERS).padStart(2, '0')}`, 'perf', `hist-${id}`, null, 95,
        'best-mp4', 'MP4 · 1080p', 'best[ext=mp4]', null, 'Downloads', status,
        status === 'error' ? 'Simulated download failure for performance dataset' : status === 'canceled' ? '已取消' : null,
        done ? size : Math.floor(size / 3), done ? size : size, null, null, 4, stem,
        `https://example.test/watch/hist-${id}`, fileName, done ? `Downloads/${fileName}` : null, done ? size : null,
        createdAt, startedAt, archivedAt, finishedAt, archivedAt,
      );
    }
    counts.history = H;
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    counts.tags = db.prepare('SELECT COUNT(*) AS c FROM tags').get().c;
    counts.fileTagsActual = db.prepare('SELECT COUNT(*) AS c FROM file_tags').get().c;
    counts.videosActual = db.prepare('SELECT COUNT(*) AS c FROM videos').get().c;
    counts.historyActual = db.prepare('SELECT COUNT(*) AS c FROM download_history').get().c;
    counts.historyDone = db.prepare("SELECT COUNT(*) AS c FROM download_history WHERE status = 'done'").get().c;
    return counts;
  } finally {
    db.close();
  }
}

const filesRootJ = jsonValidator((j) => expect(j.path === '' && Array.isArray(j.entries) && j.entries.length === N + dirCount && j.total === j.entries.length, `root listing shape entries=${j.entries?.length} expected=${N + dirCount}`));
const filesSubJ = jsonValidator((j) => expect(j.path === 'sub' && j.entries?.length === N && j.total === N, `sub listing shape entries=${j.entries?.length}`));
const searchHitJ = jsonValidator((j) => expect(j.items?.length === SEARCH_HITS && j.total === SEARCH_HITS && j.truncated === false, `search-hit shape items=${j.items?.length} total=${j.total} expected=${SEARCH_HITS} truncated=${j.truncated}`));
const searchNeedleJ = jsonValidator((j) => expect(j.items?.length === 1 && j.total === 1 && j.items[0].name === 'needle-z-target.txt' && j.truncated === false, `search-needle shape items=${j.items?.length}`));
const facetsJ = jsonValidator((j) => expect(j.tags?.length === TAGS && j.authors?.length === UPLOADERS, `facets shape tags=${j.tags?.length} authors=${j.authors?.length}`));
const libraryJ = jsonValidator((j) => expect(j.items?.length === 24 && j.total === N && j.uploaders?.length === UPLOADERS && j.extractors?.length === 1, `library shape items=${j.items?.length} total=${j.total} uploaders=${j.uploaders?.length} extractors=${j.extractors?.length}`));
const libraryQJ = jsonValidator((j) => expect(j.items?.length === 24 && j.total === 100, `library-q shape items=${j.items?.length} total=${j.total}`));
const historyJ = jsonValidator((j) => expect(j.total === H && j.items?.length === Math.min(200, H), `history shape total=${j.total} items=${j.items?.length}`));
const overviewJ = jsonValidator((j) => expect(j.counts?.videos === N && j.counts?.historyDownloads === H && j.counts?.tags === TAGS && j.completedDownloads === Math.round(H * 0.8) && j.recentDownloads?.length === 5 && j.weekly?.length === 7, `overview shape counts=${JSON.stringify(j.counts)} completed=${j.completedDownloads}`));

const dataset = datasetLabel;
const tests = [];
const add = (o) => tests.push({ dataset, ...o });
for (const c of [1, 10]) {
  const warmup = c === 1 ? 10 : 16;
  add({ id: 'files-root', group: 'scale-files', path: '/api/files?path=', concurrency: c, samples: 100, warmup, validate: filesRootJ, notes: `root listing ${N} files + ${dirCount} dirs; enrichment loads all file_tags (${Math.round(N * 2.1)}), file_links (0), videos (${N}) per request` });
  add({ id: 'files-sub', group: 'scale-files', path: '/api/files?path=sub', concurrency: c, samples: 100, warmup, validate: filesSubJ, notes: `sub directory listing ${N} files; same global enrichment per request` });
  add({ id: 'search-hit', group: 'scale-search', path: '/api/files/search?q=scalehit&limit=300', concurrency: c, samples: 100, warmup, validate: searchHitJ, notes: `BFS recursive search q=scalehit&limit=300; ${SEARCH_HITS} hits` });
  add({ id: 'search-needle', group: 'scale-search', path: '/api/files/search?q=needle&limit=100', concurrency: c, samples: 100, warmup, validate: searchNeedleJ, notes: 'q=needle: single hit in nested/l1/l2/l3, scans tree' });
  add({ id: 'facets', group: 'scale-db', path: '/api/files/facets', concurrency: c, samples: 120, warmup, validate: facetsJ, notes: `${TAGS} tags on ${Math.round(N * 2.1)} file_tags, ${UPLOADERS} authors from ${N} videos` });
  add({ id: 'library-24', group: 'scale-db', path: '/api/library?limit=24', concurrency: c, samples: 120, warmup, validate: libraryJ, notes: `library first page; COUNT + LIKE filter + ORDER BY last_parsed_at + two GROUP BY facet queries over ${N} videos` });
  add({ id: 'library-q', group: 'scale-db', path: '/api/library?q=Perf%20Video%20001&limit=24', concurrency: c, samples: 100, warmup, validate: libraryQJ, notes: 'non-empty q => LIKE %...% over title/uploader/description on all videos, 100 matches' });
  add({ id: 'history-downloads-200', group: 'scale-db', path: '/api/history/downloads?limit=200', concurrency: c, samples: 120, warmup, validate: historyJ, notes: `${H} seeded history rows, mixed done/error/canceled, limit=200` });
  add({ id: 'overview', group: 'scale-db', path: '/api/overview', concurrency: c, samples: 120, warmup, validate: overviewJ, notes: '9 COUNT-ish queries + recent downloads(5) + parse list + weekly activity aggregation over download_history' });
}

try {
  fs.rmSync(dataAbs, { recursive: true, force: true });
  // 1) Create schema with the release binary, then stop it before direct seeding.
  const initSrv = await startOwnServer({ ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL, logBase: `perf-server-scale-${N}-init`, extraArgs: ['--token', token] });
  const initProc = getProcInfo(initSrv.pid);
  const initStop = await stopServer(initSrv);
  sink.meta.init = { pid: initSrv.pid, port: initSrv.port, readyMs: initSrv.readyMs, stopped: initStop.stopped, ws: initProc.workingSetMB };
  if (!initStop.stopped) throw new Error(`schema init server did not stop cleanly: ${JSON.stringify(initStop)}`);

  // 2) Seed synthetic metadata.
  const dbPath = path.join(dataAbs, 'meridian.sqlite');
  const tSeed = Date.now();
  const counts = seedDatabase(dbPath);
  sink.meta.seed = { ...counts, seedMs: Date.now() - tSeed, dbBytes: fs.statSync(dbPath).size };
  sink.meta.seed.expectedFileTags = Math.round(N * 2.1);
  if (counts.fileTagsActual !== Math.round(N * 2.1) || counts.videosActual !== N || counts.historyActual !== H || counts.tags !== TAGS) {
    throw new Error(`seed count mismatch: ${JSON.stringify(sink.meta.seed)}`);
  }
  saveSink(sink);

  // 3) Start the benchmark server against the seeded DB.
  srv = await startOwnServer({ ports: PORTS, rootRel: ROOT_REL, dataRel: DATA_REL, logBase: `perf-server-scale-${N}`, extraArgs: ['--token', token], preferRandom: true });
  sink.meta.server = { pid: srv.pid, port: srv.port, verifiedOwner: srv.verifiedOwner, log: srv.logRel, readyMs: srv.readyMs, wallReadyMs: srv.wallReadyMs, health: srv.health, attempts: srv.attempts };
  saveSink(sink);
  const before = getProcInfo(srv.pid);
  const wallStart = Date.now();
  await runTests({ port: srv.port, token, tests, sink, label: `scale-${N}` });
  const after = getProcInfo(srv.pid);
  sink.process = addProc(before, after, wallStart, Date.now());
  sink.meta.finishedAt = isoNow();
  saveSink(sink);
  console.log('FAILED_TESTS ' + JSON.stringify(readFailedTests(sink)));
  console.log('PROCESS ' + JSON.stringify({ before: { ws: before.workingSetMB, priv: before.privateMB, cpu: before.cpuSeconds }, after: { ws: after.workingSetMB, priv: after.privateMB, peakWs: after.peakWorkingSetMB, peakPriv: after.peakPrivateMB, cpu: after.cpuSeconds, threads: after.threads, handles: after.handles }, cpuPct: sink.process.avgCpuPercentOfOneCore }));
} catch (e) {
  sink.failures.push({ error: String(e?.stack || e).slice(0, 1800), at: isoNow() });
  saveSink(sink);
  console.error(`SCALE ${N} FAILED`, e);
  process.exitCode = 1;
} finally {
  if (srv) {
    const stopped = await stopServer(srv);
    sink.stop = stopped;
    saveSink(sink);
    console.log(`STOP ${JSON.stringify(stopped)} elapsed=${((Date.now() - wall0) / 1000).toFixed(1)}s`);
  }
}
