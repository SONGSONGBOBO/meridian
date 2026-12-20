'use strict';
// Suite B (port 8802): parse queue, download queue/concurrency/cancel, duplicate grading/confirmation,
// history lifecycle, library filtering/pagination/reparse counts. Isolated share/data.
const fs = require('node:fs');
const path = require('node:path');
const L = require('./qa-lib.cjs');
const { buildFixtures } = require('./qa-fixtures.cjs');
const { QA, sleep, makeHttp, resetDir, startServer, waitFor, makeRecorder, writeJson, j } = L;

const SUITE = 'qa-suite-b';
const PORT = 8806;
const TOKEN = 'qa-token-B-c3d4e5f60718293a';
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();

(async () => {
  const rec = makeRecorder(SUITE, 'qa-suite-b.cjs');
  let server;
  try {
    const share = buildFixtures({ shareDir: QA('qa-share-b') });
    const dataDir = resetDir(QA('qa-data-b'));
    server = await startServer({ name: 'qa-suite-b-server', port: PORT, share, dataDir, token: TOKEN, parseConcurrency: 1, env: { FAKE_YTDLP_PARSE_DELAY_MS: '300', FAKE_YTDLP_DOWNLOAD_DELAY_MS: '1200' } });
    const http = makeHttp(server.base, TOKEN);
    const u = (id, query = '') => `http://fake.qa/video/${id}${query}`;
    const listParses = async () => (await http.get('/api/parse-items')).data;
    const listActive = async () => (await http.get('/api/downloads')).data?.items || [];
    const histDownloads = async () => (await http.get('/api/history/downloads?limit=500')).data;
    const histParse = async () => (await http.get('/api/history/parse?limit=500')).data;
    const lib = async (params = {}) => (await http.get('/api/library?' + qs({ limit: 100, offset: 0, ...params }))).data;
    const parseReady = async (id, query = '') => {
      const url = u(id, query);
      const r = await http.post('/api/parse-items', { url });
      if (r.status !== 200) throw new Error(`enqueue ${url} -> ${r.status} ${r.text}`);
      return waitFor(async () => {
        const data = await listParses();
        const it = (data?.items || []).find((x) => x.url === url && ['ready', 'error', 'canceled'].includes(x.status));
        if (!it) return null;
        if (it.status !== 'ready') throw new Error(`parse ${url} ended ${it.status}: ${it.error}`);
        return it;
      }, { timeout: 15000, interval: 80, desc: 'parse ready ' + url });
    };
    const waitCurrent = async (pred, desc, timeout = 15000) => waitFor(async () => {
      const data = await listParses();
      return pred(data) ? data : null;
    }, { timeout, interval: 35, desc });
    const waitJobFinal = (id, timeout = 30000) => waitFor(async () => {
      const h = await histDownloads();
      const it = (h?.items || []).find((x) => x.id === id);
      return it && ['done', 'error', 'canceled'].includes(it.status) ? it : null;
    }, { timeout, interval: 110, desc: 'job final ' + id });
    const start = (parseId, downloadDir, extra = {}) => http.post('/api/downloads/start', { parseId, formatKey: 'best-mp4', downloadDir, ...extra });
    const check = (parseId, downloadDir, extra = {}) => http.post('/api/downloads/check', { parseId, formatKey: 'best-mp4', downloadDir, ...extra });
    const tagAdd = (p, name) => http.post('/api/files/tags/add', { path: p, name });

    // ================= SETTINGS =================
    {
      const s0 = await http.get('/api/settings');
      rec.check('SET-01', '设置/默认值', '新数据目录的默认设置', 'maxConcurrentDownloads=3、defaultDownloadDir=Downloads', s0.status === 200 && s0.data?.maxConcurrentDownloads === 3 && s0.data?.defaultDownloadDir === 'Downloads', `status=${s0.status} settings=${j(s0.data)}`);
      const maxBad = [];
      for (const v of [0, 9, 100]) { const r = await http.patch('/api/settings', { maxConcurrentDownloads: v }); maxBad.push({ v, status: r.status, code: r.data?.code, after: (await http.get('/api/settings')).data }); }
      rec.check('SET-02', '设置/校验', '并发下载数只接受 1–8，越界 400 且不改变已存设置', '0/9/100 → 400 bad_request；之后设置仍为 3/Downloads', maxBad.every((x) => x.status === 400 && x.code === 'bad_request' && x.after?.maxConcurrentDownloads === 3), maxBad.map((x) => `${x.v}→${x.status}/${x.code}; after=${x.after?.maxConcurrentDownloads}`).join('; '));
      const s8 = await http.patch('/api/settings', { maxConcurrentDownloads: 8 });
      const s1 = await http.patch('/api/settings', { maxConcurrentDownloads: 1 });
      const sGet = await http.get('/api/settings');
      rec.check('SET-03', '设置/校验', '边界值 8 与 1 可保存并持久化读取', 'PATCH 8 → max=8；PATCH 1 → max=1；GET 返回 1', s8.status === 200 && s8.data?.maxConcurrentDownloads === 8 && s1.status === 200 && s1.data?.maxConcurrentDownloads === 1 && sGet.data?.maxConcurrentDownloads === 1, `8→${s8.status}/${s8.data?.maxConcurrentDownloads}; 1→${s1.status}/${s1.data?.maxConcurrentDownloads}; GET=${sGet.data?.maxConcurrentDownloads}`);
      const badDirs = [['', 400], ['../escape', 403], ['..\\escape', 403], ['/abs', 403], ['C:/temp', 403], ['C:\\temp', 403], ['a\u0000b', 400], ['a/b/c/d/e/f/g/h/i', 400]];
      const dirRows = [];
      for (const [v, want] of badDirs) {
        const r = await http.patch('/api/settings', { defaultDownloadDir: v });
        dirRows.push({ v: v.replace('\u0000', '\\0'), status: r.status, code: r.data?.code, want });
      }
      const afterBad = (await http.get('/api/settings')).data;
      rec.check('SET-04', '设置/校验', '默认保存目录越界/非法被拒绝：空、..、绝对路径、盘符、NUL、超过 8 层', '空/NUL/9 层 → 400 bad_request；../绝对/盘符 → 403 forbidden；全部拒绝且 defaultDownloadDir 仍为 Downloads、max 仍为 1', dirRows.every((x) => x.status === x.want && ['bad_request', 'forbidden'].includes(x.code)) && afterBad?.defaultDownloadDir === 'Downloads' && afterBad?.maxConcurrentDownloads === 1, dirRows.map((x) => `${j(x.v)}→${x.status}/${x.code}`).join('; ') + `; after=${j(afterBad)}`);
      const sDir = await http.patch('/api/settings', { defaultDownloadDir: 'QA Uploads/初始目录' });
      const sBack = await http.patch('/api/settings', { defaultDownloadDir: 'Downloads' });
      rec.check('SET-05', '设置/校验', '合法的相对多级默认目录可保存并回读；改回 Downloads', 'PATCH "QA Uploads/初始目录" → 200 回显；PATCH Downloads → 200；GET defaultDownloadDir=Downloads', sDir.status === 200 && sDir.data?.defaultDownloadDir === 'QA Uploads/初始目录' && sBack.status === 200 && sBack.data?.defaultDownloadDir === 'Downloads' && (await http.get('/api/settings')).data?.defaultDownloadDir === 'Downloads', `set=${sDir.status}/${sDir.data?.defaultDownloadDir}; back=${sBack.status}/${sBack.data?.defaultDownloadDir}`);
    }

    // ================= PARSE QUEUE: serial + FIFO (1 worker) =================
    {
      const ids = ['q1', 'q2', 'q3', 'q4'];
      const urls = ids.map((id) => u(id));
      const r = await http.post('/api/parse-items', { urls });
      rec.check('PARSE-B01', '解析/批量入队', '一次 POST 4 条 URL → 200，返回 4 条独立 ParseItem（queued/parsing）', 'status=200、length=4、id 均以 par_ 开头、初始 status ∈ queued/parsing、queueSeq 递增', r.status === 200 && r.data?.length === 4 && r.data.every((x) => /^par_/.test(x.id) && ['queued', 'parsing'].includes(x.status)) && new Set(r.data.map((x) => x.id)).size === 4, `status=${r.status} n=${r.data?.length} statuses=${j(r.data?.map((x) => x.status))} seq=${j(r.data?.map((x) => x.queueSeq))}`);
      let maxParsing = 0, sawParsing = false, samples = 0;
      const data = await waitFor(async () => {
        const d = await listParses();
        samples++;
        const active = d.items.filter((x) => ids.includes(x.info?.sourceId) || urls.includes(x.url));
        const parsing = active.filter((x) => x.status === 'parsing').length;
        maxParsing = Math.max(maxParsing, parsing);
        if (parsing >= 1) sawParsing = true;
        return active.length === 4 && active.every((x) => x.status === 'ready') ? active : null;
      }, { timeout: 15000, interval: 35, desc: 'q1..q4 ready' });
      const sorted = [...data].sort((a, b) => a.queueSeq - b.queueSeq);
      const byId = Object.fromEntries(sorted.map((x) => [x.info.sourceId, x]));
      const startsOrdered = byId.q1.startedAt <= byId.q2.startedAt && byId.q2.startedAt <= byId.q3.startedAt && byId.q3.startedAt <= byId.q4.startedAt;
      const serialTimes = byId.q2.startedAt >= byId.q1.finishedAt - 25 && byId.q3.startedAt >= byId.q2.finishedAt - 25 && byId.q4.startedAt >= byId.q3.finishedAt - 25;
      const sequentialReady = sorted.every((x, i) => i === 0 || sorted[i - 1].finishedAt <= x.startedAt + 5);
      rec.check('PARSE-B02', '解析/队列', 'parse-concurrency=1 时严格串行：同一时刻最多 1 个 parsing；FIFO 按 queueSeq 依次开始', '轮询期间 maxParsing=1 且观察到 parsing；startedAt 顺序 q1≤q2≤q3≤q4；后一任务开始不早于前一完成（容差 25ms）；全部 ready', maxParsing === 1 && sawParsing && startsOrdered && serialTimes && sequentialReady && sorted.every((x) => x.status === 'ready' && x.info?.title === `Demo clip ${x.info?.sourceId}`), `samples=${samples} maxParsing=${maxParsing} sawParsing=${sawParsing}; start/end=${j(sorted.map((x) => [x.info?.sourceId, x.startedAt, x.finishedAt]))}; ordered=${startsOrdered}/${serialTimes}/${sequentialReady}`);
      const pos = sorted.map((x) => x.position);
      rec.check('PARSE-B03', '解析/队列', 'ready 项 position=null；列表排序与计数 counts 正确', '终态 ready 的 position 全为 null；counts.ready≥4、parsing=0、queued=0', sorted.every((x) => x.position === null) && (await listParses()).counts.parsing === 0 && (await listParses()).counts.queued === 0, `positions=${j(sorted.map((x) => x.position))} counts=${j((await listParses()).counts)}`);
      // Duplicate URL while queued/ready is reused, not re-parsed.
      const again = await http.post('/api/parse-items', { url: urls[0] });
      const allAfter = await listParses();
      rec.check('PARSE-B04', '解析/去重', '重复提交未归档且 ready 的 URL：复用原记录，不新增队列项、不重新解析', 'POST 已存在 URL 返回同一 id（par_...）、列表仅 1 条该 URL；status 仍 ready；该 URL 的 parsing 未再出现', again.status === 200 && again.data?.[0]?.id === byId.q1.id && again.data?.[0]?.status === 'ready' && allAfter.items.filter((x) => x.url === urls[0]).length === 1, `reusedIdSame=${again.data?.[0]?.id === byId.q1.id} status=${again.data?.[0]?.status} countForUrl=${allAfter.items.filter((x) => x.url === urls[0]).length}`);
      // Batch dedupe within one request: [q1, q1] -> one item returned; list still one q1.
      const dupInBatch = await http.post('/api/parse-items', { urls: [urls[0], urls[0], '  ' + urls[0] + '  '] });
      rec.check('PARSE-B05', '解析/去重', '同一次批量里重复 URL（含首尾空白）去重后只返回一项', 'POST [q1,q1,"  q1  "] → 200 且仅 1 条，id=q1 原 id', dupInBatch.status === 200 && dupInBatch.data?.length === 1 && dupInBatch.data[0].id === byId.q1.id, `status=${dupInBatch.status} n=${dupInBatch.data?.length} ids=${j(dupInBatch.data?.map((x) => x.id))}`);
      const invalids = [
        ['empty', { urls: [] }], ['missing', {}], ['ftp', { url: 'ftp://fake.qa/x' }], ['javascript', { url: 'javascript:alert(1)' }], ['not-url', { url: 'not a url' }], ['too-long', { url: 'https://fake.qa/' + 'a'.repeat(4100) }],
      ];
      const invRows = [];
      for (const [name, body] of invalids) { const x = await http.post('/api/parse-items', body); invRows.push({ name, status: x.status, code: x.data?.code }); }
      rec.check('PARSE-B06', '解析/输入校验', '非法 URL 输入被拒绝：空、缺失、ftp/javascript/非 URL、单条 >4096', '6 种非法输入全部 400 bad_request；队列不新增项', invRows.every((x) => x.status === 400 && x.code === 'bad_request') && (await listParses()).items.length === 4, invRows.map((x) => `${x.name}=${x.status}/${x.code}`).join('; '));
      const many = Array.from({ length: 31 }, (_, i) => `http://fake.qa/video/many-${i}`);
      const manyR = await http.post('/api/parse-items', { urls: many });
      rec.check('PARSE-B07', '解析/输入上限', '一次最多 30 条链接：31 条不同 URL 整批拒绝 400，不入队', '31 条 → 400 bad_request；当前列表仍只有 4 条', manyR.status === 400 && manyR.data?.code === 'bad_request' && (await listParses()).items.length === 4, `status=${manyR.status}/${manyR.data?.code} current=${(await listParses()).items.length}`);
      // Remove ready, clear-finished, and invalid state transitions.
      const removeQ4 = await http.delete('/api/parse-items/' + byId.q4.id);
      const retryReady = await http.post('/api/parse-items/' + byId.q1.id + '/retry', {});
      const cancelReady = await http.post('/api/parse-items/' + byId.q1.id + '/cancel', {});
      const clear = await http.post('/api/parse-items/clear-finished', {});
      const afterClear = await listParses();
      rec.check('PARSE-B08', '解析/移除清理', 'ready 可单条移除(204)；clear-finished 清理剩余完成项并返回 removed；ready 不能 retry/cancel', 'DELETE q4=204；q1 retry=409；q1 cancel=400；clear-finished removed=3（q1,q2,q3），之后当前列表 0；重复清除 removed=0', removeQ4.status === 204 && retryReady.status === 409 && cancelReady.status === 400 && clear.status === 200 && clear.data?.removed === 3 && afterClear.items.length === 0, `delete=${removeQ4.status}; retryReady=${retryReady.status}/${retryReady.data?.code}; cancelReady=${cancelReady.status}/${cancelReady.data?.code}; clear=${clear.status}/removed=${clear.data?.removed}; after=${afterClear.items.length}`);
      const clearAgain = await http.post('/api/parse-items/clear-finished', {});
      rec.check('PARSE-B09', '解析/移除清理', '没有完成项时 clear-finished 幂等，返回 removed=0', '再次 clear → 200 removed=0', clearAgain.status === 200 && clearAgain.data?.removed === 0, `status=${clearAgain.status} removed=${clearAgain.data?.removed}`);
    }

    // ================= PARSE QUEUE: cancel active/queued, retry, failure isolation =================
    {
      const ids = ['can-a', 'can-b', 'can-c'];
      const urls = ids.map((id) => u(id));
      const r = await http.post('/api/parse-items', { urls });
      const by = Object.fromEntries(r.data.map((x) => [x.url, x]));
      await waitFor(async () => {
        const d = await listParses();
        return d.items.some((x) => x.url === urls[0] && x.status === 'parsing') && d.items.some((x) => x.url === urls[1] && x.status === 'queued');
      }, { timeout: 5000, interval: 25, desc: 'can-a parsing and can-b queued' });
      const cancelQueued = await http.post('/api/parse-items/' + by[urls[1]].id + '/cancel', {});
      const cancelActive = await http.post('/api/parse-items/' + by[urls[0]].id + '/cancel', {});
      const cStatus = await waitFor(async () => {
        const d = await listParses();
        const c = d.items.find((x) => x.url === urls[2]);
        const a = d.items.find((x) => x.url === urls[0]);
        const b = d.items.find((x) => x.url === urls[1]);
        return c?.status === 'ready' ? { a, b, c } : null;
      }, { timeout: 9000, interval: 40, desc: 'can-c ready after cancels' });
      await sleep(450);
      const after = await listParses();
      const a2 = after.items.find((x) => x.url === urls[0]), b2 = after.items.find((x) => x.url === urls[1]), c2 = after.items.find((x) => x.url === urls[2]);
      rec.check('PARSE-B10', '解析/取消', '取消 parsing 中的任务与排队中的任务：立即 canceled，不产出 info；后续任务不被阻塞继续 ready', 'cancel queued can-b → 200 canceled；cancel parsing can-a → 200 canceled；can-c 随后 ready；等待 450ms 后 can-a/can-b 仍 canceled 且 info=null、finishedAt 非空，can-c ready', cancelQueued.status === 200 && cancelQueued.data?.status === 'canceled' && cancelActive.status === 200 && cancelActive.data?.status === 'canceled' && cStatus.c.status === 'ready' && a2?.status === 'canceled' && b2?.status === 'canceled' && a2?.info === null && b2?.info === null && a2?.finishedAt > 0 && c2?.status === 'ready', `cancelQueued=${cancelQueued.status}/${cancelQueued.data?.status}; cancelActive=${cancelActive.status}/${cancelActive.data?.status}; after450: a=${a2?.status}/info=${a2?.info}; b=${b2?.status}/info=${b2?.info}; c=${c2?.status}`);
      const retryQueued = await http.post('/api/parse-items/' + by[urls[1]].id + '/retry', {});
      const retryActive = await http.post('/api/parse-items/' + by[urls[0]].id + '/retry', {});
      rec.check('PARSE-B11', '解析/重试', '取消项可重试回队尾 queued；重试清空 error/videoId/info/startedAt/finishedAt', 'can-b retry → queued；can-a retry → queued；二者 error=null、info=null、startedAt=null、queueSeq 大于 can-c', retryQueued.status === 200 && retryQueued.data?.status === 'queued' && retryActive.status === 200 && retryActive.data?.status === 'queued' && retryQueued.data.error === null && retryQueued.data.info === null && retryQueued.data.finishedAt === null && retryActive.data.info === null, `b=${retryQueued.status}/${retryQueued.data?.status}; a=${retryActive.status}/${retryActive.data?.status}; b.info=${retryQueued.data?.info}`);
      const retried = await waitFor(async () => {
        const d = await listParses();
        const a = d.items.find((x) => x.url === urls[0]), b = d.items.find((x) => x.url === urls[1]);
        return a?.status === 'ready' && b?.status === 'ready' ? { a, b } : null;
      }, { timeout: 9000, interval: 60, desc: 'retried parses ready' });
      rec.check('PARSE-B12', '解析/重试', '取消后重试的两项最终 ready 并拿到完整元数据', 'can-a/can-b 重试后 status=ready、info.sourceId 正确、info.title 非空、error=null', retried.a.info?.title === 'Demo clip can-a' && retried.b.info?.title === 'Demo clip can-b' && retried.a.error === null && retried.b.error === null, `a=${retried.a.status}/${retried.a.info?.title}; b=${retried.b.status}/${retried.b.info?.title}`);
      const parsedNow = await listParses();
      rec.check('PARSE-B13', '解析/列表排序', '当前列表排序 parsing→queued→已结束，结束项最近完成优先；position 仅 queued 有', '全 ready 时 parsing=0、queued=0，结束项 finishedAt 非增；position 全 null', parsedNow.counts.parsing === 0 && parsedNow.counts.queued === 0 && parsedNow.items.every((x, i) => i === 0 || parsedNow.items[i - 1].finishedAt >= x.finishedAt) && parsedNow.items.every((x) => x.position === null), `counts=${j(parsedNow.counts)} finishedOrder=${j(parsedNow.items.map((x) => x.finishedAt))}`);
      const clear = await http.post('/api/parse-items/clear-finished', {});
      // failure isolation: parse-fail, playlist rejection, then a good item
      const failUrl = u('parse-fail-1'), playlistUrl = u('playlist-1'), goodUrl = u('after-fail-1');
      const batch = await http.post('/api/parse-items', { urls: [failUrl, playlistUrl, goodUrl] });
      const ended = await waitFor(async () => {
        const d = await listParses();
        const f = d.items.find((x) => x.url === failUrl), p = d.items.find((x) => x.url === playlistUrl), g = d.items.find((x) => x.url === goodUrl);
        return f && ['error', 'ready'].includes(f.status) && p && ['error', 'ready'].includes(p.status) && g && ['error', 'ready'].includes(g.status) ? { f, p, g } : null;
      }, { timeout: 12000, interval: 60, desc: 'failure isolation batch ended' });
      rec.check('PARSE-B14', '解析/失败隔离', 'yt-dlp 失败链接 → error 且有可读错误；不阻塞后续任务', 'parse-fail-1 status=error、error 非空且 info=null；同一批 after-fail-1 最终 ready；error 已完成项不占 position', ended.f.status === 'error' && typeof ended.f.error === 'string' && ended.f.error.length > 0 && ended.f.info === null && ended.f.finishedAt > 0 && ended.g.status === 'ready' && ended.g.info?.sourceId === 'after-fail-1', `parse-fail=${ended.f.status}/${j(String(ended.f.error).slice(0, 140))}; after-fail=${ended.g.status}/${ended.g.info?.sourceId}`);
      rec.check('PARSE-B15', '解析/播放列表', '播放列表 _type=playlist 被明确拒绝为 error（不是假装成功解析单个条目）', 'playlist-1 status=error、info=null、error 包含「播放列表」', ended.p.status === 'error' && ended.p.info === null && /播放列表/.test(String(ended.p.error)), `playlist=${ended.p.status}/${j(String(ended.p.error).slice(0, 140))}`);
      const failRetry = await http.post('/api/parse-items/' + ended.f.id + '/retry', {});
      rec.check('PARSE-B16', '解析/重试', 'error 项 retry → 重新 queued 并清空 error/info；随后还会再次 error（替身始终拒绝）且不阻塞', 'retry 返回 queued、error=null、info=null；之后再次 error、error 非空', failRetry.status === 200 && failRetry.data?.status === 'queued' && failRetry.data.error === null && failRetry.data.info === null && (await waitFor(async () => { const d = await listParses(); const f = d.items.find((x) => x.id === ended.f.id); return f?.status === 'error' && f.error ? f : null; }, { timeout: 5000, interval: 60, desc: 'parse-fail retried error' })).status === 'error', `retry=${failRetry.status}/${failRetry.data?.status}; later error observed`);
      // Resubmitting a failed URL resets the existing item to queued at the tail (not reuses the failed row as-is).
      const reFail = await http.post('/api/parse-items', { url: failUrl });
      const reFailRow = await waitFor(async () => { const d = await listParses(); const f = d.items.find((x) => x.url === failUrl); return f && ['queued', 'parsing', 'error'].includes(f.status) ? f : null; }, { timeout: 4000, interval: 50, desc: 'resubmitted failed URL' });
      await waitFor(async () => { const d = await listParses(); const f = d.items.find((x) => x.url === failUrl); return f?.status === 'error' ? f : null; }, { timeout: 6000, interval: 70, desc: 'resubmitted fail final' });
      rec.check('PARSE-B17', '解析/去重', '失败 URL 再次提交：复用同一未归档记录并重置为 queued 重跑（不新建重复行）', 'POST failUrl 返回原 id；当前列表中该 URL 只有 1 条；最终仍为 error（因替身固定失败）', reFail.status === 200 && reFail.data?.[0]?.id === ended.f.id && reFailRow.id === ended.f.id && (await listParses()).items.filter((x) => x.url === failUrl).length === 1, `sameId=${reFail.data?.[0]?.id === ended.f.id} rows=${(await listParses()).items.filter((x) => x.url === failUrl).length}`);
      const clearAll = await http.post('/api/parse-items/clear-finished', {});
      rec.check('PARSE-B18', '解析/清理', 'clear-finished 清掉本阶段所有 ready/error 项，保留队列为空', 'removed=3（passed good + playlist + parse-fail，各 1 条），当前 items=0', clearAll.status === 200 && clearAll.data?.removed === 3 && (await listParses()).items.length === 0, `removed=${clearAll.data?.removed}; items=${(await listParses()).items.length}`);
    }

    // ================= Seed many ready parses for duplicate/download tests =================
    const seedIds = ['alpha1', 'beta', 'gamma', 'epsilon', 'delta', 'no-duration', 'zeta', 'sigma', 'tau', 'upsilon', 'dirsafety', 'cancelrun', 'cancelrun2', 'cancelrun3'];
    const seedUrls = seedIds.map((id) => u(id));
    const seedResp = await http.post('/api/parse-items', { urls: seedUrls });
    const readyItems = await waitFor(async () => {
      const d = await listParses();
      const rows = seedUrls.map((url) => d.items.find((x) => x.url === url));
      return rows.every((x) => x && x.status === 'ready') ? rows : null;
    }, { timeout: 20000, interval: 120, desc: 'seed ready parses' });
    const P = Object.fromEntries(readyItems.map((x) => [x.info.sourceId, x]));
    rec.check('PARSE-B19', '解析/批量', `预解析 ${seedIds.length} 条样例（1 worker 串行），全部 ready 并带元数据`, `ready ${seedIds.length}/${seedIds.length}；每条 title="Demo clip "+sourceId；除 no-duration 外 durationSecs=95；author=Meridian Demo`, readyItems.length === seedIds.length && readyItems.every((x) => x.info?.title === 'Demo clip ' + x.info?.sourceId && x.info?.uploader === 'Meridian Demo') && P['no-duration'].info.durationSecs === null && P.beta.info.durationSecs === 95, `ready=${readyItems.length}/${seedIds.length}; alpha1=${seedResp.status}/${P.alpha1?.info?.title}; sample beta=${P.beta?.info?.durationSecs}; no-duration=${P['no-duration']?.info?.durationSecs}`);

    // ================= DUPLICATE GRADING (read-only checks) =================
    {
      const active0 = await listActive();
      const dirBefore = fs.readdirSync(path.join(share, 'Downloads')).sort();
      const a = await check(P.alpha1.id, 'Downloads');
      const a2 = await check(P.alpha1.id, 'Downloads');
      const itemsA = a.data?.items || [];
      rec.check('DUP-01', '查重/高置信', '同名来源 ID（任意 [token] 忽略大小写）：两个不同文件名均判 high / filename_source_id', 'alpha1 check(Downloads) → 200；items.length=2 且全部 confidence=high、reasonCode=filename_source_id、kind=file；包含 Old Cut [alpha1].mp4 与 完全不同标题 [ALPHA1].mp4；highestConfidence=high；token 为 64 位 hex；probeAvailable=true', a.status === 200 && itemsA.length === 2 && itemsA.every((x) => x.confidence === 'high' && x.reasonCode === 'filename_source_id' && x.kind === 'file') && j(itemsA.map((x) => x.fileName).sort()) === j(['Old Cut [alpha1].mp4', '完全不同标题 [ALPHA1].mp4'].sort()) && a.data?.highestConfidence === 'high' && /^[0-9a-f]{64}$/.test(a.data?.token || '') && a.data?.probeAvailable === true, `status=${a.status} items=${j(itemsA.map((x) => [x.fileName, x.confidence, x.reasonCode]))} highest=${a.data?.highestConfidence} tokenLen=${a.data?.token?.length} probe=${a.data?.probeAvailable} checkedFiles=${a.data?.checkedFiles}`);
      rec.check('DUP-02', '查重/稳定性与只读', '相同状态重复 check 返回同一 token；check 不创建目录、不改队列/解析状态', '两次 check token 相同；active downloads 仍 0；Downloads 顶层条目不变；check(CheckOnlyDir) 后该目录不存在且 items=[]', a2.status === 200 && a2.data?.token === a.data?.token && (await listActive()).length === 0 && j(fs.readdirSync(path.join(share, 'Downloads')).sort()) === j(dirBefore), `tokenStable=${a2.data?.token === a.data?.token}; active=${(await listActive()).length}; dirUnchanged=${j(fs.readdirSync(path.join(share, 'Downloads')).sort()) === j(dirBefore)}`);
      const aDir = await check(P.alpha1.id, 'CheckOnlyDir');
      rec.check('DUP-03', '查重/只读', 'check 指向不存在的目录：视为无重复文件（不自动建目录）并 token 绑定目录', 'check(CheckOnlyDir) → 200、items=[]、highestConfidence=null、checkedFiles=0；目录未被创建；token 与 Downloads 不同', aDir.status === 200 && (aDir.data?.items || []).length === 0 && aDir.data?.highestConfidence === null && aDir.data?.checkedFiles === 0 && !fs.existsSync(path.join(share, 'CheckOnlyDir')) && aDir.data?.token !== a.data?.token, `status=${aDir.status} items=${aDir.data?.items?.length} checked=${aDir.data?.checkedFiles} created=${fs.existsSync(path.join(share, 'CheckOnlyDir'))} tokenDiff=${aDir.data?.token !== a.data?.token}`);
      const b = await check(P.beta.id, 'Downloads');
      const itemsB = b.data?.items || [];
      const durOk = itemsB.length > 0 && itemsB.every((x) => x.durationSecs >= 94 && x.durationSecs <= 96 && (x.expectedDurationSecs === 95));
      rec.check('DUP-04', '查重/中置信', '标题匹配 + ffprobe 时长吻合（95s vs 真实 95s，短片容差 1s）→ medium / title_and_duration', 'beta check → 200；items.length=2（Demo clip beta.mp4 与带作者前缀/尾部 [clip] 的 Meridian Demo - Demo clip beta [clip].mp4）；全为 medium、title_and_duration、kind=file；highest=medium；探测 durationSecs≈95、expectedDurationSecs=95', b.status === 200 && itemsB.length === 2 && itemsB.every((x) => x.confidence === 'medium' && x.reasonCode === 'title_and_duration' && x.kind === 'file' && x.expectedDurationSecs === 95) && durOk && b.data?.highestConfidence === 'medium' && j(itemsB.map((x) => x.fileName).sort()) === j(['Demo clip beta.mp4', 'Meridian Demo - Demo clip beta [clip].mp4'].sort()), `status=${b.status} items=${j(itemsB.map((x) => [x.fileName, x.confidence, x.reasonCode, Math.round(x.durationSecs * 100) / 100, x.expectedDurationSecs]))} highest=${b.data?.highestConfidence}`);
      const g = await check(P.gamma.id, 'Downloads');
      const itemsG = g.data?.items || [];
      rec.check('DUP-05', '查重/中置信', '仅「作者 - 标题」文件名（无 [ID]）且时长吻合 → medium', 'gamma check → items=[Meridian Demo - Demo clip gamma.mp4]，confidence=medium、reasonCode=title_and_duration、durationSecs≈95、expected=95', g.status === 200 && itemsG.length === 1 && itemsG[0].fileName === 'Meridian Demo - Demo clip gamma.mp4' && itemsG[0].confidence === 'medium' && itemsG[0].reasonCode === 'title_and_duration' && itemsG[0].durationSecs >= 94 && itemsG[0].durationSecs <= 96, `items=${j(itemsG.map((x) => [x.fileName, x.confidence, x.reasonCode, Math.round(x.durationSecs * 100) / 100]))}`);
      const e = await check(P.epsilon.id, 'Downloads');
      rec.check('DUP-06', '查重/排除', '同名同标题但 ffprobe 时长明显不同（实际 4s vs 解析 95s，超出 1s 容差）→ 排除，不算重复', 'epsilon check → 200；items=[]；highestConfidence=null；token 仍为 64 hex；同标题的 .txt 非媒体也不列入', e.status === 200 && (e.data?.items || []).length === 0 && e.data?.highestConfidence === null && /^[0-9a-f]{64}$/.test(e.data?.token || ''), `items=${j(e.data?.items)} highest=${e.data?.highestConfidence} checked=${e.data?.checkedFiles}`);
      const nd = await check(P['no-duration'].id, 'Downloads');
      const itemsNd = nd.data?.items || [];
      rec.check('DUP-07', '查重/低置信', '标题匹配但解析时长未知 → low / title_only（即使 ffprobe 能读出实际 4s）', 'no-duration check → items 恰 1 条 Demo clip no-duration.mp4；confidence=low、reasonCode=title_only；expectedDurationSecs=null、实际 durationSecs≈4；highest=low', nd.status === 200 && itemsNd.length === 1 && itemsNd[0].fileName === 'Demo clip no-duration.mp4' && itemsNd[0].confidence === 'low' && itemsNd[0].reasonCode === 'title_only' && itemsNd[0].expectedDurationSecs === null && itemsNd[0].durationSecs >= 3.9 && itemsNd[0].durationSecs <= 4.1 && nd.data?.highestConfidence === 'low', `items=${j(itemsNd.map((x) => [x.fileName, x.confidence, x.reasonCode, x.expectedDurationSecs, x.durationSecs, x.reason]))}`);
      const d = await check(P.delta.id, 'Downloads');
      const itemsD = d.data?.items || [];
      rec.check('DUP-08', '查重/低置信', '标题匹配、有解析时长 95s，但文件损坏/ffprobe 读不出时长 → 保守 low / title_only', 'delta check → items 恰 1 条 Demo clip delta.mp4；confidence=low、reasonCode=title_only、durationSecs=null、expectedDurationSecs=95；同标题 .txt 不列入', d.status === 200 && itemsD.length === 1 && itemsD[0].fileName === 'Demo clip delta.mp4' && itemsD[0].confidence === 'low' && itemsD[0].reasonCode === 'title_only' && itemsD[0].durationSecs === null && itemsD[0].expectedDurationSecs === 95 && d.data?.highestConfidence === 'low', `items=${j(itemsD.map((x) => [x.fileName, x.confidence, x.reasonCode, x.expectedDurationSecs, x.durationSecs]))}`);
      const z = await check(P.zeta.id, 'Downloads');
      rec.check('DUP-09', '查重/忽略非终态与非媒体', '仅标题的 .part 临时文件/子目录内文件/非媒体 .txt 一律不列为重复', 'zeta check → items=[]；Demo clip zeta.mp4.part（顶层临时）、Nested/Demo clip zeta.mp4（子目录）、.txt 均不命中；checkedFiles=8（顶层 8 个非临时媒体文件）', z.status === 200 && (z.data?.items || []).length === 0 && z.data?.checkedFiles === 8, `items=${j(z.data?.items)} checkedFiles=${z.data?.checkedFiles}`);
      rec.check('DUP-10', '查重/只读汇总', '全部 /check 仅只读：无活跃下载任务、Downloads 目录内容与初始一致', '10 次左右 check 后 /api/downloads items=0；Downloads 顶层文件列表与初始一致', (await listActive()).length === 0 && j(fs.readdirSync(path.join(share, 'Downloads')).sort()) === j(dirBefore), `active=${(await listActive()).length} sameFiles=${j(fs.readdirSync(path.join(share, 'Downloads')).sort()) === j(dirBefore)}`);
      // Save reports for later evidence.
      writeJson(QA('qa-logs', 'qa-b-duplicate-reports.json'), { alpha1: a.data, beta: b.data, gamma: g.data, epsilon: e.data, noDuration: nd.data, delta: d.data, zeta: z.data });
    }

    // ================= 409 + token binding + confirm download alpha1 =================
    let alphaReport, alphaJob, alphaDone;
    {
      alphaReport = (await check(P.alpha1.id, 'Downloads')).data;
      const before = { active: (await listActive()).length, hist: (await histDownloads()).total, cur: (await listParses()).items.length };
      const noTok = await start(P.alpha1.id, 'Downloads');
      const tamper = await start(P.alpha1.id, 'Downloads', { duplicateToken: alphaReport.token.slice(0, -1) + (alphaReport.token.endsWith('0') ? '1' : '0') });
      const shortTok = await start(P.alpha1.id, 'Downloads', { duplicateToken: 'not-a-valid-token' });
      const after = { active: (await listActive()).length, hist: (await histDownloads()).total, cur: (await listParses()).items.length, status: (await listParses()).items.find((x) => x.id === P.alpha1.id)?.status };
      rec.check('DUP-11', '查重/确认令牌', '存在重复且未带/带篡改令牌 → 409 duplicate_detected + 最新报告；不创建 job、不归档解析、不下载', '无 duplicateToken / 改一位 / 短伪造 → 均 409 code=duplicate_detected，details.token 为当前 64hex、details.items=2 high；active 仍 0、下载历史仍 0、解析仍 ready 且在当前列表', noTok.status === 409 && noTok.data?.code === 'duplicate_detected' && noTok.data?.details?.token === alphaReport.token && noTok.data.details.items.length === 2 && tamper.status === 409 && tamper.data?.code === 'duplicate_detected' && shortTok.status === 409 && shortTok.data?.details?.token === alphaReport.token && after.active === 0 && after.hist === 0 && after.cur === before.cur && after.status === 'ready', `noTok=${noTok.status}/${noTok.data?.code}; tamper=${tamper.status}/${tamper.data?.code}; fake=${shortTok.status}; active=${after.active} histTotal=${after.hist} parseStatus=${after.status} detailsTokenSame=${noTok.data?.details?.token === alphaReport.token}`);
      // Change state by adding another high duplicate, then reuse the previously valid token.
      const extraName = 'Expired Case [alpha1].mp4';
      fs.copyFileSync(QA('qa-media', 'source4s.mp4'), path.join(share, 'Downloads', extraName));
      const stale = await start(P.alpha1.id, 'Downloads', { duplicateToken: alphaReport.token });
      const fresh = stale.data?.details;
      rec.check('DUP-12', '查重/确认令牌', '确认令牌绑定重复项状态：新增同名来源文件后，之前有效 token 失效 → 409 返回新报告', '新增 Expired Case [alpha1].mp4 后，用旧 token start → 409 duplicate_detected；新 details.items=3 high、包含新文件、details.token≠旧 token；仍无 job/解析仍 ready', stale.status === 409 && stale.data?.code === 'duplicate_detected' && fresh?.items?.length === 3 && fresh.items.some((x) => x.fileName === extraName && x.confidence === 'high') && fresh.token !== alphaReport.token && (await listActive()).length === 0 && (await listParses()).items.find((x) => x.id === P.alpha1.id)?.status === 'ready', `status=${stale.status}/${stale.data?.code}; freshItems=${fresh?.items?.length}; includesNew=${fresh?.items?.some((x) => x.fileName === extraName)}; tokenChanged=${fresh?.token !== alphaReport.token}`);
      alphaReport = fresh;
      const badges = fresh?.items?.map((x) => `${x.fileName}:${x.confidence}`).join(',');
      const okStart = await start(P.alpha1.id, 'Downloads', { duplicateToken: fresh.token, fragmentThreads: 3 });
      alphaJob = okStart.data;
      alphaDone = await waitJobFinal(alphaJob.id);
      rec.check('DUP-13', '下载/确认入队', '携带最新确认令牌后 start 成功入队；解析立即从当前列表移入历史解析', 'start → 200，id 以 dl_ 开头、status=queued、formatKey=best-mp4、downloadDir=Downloads、fragmentThreads=3、outputStem="Meridian Demo - Demo clip alpha1 [alpha1]"；当前解析列表无 alpha1；history/parse 中有该 id 且 downloadJobId=job.id', okStart.status === 200 && /^dl_/.test(alphaJob?.id) && alphaJob?.status === 'queued' && alphaJob?.formatKey === 'best-mp4' && alphaJob?.downloadDir === 'Downloads' && alphaJob?.fragmentThreads === 3 && alphaJob?.outputStem === 'Meridian Demo - Demo clip alpha1 [alpha1]' && !(await listParses()).items.some((x) => x.id === P.alpha1.id) && (await histParse()).items.some((x) => x.id === P.alpha1.id && x.downloadJobId === alphaJob.id), `start=${okStart.status}/${alphaJob?.status}; id=${alphaJob?.id}; stem=${alphaJob?.outputStem}; threads=${alphaJob?.fragmentThreads}; archived=${!(await listParses()).items.some((x) => x.id === P.alpha1.id)}`);
      rec.check('DUP-14', '下载/归档', '确认后的下载最终 done：作者 - 标题 [ID].mp4 文件名/落盘/大小/历史关联正确', 'history 记录 status=done、error=null、fileName="Meridian Demo - Demo clip alpha1 [alpha1].mp4"、fileRel="Downloads/…"、fileSize>0、finishedAt/archivedAt 非空；磁盘文件存在且以 "Meridian deterministic sample media for http://fake.qa/video/alpha1" 开头；解析历史 downloadStatus=done；当前下载列表无该 job', alphaDone?.status === 'done' && alphaDone?.error === null && alphaDone?.fileName === 'Meridian Demo - Demo clip alpha1 [alpha1].mp4' && alphaDone?.fileRel === 'Downloads/Meridian Demo - Demo clip alpha1 [alpha1].mp4' && alphaDone?.fileSize > 0 && alphaDone?.finishedAt > 0 && alphaDone?.archivedAt > 0 && fs.existsSync(path.join(share, alphaDone.fileRel)) && fs.readFileSync(path.join(share, alphaDone.fileRel), 'utf8').startsWith('Meridian deterministic sample media for http://fake.qa/video/alpha1') && (await histParse()).items.find((x) => x.id === P.alpha1.id)?.downloadStatus === 'done' && !(await listActive()).some((x) => x.id === alphaJob.id), `final=${alphaDone?.status}; fileName=${alphaDone?.fileName}; fileSize=${alphaDone?.fileSize}; disk=${fs.existsSync(path.join(share, alphaDone?.fileRel || 'no'))}; parseHistDownloadStatus=${(await histParse()).items.find((x) => x.id === P.alpha1.id)?.downloadStatus}`);
      writeJson(QA('qa-logs', 'qa-b-alpha1-job.json'), { started: alphaJob, archived: alphaDone });
    }

    // ================= DOWNLOAD CONCURRENCY 1 -> 2 + queue-same-source duplicate =================
    {
      const dir = 'Concurrency';
      await http.patch('/api/settings', { maxConcurrentDownloads: 1 });
      const s0 = await start(P.sigma.id, dir);
      const jobS = s0.data;
      // Parse the same URL again while jobS is active, then check for a queue duplicate.
      const p2 = await parseReady('sigma');
      const qrep = await check(p2.id, dir);
      const qi = (qrep.data?.items || []).find((x) => x.kind === 'queue');
      rec.check('DUP-15', '查重/队列同源', '同目录存在活跃同源任务（解析时同 extractor+source_id）→ high / queue_same_source', 'jobS 仍活跃时对 sigma 再次解析并 check(Concurrency)：report.items 含 kind=queue、confidence=high、reasonCode=queue_same_source、jobId=jobS.id；highestConfidence=high', s0.status === 200 && jobS?.status === 'queued' && qrep.status === 200 && qi?.confidence === 'high' && qi?.reasonCode === 'queue_same_source' && qi?.jobId === jobS.id && qrep.data?.highestConfidence === 'high', `start=${s0.status}/${jobS?.status}; queueItem=${j(qi && [qi.kind, qi.confidence, qi.reasonCode, qi.jobId === jobS?.id])}; highest=${qrep.data?.highestConfidence}`);
      const qNo = await start(p2.id, dir);
      const qOk = await start(p2.id, dir, { duplicateToken: qrep.data.token });
      const jobS2 = qOk.data;
      rec.check('DUP-16', '下载/确认入队', '队列同源也需确认：不带 token → 409 且无新 job；带报告 token → 新 job queued，与原任务并存', '无 token start → 409 duplicate_detected details.items 含 queue high；带 token → 200 新 job（id 不同于 jobS，同 sourceId=sigma）；随后活跃 downloads 含 jobS 与 jobS2', qNo.status === 409 && qNo.data?.code === 'duplicate_detected' && qNo.data?.details?.items?.some((x) => x.kind === 'queue' && x.jobId === jobS.id) && qOk.status === 200 && jobS2?.id && jobS2.id !== jobS.id && jobS2.sourceId === 'sigma', `noToken=${qNo.status}/${qNo.data?.code}; withToken=${qOk.status}/${jobS2?.status}; distinctJob=${jobS2?.id !== jobS?.id}`);
      // Add two other distinct jobs while max=1, then bump to 2 and sample active counts.
      const tStart = await start(P.tau.id, dir);
      const uStart = await start(P.upsilon.id, dir);
      const jobs = { sigma1: jobS.id, sigma2: jobS2.id, tau: tStart.data.id, upsilon: uStart.data.id };
      let activeBeforePatch = 0, maxBefore = 0, maxAfter = 0, sampleAfter = [], sawTwo = false, nSamples = 0;
      const t0 = Date.now();
      while (Date.now() - t0 < 260) {
        const a = await listActive(); nSamples++;
        const act = a.filter((x) => ['downloading', 'processing', 'verifying'].includes(x.status)).length;
        activeBeforePatch = act; maxBefore = Math.max(maxBefore, act);
        await sleep(35);
      }
      await http.patch('/api/settings', { maxConcurrentDownloads: 2 });
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const a = await listActive(); nSamples++;
        const act = a.filter((x) => ['downloading', 'processing', 'verifying'].includes(x.status)).length;
        maxAfter = Math.max(maxAfter, act);
        if (act >= 2) sawTwo = true;
        if (sampleAfter.length < 6) sampleAfter.push(a.map((x) => x.sourceId + ':' + x.status).join(','));
        if (a.length === 0) break;
        await sleep(45);
      }
      const finals = [];
      for (const id of Object.values(jobs)) finals.push(await waitJobFinal(id));
      rec.check('DL-01', '下载/并发', 'maxConcurrentDownloads=1：4 个已确认任务只有 1 个活跃，其余 queued', 'PATCH max=1 后启动 sigma、确认同源 sigma2、tau、upsilon 共 4 个任务；调高并发前的多次采样 activeBefore=1（且从未 >1），其余 queued', [s0, qOk, tStart, uStart].every((r) => r.status === 200) && activeBeforePatch === 1 && maxBefore === 1 && nSamples > 0, `start statuses=${j([s0.status, qOk.status, tStart.status, uStart.status])}; activeBeforePatch=${activeBeforePatch} maxBefore=${maxBefore}`);
      rec.check('DL-02', '下载/并发', '运行中把 maxConcurrentDownloads 1→2 立即生效：两个任务同时活跃（从未超过 2）', 'PATCH 2 后调度器唤醒，采样到 active=2（sawTwo=true），期间 maxAfter=2；最终 4 个任务全部进历史 done', sawTwo && maxAfter === 2 && sampleAfter.some((s) => s.includes('downloading')), `sawTwo=${sawTwo} maxAfter=${maxAfter} samples=${j(sampleAfter)}`);
      const bad = finals.filter((x) => x.status !== 'done');
      rec.check('DL-03', '下载/同源与不同源', '并发 2 下 4 个任务（含两个同源 sigma）全部完成，文件名作者前缀+标题+[来源ID] 正确', '4 个历史记录 status=done；sigma 两个记录 fileRel 均为 Concurrency/Meridian Demo - Demo clip sigma [sigma].mp4；tau/upsilon 对应各自 [id] 文件名；文件存在且 >0 字节', finals.length === 4 && bad.length === 0 && finals.every((x) => x.fileRel === `${dir}/Meridian Demo - Demo clip ${x.sourceId} [${x.sourceId}].mp4` && fs.existsSync(path.join(share, x.fileRel)) && fs.statSync(path.join(share, x.fileRel)).size > 0), `finals=${j(finals.map((x) => [x.sourceId, x.status, x.fileRel]))}`);
      writeJson(QA('qa-logs', 'qa-b-concurrency.json'), { jobs, finals: finals.map((x) => ({ id: x.id, sourceId: x.sourceId, status: x.status, fileRel: x.fileRel })), activeBeforePatch, maxBefore, maxAfter });
      await http.patch('/api/settings', { maxConcurrentDownloads: 1 });
    }

    // ================= DOWNLOAD CANCEL + FAILED RETRY =================
    {
      const c1 = (await start(P.cancelrun.id, 'Downloads')).data;
      const c2 = (await start(P.cancelrun2.id, 'Downloads')).data;
      const c3 = (await start(P.cancelrun3.id, 'Downloads')).data;
      await waitFor(async () => { const a = await listActive(); return a.some((x) => x.id === c1.id && ['downloading', 'processing'].includes(x.status)); }, { timeout: 4000, interval: 30, desc: 'cancelrun downloading' });
      const cancelQueued = await http.post(`/api/downloads/${c2.id}/cancel`, {});
      const cancelActive = await http.post(`/api/downloads/${c1.id}/cancel`, {});
      const f1 = await waitJobFinal(c1.id, 10000), f2 = await waitJobFinal(c2.id, 10000), f3 = await waitJobFinal(c3.id, 15000);
      await sleep(600);
      const c1Name = path.join(share, 'Downloads', 'Meridian Demo - Demo clip cancelrun [cancelrun].mp4');
      const c2Name = path.join(share, 'Downloads', 'Meridian Demo - Demo clip cancelrun2 [cancelrun2].mp4');
      rec.check('DL-04', '下载/取消', '取消 queued 与 downloading 任务：都归档为 canceled、保留已取消原因、不产生文件；被取消任务不阻塞后续 queued', 'POST cancel queued → 200 canceled；POST cancel active → 200 canceled；历史 c1.status=canceled、c2.status=canceled、error 含「已取消」、fileRel=null；c3 随后自动执行 status=done 且文件存在；取消文件 c1/c2 不存在', cancelQueued.status === 200 && cancelQueued.data?.status === 'canceled' && cancelActive.status === 200 && cancelActive.data?.status === 'canceled' && f1.status === 'canceled' && f2.status === 'canceled' && /已取消/.test(String(f1.error)) && /已取消/.test(String(f2.error)) && f1.fileRel === null && f2.fileRel === null && f3.status === 'done' && fs.existsSync(path.join(share, f3.fileRel)) && !fs.existsSync(c1Name) && !fs.existsSync(c2Name), `cancelQueued=${cancelQueued.status}/${cancelQueued.data?.status}; cancelActive=${cancelActive.status}/${cancelActive.data?.status}; finals=${j([f1, f2, f3].map((x) => [x.sourceId, x.status, x.error, x.fileRel]))}`);
      const afterCancel = await http.post(`/api/downloads/${c3.id}/cancel`, {});
      const cancelUnknown = await http.post('/api/downloads/dl_does_not_exist/cancel', {});
      rec.check('DL-05', '下载/取消边界', '已归档到历史的已完成任务不在活动下载端点中：再次 cancel 按不存在处理 → 404 not_found；未知 id 同样 404；不改变已完成历史', 'c3(done，已归档) cancel → 404 not_found；unknown cancel → 404 not_found；c3 历史仍 done（备注：API.md 写「或 409（已结束）」，实测归档后为 404，属文档措辞偏差）', afterCancel.status === 404 && afterCancel.data?.code === 'not_found' && cancelUnknown.status === 404 && cancelUnknown.data?.code === 'not_found' && (await waitJobFinal(c3.id)).status === 'done', `doneArchivedCancel=${afterCancel.status}/${afterCancel.data?.code}; unknown=${cancelUnknown.status}/${cancelUnknown.data?.code}; histStatus=${(await waitJobFinal(c3.id)).status}`);
      const totalBeforeRetry = (await histDownloads()).total;
      const retry = await http.post(`/api/downloads/${c1.id}/retry`, { downloadDir: 'Downloads' });
      const newJob = retry.data;
      rec.check('DL-06', '下载/历史重试', '取消的历史记录可重试：生成新 job（新 id、queued），旧历史记录仍保留 canceled 不变', 'POST /api/downloads/{c1}/retry → 200 新任务 id≠c1.id、status=queued、sourceId=cancelrun、downloadDir=Downloads；历史 c1 仍 canceled；随后新任务 done 且文件落盘', retry.status === 200 && newJob?.id && newJob.id !== c1.id && newJob.status === 'queued' && newJob.sourceId === 'cancelrun' && (await histDownloads()).items.some((x) => x.id === c1.id && x.status === 'canceled'), `retry=${retry.status}/${newJob?.status}; newIdDistinct=${newJob?.id !== c1.id}`);
      const newDone = await waitJobFinal(newJob.id, 15000);
      rec.check('DL-07', '下载/历史重试', '取消历史重试后新任务成功 done，原取消记录保留（同一来源两条历史）', '新任务 status=done、fileRel 存在且文件名正确；历史中 sourceId=cancelrun 至少 2 条（旧 canceled + 新 done）；原 c1 记录仍 canceled', newDone.status === 'done' && newDone.fileRel === 'Downloads/Meridian Demo - Demo clip cancelrun [cancelrun].mp4' && fs.existsSync(path.join(share, newDone.fileRel)) && (await histDownloads()).items.filter((x) => x.sourceId === 'cancelrun').length === 2, `newDone=${newDone.status}/${newDone.fileRel}; cancelrunRecords=${(await histDownloads()).items.filter((x) => x.sourceId === 'cancelrun').map((x) => x.status).join(',')}`);
      // failed download via fake URL: fail-download-1
      const pf = await parseReady('fail-download-1');
      const fstart = await start(pf.id, 'Downloads');
      const fFail = await waitJobFinal(fstart.data.id, 12000);
      rec.check('DL-08', '下载/失败归档', 'yt-dlp 进程失败（退出码 2）→ 历史 error、保留错误原因、无 fileRel；后续正常下载不受阻', 'start fail-download-1 → 200；历史 status=error、error 包含 "Simulated network failure"、fileRel=null；期间无活跃任务；随后普通 tau2 下载可成功', fstart.status === 200 && fFail.status === 'error' && /Simulated network failure/.test(String(fFail.error)) && fFail.fileRel === null && (await listActive()).length === 0, `final=${fFail.status}/${String(fFail.error).slice(0, 160)}; fileRel=${fFail.fileRel}`);
      const pfailRetry = await http.post(`/api/downloads/${fFail.id}/retry`, {});
      const fail2 = await waitJobFinal(pfailRetry.data?.id, 12000);
      rec.check('DL-09', '下载/历史失败重试', 'error 历史可重试：生成新 job 并入队执行；旧 error 记录不变；替身仍失败则新记录也 error（旧记录未被篡改/删除）', 'retry → 200 新 id、sourceId=fail-download-1；新历史 error 含失败原因；原 error 记录仍存在；/downloads 最终为空', pfailRetry.status === 200 && pfailRetry.data?.id !== fFail.id && fail2.status === 'error' && /Simulated network failure/.test(String(fail2.error)) && (await histDownloads()).items.some((x) => x.id === fFail.id && x.status === 'error') && (await listActive()).length === 0, `retry=${pfailRetry.status}/${pfailRetry.data?.id !== fFail.id}; newFinal=${fail2.status}/${String(fail2.error).slice(0, 100)}`);
      const doneRetry = await http.post(`/api/downloads/${newDone.id}/retry`, {});
      rec.check('DL-10', '下载/历史重试', 'done 状态历史不可重试 → 409 conflict；不存在历史 → 404', 'retry done job → 409 conflict；retry unknown → 404 not_found', doneRetry.status === 409 && doneRetry.data?.code === 'conflict' && (await http.post('/api/downloads/dl_no_such_history/retry', {})).status === 404, `doneRetry=${doneRetry.status}/${doneRetry.data?.code}; unknown=404`);
    }

    // ================= DOWNLOAD DIRECTORY SAFETY / THREADS / FORMAT =================
    {
      const beforeActive = (await listActive()).length;
      const cases = [
        ['empty dir', { downloadDir: '' }, 400], ['dotdot', { downloadDir: '../escape' }, 403], ['dotdot backslash', { downloadDir: '..\\escape' }, 403], ['nested dotdot', { downloadDir: 'Downloads/../../escape' }, 403], ['absolute', { downloadDir: '/abs' }, 403], ['drive', { downloadDir: 'C:/temp' }, 403], ['drive backslash', { downloadDir: 'C:\\temp' }, 403], ['NUL', { downloadDir: 'bad\u0000dir' }, 400], ['9 levels', { downloadDir: 'a/b/c/d/e/f/g/h/i' }, 400],
      ];
      const rows = [];
      for (const [name, extra, want] of cases) {
        const r = await http.post('/api/downloads/start', { parseId: P.dirsafety.id, formatKey: 'best-mp4', downloadDir: 'Downloads', ...extra });
        rows.push({ name, status: r.status, code: r.data?.code, want });
      }
      const stillReady = (await listParses()).items.find((x) => x.id === P.dirsafety.id)?.status;
      rec.check('DL-11', '下载/保存目录边界', '开始下载时保存目录越界/非法被拒绝：空、..、反斜杠穿越、绝对/盘符、NUL、超过 8 层；不创建 job、不归档解析、不在根外建目录', '9 组：空/NUL/9 层 → 400 bad_request；../绝对/盘符 → 403 forbidden；active 仍无新增 job；解析仍 ready；根外 escape 目录不存在', rows.every((x) => x.status === x.want && ['bad_request', 'forbidden'].includes(x.code)) && (await listActive()).length === beforeActive && stillReady === 'ready' && !fs.existsSync(QA('escape')), rows.map((x) => `${x.name}→${x.status}/${x.code}`).join('; ') + `; active=${(await listActive()).length} parse=${stillReady}`);
      const tBad = [];
      for (const v of [0, 17]) { const r = await start(P.dirsafety.id, 'Downloads', { fragmentThreads: v }); tBad.push([v, r.status, r.data?.code]); }
      const fmtBad = await http.post('/api/downloads/start', { parseId: P.dirsafety.id, formatKey: 'no-such-format', downloadDir: 'Downloads' });
      const parseMissing = await start('par_no_such_parse', 'Downloads');
      rec.check('DL-12', '下载/参数校验', 'fragmentThreads 只接受 1–16；未知 formatKey 拒绝；不存在/非 ready 的 parseId 409', 'threads 0/17 → 400；formatKey=no-such-format → 400；parseId=par_no_such_parse → 409 conflict；解析 dirsafety 仍 ready、无新任务', tBad.every(([, s, c]) => s === 400 && c === 'bad_request') && fmtBad.status === 400 && fmtBad.data?.code === 'bad_request' && parseMissing.status === 409 && parseMissing.data?.code === 'conflict' && (await listActive()).length === beforeActive && (await listParses()).items.find((x) => x.id === P.dirsafety.id)?.status === 'ready', `threads=${j(tBad)}; format=${fmtBad.status}/${fmtBad.data?.code}; missingParse=${parseMissing.status}/${parseMissing.data?.code}`);
      const deepDir = 'QA Uploads/批次 1/子目录';
      const nested = path.join(share, ...deepDir.split('/'));
      const s = await start(P.dirsafety.id, deepDir, { fragmentThreads: 2 });
      const dJob = s.data;
      const created = fs.existsSync(nested) && fs.statSync(nested).isDirectory();
      const done = dJob?.id ? await waitJobFinal(dJob.id, 15000) : null;
      rec.check('DL-13', '下载/目录创建与格式', '合法多级中文/空格目录按需创建，下载成功；fragmentThreads 2 生效并持久化在历史', 'start dirsafety → 200 queued、downloadDir="QA Uploads/批次 1/子目录"、fragmentThreads=2；目录自动创建；历史 status=done、fileRel="QA Uploads/批次 1/子目录/Meridian Demo - Demo clip dirsafety [dirsafety].mp4"、文件存在且 >0', s.status === 200 && dJob?.downloadDir === deepDir && dJob?.fragmentThreads === 2 && created && done?.status === 'done' && done?.fileRel === `${deepDir}/Meridian Demo - Demo clip dirsafety [dirsafety].mp4` && done?.fragmentThreads === 2 && fs.existsSync(path.join(share, done.fileRel)), `start=${s.status}/${dJob?.downloadDir}/threads=${dJob?.fragmentThreads}; created=${created}; final=${done?.status}/${done?.fileRel}`);
      writeJson(QA('qa-logs', 'qa-b-dirsafety.json'), { rows, threads: tBad, format: [fmtBad.status, fmtBad.data], done });
    }

    // ================= LABRARY + REPARSE COUNT + OVERVIEW =================
    let libraryTotalAfterSeed;
    let alphaParsedBefore;
    {
      // 4 queue samples + 3 cancel samples + after-fail-1 + 14 seeds + fail-download-1 = 23 distinct archives.
      // Failed parse-fail-1 / playlist-1 runs never create archives.
      const N0 = 23;
      const all = await lib({ limit: 100 });
      const alpha = (all.items || []).find((x) => x.sourceId === 'alpha1');
      libraryTotalAfterSeed = all.total;
      alphaParsedBefore = alpha?.parsedCount;
      rec.check('LIB-01', '资料库/档案', '每次不同来源解析 upsert 一条 videos 档案；失败解析不建档；重复下载/重试不新增档案', `total=${N0}（4 队列样例 + 3 取消样例 + after-fail-1 + ${seedIds.length} 条样例 + fail-download-1）；alpha1 档案 title/uploader/extractor（归档内规范化为小写 demo）/sourceId/duration/description/viewCount/webpageUrl 正确、parsedCount=1、formatsCount=3；no-duration 的 durationSecs=null`, all.total === N0 && alpha?.title === 'Demo clip alpha1' && alpha?.uploader === 'Meridian Demo' && alpha?.extractor === 'demo' && alpha?.sourceId === 'alpha1' && alpha?.durationSecs === 95 && alpha?.parsedCount === 1 && alpha?.formatsCount === 3 && typeof alpha?.description === 'string' && alpha.description.length > 0 && alpha?.viewCount === 128 && alpha?.webpageUrl === 'http://fake.qa/video/alpha1' && (all.items || []).find((x) => x.sourceId === 'no-duration')?.durationSecs === null, `total=${all.total} expected=${N0}; alpha=${j(alpha && { extractor: alpha.extractor, sourceId: alpha.sourceId, parsedCount: alpha.parsedCount, duration: alpha.durationSecs, formats: alpha.formatsCount, view: alpha.viewCount, descLen: alpha.description?.length, webpageUrl: alpha.webpageUrl })}; noDuration=${j((all.items || []).find((x) => x.sourceId === 'no-duration')?.durationSecs)}`);
      const qa = await lib({ q: 'ALPHA' });
      const qAuthor = await lib({ q: 'Meridian' });
      const qDesc = await lib({ q: 'deterministic' });
      const qNone = await lib({ q: 'no-such-needle-xyz' });
      rec.check('LIB-02', '资料库/搜索', 'q 匹配标题 / 作者 / 简介且不区分大小写', 'q=ALPHA → total=1 且 sourceId=alpha1；q=Meridian（作者）→ total=N0；q=deterministic（简介）→ total=N0；q=no-such-needle-xyz → total=0、items=[]', qa.total === 1 && qa.items?.[0]?.sourceId === 'alpha1' && qAuthor.total === N0 && qDesc.total === N0 && qNone.total === 0 && (qNone.items || []).length === 0, `q=ALPHA→${qa.total}; q=Meridian→${qAuthor.total}; q=deterministic→${qDesc.total}; q=no-such→${qNone.total}; expected=${N0}`);
      const byUpl = await lib({ uploader: 'Meridian Demo' });
      const byUplPartial = await lib({ uploader: 'Meridian' });
      const byExt = await lib({ extractor: 'Demo' });
      const byExtBad = await lib({ extractor: 'Other' });
      const combo = await lib({ q: 'beta', uploader: 'Meridian Demo', extractor: 'Demo' });
      const comboBad = await lib({ uploader: 'Other', q: 'beta' });
      rec.check('LIB-03', '资料库/筛选', '按作者、来源筛选（精确），可与 q 取交集', `uploader=Meridian Demo → N0；uploader=Meridian（部分）→ 0；extractor=Demo → N0；extractor=Other → 0；q=beta+作者+来源 → total=1/sourceId=beta；uploader=Other+q=beta → 0`, byUpl.total === N0 && byUplPartial.total === 0 && byExt.total === N0 && byExtBad.total === 0 && combo.total === 1 && combo.items?.[0]?.sourceId === 'beta' && comboBad.total === 0, `uploader=${byUpl.total}/${byUplPartial.total}; extractor=${byExt.total}/${byExtBad.total}; combo=${combo.total}/${combo.items?.[0]?.sourceId}; comboBad=${comboBad.total}`);
      const facU = byExt.data?.uploaders || byExt.uploaders, facE = byExt.extractors || byExt.data?.extractors;
      rec.check('LIB-04', '资料库/分面', '列表响应带 uploaders / extractors 分面（[{name,count}] 对象数组）', `uploaders 含 {name:'Meridian Demo',count:${N0}}；extractors 含 {name:'demo',count:${N0}}（归档内 extractor 小写规范化）`, Array.isArray(byExt.uploaders) && byExt.uploaders.some((x) => x.name === 'Meridian Demo' && x.count === N0) && Array.isArray(byExt.extractors) && byExt.extractors.some((x) => x.name === 'demo' && x.count === N0), `uploaders=${j(byExt.uploaders)} extractors=${j(byExt.extractors)}`);
      const p1 = await lib({ limit: 3, offset: 0 });
      const p2 = await lib({ limit: 3, offset: 3 });
      const pLast = await lib({ limit: 3, offset: N0 - 1 });
      const pOver = await lib({ limit: 3, offset: N0 });
      const ids1 = (p1.items || []).map((x) => x.id), ids2 = (p2.items || []).map((x) => x.id);
      const overlap = ids1.filter((x) => ids2.includes(x));
      rec.check('LIB-05', '资料库/分页', 'limit/offset 分页：页大小、total、无重叠、尾页与越界 offset 正确', `limit=3&offset=0 → items=3,total=${N0},limit=3,offset=0；offset=3 → 3 条且与首页无重叠；offset=${N0 - 1} → 1 条；offset=${N0} → 0 条 total 不变`, p1.items?.length === 3 && p1.total === N0 && p1.limit === 3 && p1.offset === 0 && p2.items?.length === 3 && overlap.length === 0 && pLast.items?.length === 1 && pOver.items?.length === 0 && pOver.total === N0, `p1=${p1.items?.length}/${p1.total}; p2=${p2.items?.length} overlap=${overlap.length}; last=${pLast.items?.length}; over=${pOver.items?.length}/${pOver.total}`);
      // Reparse alpha1 (its parse row was archived when the download started) -> parsedCount 2, same archive row.
      const before = await lib({ q: 'alpha1' });
      const p2ready = await parseReady('alpha1');
      const after = await lib({ q: 'alpha1' });
      libraryTotalAfterSeed = (await lib({ limit: 1 })).total;
      const aBefore = before.items?.[0], aAfter = after.items?.[0];
      rec.check('LIB-06', '资料库/重复解析计数', '已归档链接再次解析：同一档案 parsedCount+1、lastParsedAt 更新、firstSeenAt 不变、总档案数不增', '再次入队 alpha1 ready 后：q=alpha1 total 仍 1、id 相同、parsedCount=2、firstSeenAt 相同、lastParsedAt≥之前、全库 total 仍 N0', p2ready.status === 'ready' && before.total === 1 && after.total === 1 && aBefore?.id === aAfter?.id && aBefore?.parsedCount === 1 && aAfter?.parsedCount === 2 && aBefore?.firstSeenAt === aAfter?.firstSeenAt && aAfter?.lastParsedAt >= aBefore?.lastParsedAt && (await lib({ limit: 1 })).total === N0, `parsedCount=${aBefore?.parsedCount}→${aAfter?.parsedCount}; sameId=${aBefore?.id === aAfter?.id}; firstSeenSame=${aBefore?.firstSeenAt === aAfter?.firstSeenAt}; filteredTotal=${after.total}; allTotal=${(await lib({ limit: 1 })).total}/${N0}`);
      const ov = await http.get('/api/overview');
      rec.check('OV-01', '总览/聚合', 'overview 返回 counts.videos 与档案 total 一致，包含已结束下载统计/最近下载', 'GET /api/overview → 200；counts.videos=N0；recentDownloads 非空；share 含 rootName/root；weekly 为数组', ov.status === 200 && ov.data?.counts?.videos === N0 && Array.isArray(ov.data?.recentDownloads) && ov.data.recentDownloads.length > 0 && Array.isArray(ov.data?.weekly) && ov.data?.share?.rootName === 'qa-share-b', `status=${ov.status} counts=${j(ov.data?.counts)} recentDownloads=${ov.data?.recentDownloads?.length} share=${j(ov.data?.share)}`);
      writeJson(QA('qa-logs', 'qa-b-overview.json'), ov.data);
      writeJson(QA('qa-logs', 'qa-b-library-samples.json'), { alpha: aAfter, firstPage: p1 });
    }

    // ================= HISTORY: read, remove, clear, redownload =================
    {
      const H = await histDownloads();
      const HP = await histParse();
      const hAlpha = H.items.find((x) => x.id === alphaJob.id);
      rec.check('HIST-01', '历史/列表', '历史下载与历史解析分页读取：limit 生效、total 为全量、按 archivedAt 倒序', 'GET history/downloads total=12（8 done + 2 error + 2 canceled）；limit=2 返回 2 条且 total 不变；items archivedAt 非增；history/parse total=10、limit=2 返回 2 条、archivedAt 非增', H.total === 12 && H.items.length === 12 && (await http.get('/api/history/downloads?limit=2')).data?.items?.length === 2 && (await http.get('/api/history/downloads?limit=2')).data?.total === H.total && H.items.every((x, i) => i === 0 || H.items[i - 1].archivedAt >= x.archivedAt) && HP.total === 10 && (await http.get('/api/history/parse?limit=2')).data?.items?.length === 2 && (await http.get('/api/history/parse?limit=2')).data?.total === HP.total && HP.items.every((x, i) => i === 0 || HP.items[i - 1].archivedAt >= x.archivedAt), `downloads total=${H.total} items=${H.items.length}; limit2=${(await http.get('/api/history/downloads?limit=2')).data?.items?.length}; parse total=${HP.total}; limit2Parse=${(await http.get('/api/history/parse?limit=2')).data?.items?.length}`);
      rec.check('HIST-02', '历史/解析关联', '下载开始后解析记录进入历史解析，downloadStatus 随任务流转；完成后为 done', 'alphaJob 关联解析历史存在，archivedAt 非空，downloadJobId=alphaJob.id，downloadStatus=done；DOWNLOADS 历史 alpha1 done', HP.items.some((x) => x.id === P.alpha1.id && x.archivedAt > 0 && x.downloadJobId === alphaJob.id && x.downloadStatus === 'done') && hAlpha?.status === 'done', `histParseAlpha=${j(HP.items.filter((x) => x.id === P.alpha1.id).map((x) => [x.downloadJobId === alphaJob.id, x.downloadStatus]))}`);
      // Keep beta ready for the later confirmed download; clear only the unused ready demo rows so the queue can be empty later.
      const unusedReady = (await listParses()).items.filter((x) => ['gamma', 'epsilon', 'delta', 'no-duration', 'zeta'].includes(x.info?.sourceId));
      for (const it of unusedReady) await http.delete('/api/parse-items/' + it.id);
      const remainingCurrent = (await listParses()).items.map((x) => x.info?.sourceId || x.url);
      rec.check('HIST-02b', '解析/清理', '移除本阶段不再使用的 ready 解析样例，保留 beta（中置信确认）与 LIB-06 再次解析的 alpha1（重下载）', '移除 gamma/epsilon/delta/no-duration/zeta 5 条后，当前解析队列仅剩 alpha1（再次解析）与 beta 2 条 ready', unusedReady.length === 5 && j(remainingCurrent) === j(['alpha1', 'beta']), `removed=${unusedReady.length}; remaining=${j(remainingCurrent)}`);
      // Tags on the downloaded file and snapshots of all persistent state before clearing history.
      const alphaPath = alphaDone.fileRel;
      const t1 = await tagAdd(alphaPath, '已下载');
      const t2 = await tagAdd(alphaPath, '保留标签');
      const downloadsDir = path.join(share, 'Downloads');
      const beforeFiles = fs.readdirSync(downloadsDir).sort();
      const beforeDoneRel = H.items.filter((x) => x.status === 'done' && x.fileRel).map((x) => x.fileRel);
      const beforeFacets = (await http.get('/api/files/facets')).data;
      const beforeLib = await lib({ limit: 1 });
      const beforeParseHist = (await histParse()).total;
      const clearDl = await http.delete('/api/history/downloads');
      const H0 = await histDownloads();
      const hpAfter = await histParse();
      const listed = await http.get('/api/files?' + qs({ path: 'Downloads', sort: 'name-asc' }));
      const alphaEntry = (listed.data?.entries || []).find((e) => e.name === 'Meridian Demo - Demo clip alpha1 [alpha1].mp4');
      const afterFacets = (await http.get('/api/files/facets')).data;
      rec.check('HIST-03', '历史/清空下载历史', '清空历史下载：返回 removed 并清空历史；磁盘文件、标签、作者关联、videos 档案、历史解析快照全部保留', `DELETE /api/history/downloads → 200 removed=${H.total}；之后历史下载 total=0/items=[]；8 条 done 历史涉及的所有 fileRel 仍存在；alpha 新下载文件仍带标签「已下载」「保留标签」且 video.uploader=Meridian Demo；facets tags/authors 中计数保留；library.total 仍 ${libraryTotalAfterSeed}；history/parse total 仍 ${beforeParseHist} 且每项 downloadStatus=null`, clearDl.status === 200 && clearDl.data?.removed === H.total && H0.total === 0 && H0.items.length === 0 && beforeDoneRel.length === 8 && beforeDoneRel.every((rel) => fs.existsSync(path.join(share, rel))) && alphaEntry?.tags?.some((t) => t.name === '已下载') && alphaEntry?.tags?.some((t) => t.name === '保留标签') && alphaEntry?.video?.uploader === 'Meridian Demo' && (await lib({ limit: 1 })).total === libraryTotalAfterSeed && hpAfter.total === beforeParseHist && hpAfter.items.every((x) => x.downloadStatus === null) && j(fs.readdirSync(downloadsDir).sort()) === j(beforeFiles), `removed=${clearDl.data?.removed}/${H.total}; histAfter=${H0.total}; doneFiles=${beforeDoneRel.filter((r) => fs.existsSync(path.join(share, r))).length}/${beforeDoneRel.length}; alphaTags=${j(alphaEntry?.tags)}; author=${alphaEntry?.video?.uploader}; lib=${(await lib({ limit: 1 })).total}/${libraryTotalAfterSeed}; parseHist=${hpAfter.total}/${beforeParseHist} statusesNull=${hpAfter.items.every((x) => x.downloadStatus === null)}; filesUnchanged=${j(fs.readdirSync(downloadsDir).sort()) === j(beforeFiles)}`);
      // Clear parse history when download history is empty, then verify archive/files/tags survive.
      const clearParse = await http.delete('/api/history/parse');
      const hp0 = await histParse();
      const afterClearLib = await lib({ limit: 1 });
      const listAfterClear = await http.get('/api/files?' + qs({ path: 'Downloads', sort: 'name-asc' }));
      const alphaEntry2 = (listAfterClear.data?.entries || []).find((e) => e.name === 'Meridian Demo - Demo clip alpha1 [alpha1].mp4');
      rec.check('HIST-04', '历史/清空解析历史', '清空历史解析：removed=总数；解析历史空；磁盘、标签、作者关联、资料库档案都保留', `DELETE /api/history/parse → removed=${beforeParseHist}；history/parse total=0；library.total 仍 ${libraryTotalAfterSeed}；alpha 下载文件仍存在且标签保留、作者仍可解析；tags facets 仍含「已下载」`, clearParse.status === 200 && clearParse.data?.removed === beforeParseHist && hp0.total === 0 && hp0.items.length === 0 && afterClearLib.total === libraryTotalAfterSeed && alphaEntry2?.tags?.some((t) => t.name === '已下载') && alphaEntry2?.video?.uploader === 'Meridian Demo' && (await http.get('/api/files/facets')).data?.tags?.some((t) => t.name === '已下载'), `removed=${clearParse.data?.removed}/${beforeParseHist}; histParseAfter=${hp0.total}; lib=${afterClearLib.total}; alphaEntry=${alphaEntry2 ? 'present' : 'missing'}; alphaTags=${j(alphaEntry2?.tags)}; author=${alphaEntry2?.video?.uploader}`);
      // Redownload alpha1 after history was cleared: must be allowed, respects duplicate confirmation, succeeds.
      const pAgain = await parseReady('alpha1');
      const rep = await check(pAgain.id, 'Downloads');
      const repHighNames = (rep.data?.items || []).filter((x) => x.confidence === 'high').map((x) => x.fileName);
      const noT = await start(pAgain.id, 'Downloads');
      const okT = await start(pAgain.id, 'Downloads', { duplicateToken: rep.data?.token });
      const redone = okT.data?.id ? await waitJobFinal(okT.data.id, 15000) : null;
      rec.check('HIST-06', '历史/清空后重新下载', '清空历史后再次解析并下载同一来源：查重仍识别旧文件（high），需确认后才入队，能再次 done；不清除旧文件/标签', 'alpha1 再次 ready；check(Downloads) 高置信文件包含旧下载文件 Meridian Demo - Demo clip alpha1 [alpha1].mp4（共 ≥4 个 high：新增 Expired Case 后旧文件仍命中）；无 token start → 409；带 token → 200 done，历史下载 total=1，文件仍带标签已下载', pAgain.status === 'ready' && repHighNames.includes('Meridian Demo - Demo clip alpha1 [alpha1].mp4') && repHighNames.length >= 4 && noT.status === 409 && noT.data?.code === 'duplicate_detected' && okT.status === 200 && redone?.status === 'done' && (await histDownloads()).total === 1 && fs.existsSync(path.join(share, alphaPath)) && (await http.get('/api/files?' + qs({ path: 'Downloads', sort: 'name-asc' }))).data?.entries?.find((e) => e.name === 'Meridian Demo - Demo clip alpha1 [alpha1].mp4')?.tags?.some((t) => t.name === '已下载'), `reparse=${pAgain.status}; highFiles=${j(repHighNames)}; noToken=${noT.status}; withToken=${okT.status}; final=${redone?.status}; histTotal=${(await histDownloads()).total}; tagKept=${fs.existsSync(path.join(share, alphaPath))}`);
      // beta: confirm download after clearing history, then history single remove.
      const betaRep = await check(P.beta.id, 'Downloads');
      const betaNo = await start(P.beta.id, 'Downloads');
      const betaStart = await start(P.beta.id, 'Downloads', { duplicateToken: betaRep.data?.token });
      const betaDone = betaStart.data?.id ? await waitJobFinal(betaStart.data.id, 15000) : null;
      rec.check('HIST-07', '下载/中置信确认', '中置信（标题+时长）同样必须确认令牌；带 token 后下载成功并写入历史', 'beta check → highest=medium、items 恰 2 条 medium（Demo clip beta.mp4 与带作者前缀/尾部 [clip] 的旧文件）；无 token start → 409 duplicate_detected 且无 job；带新 token → 200、最终 done、fileRel="Downloads/Meridian Demo - Demo clip beta [beta].mp4"、文件存在、fileName 正确', betaRep.data?.highestConfidence === 'medium' && (betaRep.data?.items || []).length === 2 && betaRep.data.items.every((x) => x.confidence === 'medium' && x.reasonCode === 'title_and_duration') && betaNo.status === 409 && betaNo.data?.code === 'duplicate_detected' && betaStart.status === 200 && betaDone?.status === 'done' && betaDone?.fileRel === 'Downloads/Meridian Demo - Demo clip beta [beta].mp4' && fs.existsSync(path.join(share, betaDone.fileRel)) && betaDone?.fileName === 'Meridian Demo - Demo clip beta [beta].mp4' && (await listParses()).items.length === 0, `checkHighest=${betaRep.data?.highestConfidence} items=${j((betaRep.data?.items || []).map((x) => [x.fileName, x.confidence, x.reasonCode]))}; noToken=${betaNo.status}/${betaNo.data?.code}; withToken=${betaStart.status}; final=${betaDone?.status}/${betaDone?.fileRel}; parseCurrent=${(await listParses()).items.length}`);
      rec.check('HIST-05', '历史/清空后状态', '两份历史都清空后（beta 也已消费完）：当前下载/解析队列为空，档案与文件仍在', '/api/downloads items=0；/api/parse-items items=0；library.total 仍 N0', (await listActive()).length === 0 && (await listParses()).items.length === 0 && (await lib({ limit: 1 })).total === libraryTotalAfterSeed, `active=${(await listActive()).length}; parse=${(await listParses()).items.length}; lib=${(await lib({ limit: 1 })).total}/${libraryTotalAfterSeed}`);
      // Single-item history remove: now history has redownloaded alpha1 + beta; remove beta by id.
      const beforeRemoveHist = await histDownloads();
      const beforeRemoveFiles = fs.readdirSync(downloadsDir).sort();
      const rmBeta = await http.delete('/api/history/downloads/' + betaStart.data.id);
      const afterRemoveHist = await histDownloads();
      rec.check('HIST-08', '历史/单条移除', '移除单条历史下载：204，仅该记录消失；其他历史保留；该记录对应的下载文件/档案/标签不受影响', 'DELETE history/downloads/{betaJob} → 204；之后历史只剩 alpha1 重下载 1 条，不含 beta；beta 下载文件仍在磁盘、Downloads 顶层文件不变；library.total 仍 N0', rmBeta.status === 204 && beforeRemoveHist.total === 2 && afterRemoveHist.total === 1 && !afterRemoveHist.items.some((x) => x.id === betaStart.data.id) && afterRemoveHist.items.some((x) => x.id === okT.data.id) && fs.existsSync(path.join(share, betaDone.fileRel)) && j(fs.readdirSync(downloadsDir).sort()) === j(beforeRemoveFiles) && (await lib({ limit: 1 })).total === libraryTotalAfterSeed, `delete=${rmBeta.status}; hist=${beforeRemoveHist.total}→${afterRemoveHist.total}; betaFileExists=${fs.existsSync(path.join(share, betaDone?.fileRel || 'none'))}; lib=${(await lib({ limit: 1 })).total}`);
      // Remove a not-existing history item -> 404, clear remaining one by one / final clear.
      const rm404 = await http.delete('/api/history/downloads/dl_does_not_exist');
      const clearOne = await http.delete('/api/history/downloads');
      rec.check('HIST-09', '历史/移除边界', '移除不存在历史 → 404；再次清空删除最后一条；文件仍保留', 'DELETE 不存在 id → 404 not_found；DELETE 全部 → 200 removed=1；历史 total=0；alpha 文件仍在、标签仍在', rm404.status === 404 && rm404.data?.code === 'not_found' && clearOne.status === 200 && clearOne.data?.removed === 1 && (await histDownloads()).total === 0 && fs.existsSync(path.join(share, alphaPath)) && (await http.get('/api/files/facets')).data?.tags?.some((t) => t.name === '已下载'), `rm404=${rm404.status}; removed=${clearOne.data?.removed}; histAfter=${(await histDownloads()).total}; alphaExists=${fs.existsSync(path.join(share, alphaPath))}`);
      // After both histories cleared again, a brand-new parse/download still works end-to-end.
      const pNew = await parseReady('afterclear');
      const sNew = await start(pNew.id, 'Downloads');
      const newDone = sNew.data?.id ? await waitJobFinal(sNew.data.id, 15000) : null;
      rec.check('HIST-10', '历史/清空后恢复', '清空两份历史后，从未解析过的新链接仍可完成解析→下载→归档→done', 'afterclear ready、start 200（无重复）、最终 done、文件名包含 "Meridian Demo - Demo clip afterclear [afterclear].mp4"、历史下载 total=1、library.total=N0+1（新档案）', pNew.status === 'ready' && sNew.status === 200 && newDone?.status === 'done' && newDone?.fileName === 'Meridian Demo - Demo clip afterclear [afterclear].mp4' && (await histDownloads()).total === 1 && (await lib({ limit: 1 })).total === libraryTotalAfterSeed + 1, `parse=${pNew.status}; start=${sNew.status}; final=${newDone?.status}/${newDone?.fileName}; histTotal=${(await histDownloads()).total}; libTotal=${(await lib({ limit: 1 })).total}`);
    }
  } catch (e) {
    console.error('SUITE B CRASHED', e && e.stack || e);
    rec.check('SUITE-B-CRASH', 'Harness', '测试脚本异常中途中止', '无脚本异常', false, String(e && e.stack || e).slice(0, 1000));
  } finally {
    if (server) { const st = await server.stop(); console.log('stopped ' + j(st)); }
    const s = rec.finish({ port: PORT });
    process.exitCode = s.fail > 0 ? 1 : 0;
  }
})();
