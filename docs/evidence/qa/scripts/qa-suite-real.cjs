'use strict';
// Suite REAL (port 8807): real yt-dlp generic extractor against the lead-provided static server on 8899,
// real ffmpeg/ffprobe. The downloaded file is independently probed and hashed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('./qa-lib.cjs');
const { buildFixtures } = require('./qa-fixtures.cjs');
const { QA, sleep, makeHttp, resetDir, startServer, waitFor, makeRecorder, writeJson, j, REAL_YTDLP, rel } = L;

const SUITE = 'qa-suite-real';
const PORT = 8807;
const SOURCE_URL = 'http://127.0.0.1:8899/real-test/clip.mp4';
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const ffprobeJson = (file) => {
  const r = require('node:child_process').spawnSync('ffprobe.exe', ['-v', 'error', '-show_entries', 'format=duration,size,format_name:stream=codec_name,codec_type,width,height,duration', '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('ffprobe failed: ' + r.stderr);
  return JSON.parse(r.stdout);
};

(async () => {
  const rec = makeRecorder(SUITE, 'qa-suite-real.cjs');
  let server;
  try {
    const share = buildFixtures({ shareDir: QA('qa-share-real') });
    const dataDir = resetDir(QA('qa-data-real'));
    server = await startServer({ name: 'qa-suite-real-server', port: PORT, share, dataDir, ytDlp: REAL_YTDLP, parseConcurrency: 1, env: { FAKE_YTDLP_PARSE_DELAY_MS: '', FAKE_YTDLP_DOWNLOAD_DELAY_MS: '', FAKE_YTDLP_PARSE_FAIL: '', FAKE_YTDLP_DOWNLOAD_FAIL: '' }, timeoutMs: 30000 });
    const http = makeHttp(server.base, null);
    const source = path.join(L.SCRATCH, 'real-test', 'clip.mp4');
    const srcProbe = ffprobeJson(source);
    const srcDuration = Number(srcProbe.format.duration);
    const srcSize = fs.statSync(source).size;
    const sys = await http.get('/api/system');
    rec.check('REAL-01', '真实工具/环境', 'release 服务器探测到真实 yt-dlp 与 ffmpeg/ffprobe（不是 fake）', 'system.tools.ytDlp/ffmpeg/ffprobe 均 available=true；ytDlp.path 指向 resources/bin/yt-dlp.exe，版本非 fake；ffmpeg/ffprobe 版本存在', sys.status === 200 && sys.data?.tools?.ytDlp?.available === true && sys.data?.tools?.ffmpeg?.available === true && sys.data?.tools?.ffprobe?.available === true && /resources[\\/]bin[\\/]yt-dlp\.exe$/i.test(sys.data.tools.ytDlp.path) && !/fake/i.test(String(sys.data.tools.ytDlp.version)) && sys.data.tools.ffprobe.path && sys.data.tools.ffmpeg.path, `ytDlp=${sys.data?.tools?.ytDlp?.path} version=${sys.data?.tools?.ytDlp?.version}; ffmpeg=${sys.data?.tools?.ffmpeg?.version}; ffprobe=${sys.data?.tools?.ffprobe?.version}`);
    rec.check('REAL-02', '真实媒体/素材', '测试素材 clip.mp4 由 ffprobe 确认：4 秒 H.264/AAC，文件大小 1467473 字节', 'ffprobe format.duration≈4.0s、含 h264 视频与 aac 音频、size=1467473；8899 返回 206 Range 字节', Math.abs(srcDuration - 4) < 0.05 && srcProbe.streams?.some((s) => s.codec_type === 'video' && s.codec_name === 'h264') && srcProbe.streams?.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac') && srcSize === 1467473, `duration=${srcDuration}; size=${srcSize}; streams=${j(srcProbe.streams?.map((s) => [s.codec_type, s.codec_name, s.width, s.height, s.duration]))}; sha256=${sha256(source)}`);
    const enq = await http.post('/api/parse-items', { url: SOURCE_URL });
    const parseId = enq.data?.[0]?.id;
    rec.check('REAL-03', '真实解析/入队', '向真实 yt-dlp 提交本地静态 HTTP MP4 链接并入队', 'POST /api/parse-items → 200 返回 1 条、id par_ 开头、url 为 8899 的 real-test/clip.mp4', enq.status === 200 && enq.data?.length === 1 && /^par_/.test(parseId || '') && enq.data[0].url === SOURCE_URL, `status=${enq.status}; id=${parseId}; url=${enq.data?.[0]?.url}`);
    const ready = await waitFor(async () => {
      const d = await http.get('/api/parse-items');
      const it = (d.data?.items || []).find((x) => x.id === parseId);
      if (!it) return null;
      if (it.status === 'error') throw new Error('real yt-dlp parse error: ' + it.error);
      return it.status === 'ready' ? it : null;
    }, { timeout: 90000, interval: 250, desc: 'real yt-dlp parse ready' });
    const info = ready.info || {};
    rec.check('REAL-04', '真实解析/元数据', '真实 yt-dlp 解析 8899/clip.mp4 成功 ready，元数据符合来源（Generic）', 'status=ready、info.extractor=generic（或 Generic）、sourceId=clip、title=clip、durationSecs 实测并记录（若通用直链无法得出时长则允许 null）、formats.length>=3、suggestedStem 以 " [clip]" 结尾', ready.status === 'ready' && /^generic$/i.test(String(info.extractor)) && info.sourceId === 'clip' && info.title === 'clip' && info.formats?.length >= 3 && String(info.suggestedStem).endsWith('[clip]'), `status=${ready.status}; extractor=${info.extractor}; sourceId=${info.sourceId}; title=${info.title}; uploader=${j(info.uploader)}; durationSecs=${j(info.durationSecs)}; formats=${info.formats?.length}; suggestedStem=${j(info.suggestedStem)}; webpageUrl=${info.webpageUrl}`);
    writeJson(QA('qa-logs', 'qa-real-parse-info.json'), ready);
    // Read-only duplicate check (must not create target dir).
    const rep = await http.post('/api/downloads/check', { parseId, formatKey: 'best-mp4', downloadDir: 'Real' });
    rec.check('REAL-05', '真实下载/目录只读检查', '真实来源在空目录 Real 检查无重复且 check 不创建目录', 'POST /api/downloads/check → 200 items=[]、highestConfidence=null、probeAvailable=true；share/Real 尚不存在', rep.status === 200 && (rep.data?.items || []).length === 0 && rep.data?.highestConfidence === null && rep.data?.probeAvailable === true && !fs.existsSync(path.join(share, 'Real')), `status=${rep.status}; items=${rep.data?.items?.length}; probeAvailable=${rep.data?.probeAvailable}; dirCreated=${fs.existsSync(path.join(share, 'Real'))}`);
    const startedAt = Date.now();
    const startR = await http.post('/api/downloads/start', { parseId, formatKey: 'best-mp4', downloadDir: 'Real', fragmentThreads: 2 });
    const job = startR.data;
    rec.check('REAL-06', '真实下载/入队', '向真实 yt-dlp 发起下载任务：入队成功并归档解析到历史', 'start → 200、id dl_、status=queued、sourceId=clip、downloadDir=Real、outputStem 含 [clip]；随后当前解析无该 id、历史解析有 downloadJobId=job.id', startR.status === 200 && /^dl_/.test(job?.id || '') && job?.status === 'queued' && job?.sourceId === 'clip' && job?.downloadDir === 'Real' && String(job?.outputStem).includes('[clip]') && !(await http.get('/api/parse-items')).data?.items?.some((x) => x.id === parseId) && (await http.get('/api/history/parse?limit=500')).data?.items?.some((x) => x.id === parseId && x.downloadJobId === job.id), `start=${startR.status}/${job?.status}; id=${job?.id}; outputStem=${j(job?.outputStem)}; formatKey=${job?.formatKey}; formatSelector=${job?.formatSelector}`);
    let observed = null;
    const final = await waitFor(async () => {
      const h = await http.get('/api/history/downloads?limit=500');
      const it = (h.data?.items || []).find((x) => x.id === job?.id);
      if (!it || !['done', 'error', 'canceled'].includes(it.status)) {
        const cur = (await http.get('/api/downloads')).data?.items?.find((x) => x.id === job?.id);
        if (cur) observed = { status: cur.status, downloadedBytes: cur.downloadedBytes, totalBytes: cur.totalBytes };
        return null;
      }
      return it;
    }, { timeout: 120000, interval: 300, desc: 'real yt-dlp download final' });
    const elapsedMs = Date.now() - startedAt;
    writeJson(QA('qa-logs', 'qa-real-download-history.json'), { started: job, final, elapsedMs, lastActiveSample: observed });
    rec.check('REAL-07', '真实下载/完成', '真实 yt-dlp + 本机 8899 下载最终 done，生成作者前缀规则文件名并归档', '历史 status=done、error=null、fileName 以 " [clip].mp4" 结尾、fileRel="Real/…"、fileSize>0、startedAt/finishedAt/archivedAt 非空；解析历史 downloadStatus=done；活动列表无该 job', final.status === 'done' && final.error === null && / \[clip\]\.mp4$/.test(final.fileName || '') && String(final.fileRel).startsWith('Real/') && final.fileSize > 0 && final.startedAt > 0 && final.finishedAt >= final.startedAt && final.archivedAt > 0 && (await http.get('/api/history/parse?limit=500')).data?.items?.some((x) => x.id === parseId && x.downloadStatus === 'done') && !(await http.get('/api/downloads')).data?.items?.some((x) => x.id === job.id), `final=${final.status}/${j(final.error)}; fileName=${j(final.fileName)}; fileRel=${j(final.fileRel)}; fileSize=${final.fileSize}; startedAt=${final.startedAt}; finishedAt=${final.finishedAt}; archivedAt=${final.archivedAt}; elapsedMs=${elapsedMs}; observedStage=${j(observed)}; durationSecs=${j(final.durationSecs)}`);
    const outFile = path.join(share, ...String(final.fileRel).split('/'));
    const outProbe = fs.existsSync(outFile) ? ffprobeJson(outFile) : null;
    const outDuration = outProbe ? Number(outProbe.format.duration) : NaN;
    const outSize = fs.existsSync(outFile) ? fs.statSync(outFile).size : 0;
    const outHash = fs.existsSync(outFile) ? sha256(outFile) : null;
    rec.check('REAL-08', '真实下载/独立媒体验证', '对下载产物独立运行真实 ffprobe：时长与源 clip 一致（4s），大小/哈希与源一致，历史 fileSize 与实际相符', '产物存在；ffprobe duration≈4.0s 且 |out-src|≤0.05s；H.264/AAC 流存在；实际大小=1467473=历史 fileSize；SHA-256 与源一致（若 yt-dlp 对直链原样落盘）', fs.existsSync(outFile) && Math.abs(outDuration - 4) < 0.05 && Math.abs(outDuration - srcDuration) <= 0.05 && outProbe.streams?.some((s) => s.codec_type === 'video' && s.codec_name === 'h264') && outProbe.streams?.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac') && outSize === srcSize && final.fileSize === outSize && outHash === sha256(source), `outFile=${rel(outFile)}; ffprobeDuration=${outDuration}; srcDuration=${srcDuration}; outSize=${outSize}; job.fileSize=${final.fileSize}; sha256Equal=${outHash === sha256(source)}; codecs=${j(outProbe?.streams?.map((s) => [s.codec_type, s.codec_name]))}; elapsedMs=${elapsedMs}`);
    rec.check('REAL-09', '真实下载/完整性校验适用范围', '记录真实直链解析的 durationSecs：若为 null，则服务按设计跳过 ffmpeg 完整性扫描（此真实下载本身不验证截断检测）', '如实记录 final.durationSecs；若 durationSecs 为正数则此素材也有完整性校验；若为 null 则仅由 INT 系列单独验证扫描', final.durationSecs === null || typeof final.durationSecs === 'number', `final.durationSecs=${j(final.durationSecs)}；扫描行为=${final.durationSecs > 0 ? '应已执行' : '按代码逻辑跳过（因期望时长未知）'}`);
    const served = await http.get('/api/files/raw?path=' + encodeURIComponent(final.fileRel));
    rec.check('REAL-10', '真实下载/文件可读', '下载产物经服务端 raw 端点可读：返回 video/mp4 inline + 正确字节长度，首字节与源一致', 'GET /api/files/raw?path=<fileRel> → 200、content-type=video/mp4、content-length=1467473、body 长度=1467473、前 32 字节与源一致', served.status === 200 && served.headers.get('content-type') === 'video/mp4' && Number(served.headers.get('content-length')) === srcSize && served.buf.length === srcSize && served.buf.subarray(0, 32).equals(fs.readFileSync(source).subarray(0, 32)), `status=${served.status}; type=${served.headers.get('content-type')}; content-length=${served.headers.get('content-length')}; bodyLen=${served.buf.length}`);
  } catch (e) {
    console.error('SUITE REAL CRASHED', e && e.stack || e);
    rec.check('SUITE-REAL-CRASH', 'Harness', '真实下载测试脚本异常中止', '无脚本异常', false, String(e && e.stack || e).slice(0, 1200));
  } finally {
    if (server) { const st = await server.stop(); console.log('stopped ' + j(st)); }
    const s = rec.finish({ port: PORT });
    process.exitCode = s.fail > 0 ? 1 : 0;
  }
})();
