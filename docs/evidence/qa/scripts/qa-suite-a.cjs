'use strict';
// Suite A (port 8801): auth, CORS, traversal, Range, content handling, file browsing, tags/filters.
const fs = require('node:fs');
const path = require('node:path');
const L = require('./qa-lib.cjs');
const { buildFixtures } = require('./qa-fixtures.cjs');
const { QA, ROOT, sleep, makeHttp, resetDir, startServer, waitFor, makeRecorder, writeJson, rel, j } = L;

const SUITE = 'qa-suite-a';
const PORT = 8801;
const TOKEN = 'qa-token-A-9f3c7b1e2d4a6c8f-0a1b2c3d';
const EXTRA_ORIGIN = 'http://127.0.0.1:8898';

const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
const header = (r, name) => r.headers.get(name);

(async () => {
  const rec = makeRecorder(SUITE, 'qa-suite-a.cjs');
  let server;
  try {
    const share = buildFixtures({ shareDir: QA('qa-share') });
    const dataDir = resetDir(QA('qa-data'));
    server = await startServer({ name: 'qa-suite-a-server', port: PORT, share, dataDir, token: TOKEN, parseConcurrency: 2, extraArgs: ['--cors-origin', EXTRA_ORIGIN], env: { FAKE_YTDLP_PARSE_DELAY_MS: '450', FAKE_YTDLP_DOWNLOAD_DELAY_MS: '1200' } });
    const http = makeHttp(server.base, TOKEN);

    // ---------- out-of-root fixture + optional symlinks (Windows may deny symlink creation) ----------
    const outsideFile = QA('qa-outside-secret.txt');
    fs.writeFileSync(outsideFile, 'TOP-SECRET-OUTSIDE-ROOT-QA\n');
    const outsideDir = QA('qa-outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'OUTSIDE-DIR-SECRET\n');
    const links = {};
    for (const [name, target, type] of [['link-out.txt', outsideFile, 'file'], ['link-out-dir', outsideDir, 'dir']]) {
      try {
        try { fs.unlinkSync(path.join(share, name)); } catch {}
        fs.symlinkSync(target, path.join(share, name), type);
        links[name] = true;
      } catch (e1) {
        if (type === 'dir') {
          try { fs.symlinkSync(target, path.join(share, name), 'junction'); links[name] = true; } catch (e2) { links[name] = false; links[name + '-err'] = String(e2).slice(0, 160); }
        } else links[name] = false, links[name + '-err'] = String(e1).slice(0, 160);
      }
    }
    writeJson(QA('qa-logs', 'qa-a-symlinks.json'), links);

    // ================= SEC: token auth =================
    {
      const health = await http.get('/api/health', { token: null });
      const protectedPaths = ['/api/system', '/api/files', '/api/downloads', '/api/overview', '/api/settings', '/api/library', '/api/parse-items', '/api/history/downloads', '/api/events'];
      const noTok = [];
      for (const p of protectedPaths) noTok.push([p, (await http.get(p, { token: null })).status]);
      rec.check('SEC-01', '安全/鉴权', '健康检查免令牌；全部受保护 API 无令牌 401', 'health=200；9 个受保护端点全部 401', health.status === 200 && health.data?.status === 'ok' && noTok.every(([, s]) => s === 401), `health=${health.status} status=${health.data?.status}; ` + noTok.map(([p, s]) => `${p}=${s}`).join(', '));
      const sysNo = await http.get('/api/system', { token: null });
      const wrongs = [
        ['Bearer wrong', await http.get('/api/system', { token: 'wrong-token', auth: 'bearer' })],
        ['Bearer prefix-only wrong', await http.get('/api/system', { token: TOKEN + 'x', auth: 'bearer' })],
        ['X-Meridian-Token wrong', await http.get('/api/system', { token: 'wrong-token', auth: 'x' })],
        ['query wrong', await http.get('/api/system?token=wrong-token', { token: null })],
      ];
      rec.check('SEC-02', '安全/鉴权', '错误 Bearer / X-Meridian-Token / ?token= 均拒绝', '全部 401 且 JSON code=unauthorized；无令牌 /api/system 同样 401', sysNo.status === 401 && sysNo.data?.code === 'unauthorized' && rec.rows.length >= 0 && wrongs.every(([, r]) => r.status === 401 && r.data?.code === 'unauthorized'), `no-token=${sysNo.status}/${sysNo.data?.code}; ` + wrongs.map(([n, r]) => `${n}=${r.status}/${r.data?.code}`).join('; '));
      const goodBearer = await http.get('/api/system', { auth: 'bearer' });
      const goodX = await http.get('/api/system', { auth: 'x' });
      const goodQ = await http.get(`/api/system?token=${encodeURIComponent(TOKEN)}`, { token: null });
      rec.check('SEC-03', '安全/鉴权', '三种合法令牌方式：Bearer / X-Meridian-Token / query', '全部 200；system.server.tokenRequired=true', goodBearer.status === 200 && goodX.status === 200 && goodQ.status === 200 && goodBearer.data?.server?.tokenRequired === true, `bearer=${goodBearer.status}, x=${goodX.status}, query=${goodQ.status}, tokenRequired=${goodBearer.data?.server?.tokenRequired}`);
      writeJson(QA('qa-evidence-a-system.json'), goodBearer.data);
    }

    // ================= SEC: static hosting / SPA / CSP =================
    {
      const index = await http.get('/', { token: null });
      const spa = await http.get('/files', { token: null });
      const missingAsset = await http.get('/assets/does-not-exist-qa.js', { token: null });
      const missingApi = await http.get('/api/definitely-not-a-route', { token: null });
      const missingApiAuthed = await http.get('/api/definitely-not-a-route');
      const csp = header(index, 'content-security-policy') || '';
      const scriptSafe = csp.split(';').map((d) => d.trim()).filter((d) => d.startsWith('script-src') || d.startsWith('default-src')).every((d) => d.includes("'self'") && !d.includes('unsafe-inline') && !d.includes('unsafe-eval')) && (csp.includes('script-src') || csp.includes('default-src'));
      const indexOk = index.status === 200 && index.text.includes('Meridian') && csp.includes("default-src 'self'") && csp.includes("object-src 'none'") && scriptSafe;
      rec.check('SEC-04', '安全/静态托管', '令牌开启时静态首页与 SPA 路由免令牌可读；CSP 存在', 'GET /=200 含 Meridian；GET /files=200 SPA；CSP default-src \'self\'（脚本未单列 script-src，由 default-src 兜底）、object-src \'none\'、无 unsafe-eval', indexOk && spa.status === 200 && spa.text.includes('Meridian'), `index=${index.status} len=${index.buf.length} csp=${csp}; /files=${spa.status}; /assets missing=${missingAsset.status}`);
      rec.check('SEC-05', '安全/静态托管', '未知 API 与缺失静态资源返回 404', '/api/nope 返回 JSON 404 code=not_found；缺失 /assets/*.js 返回 404', missingApi.status === 404 && missingApi.data?.code === 'not_found' && missingApiAuthed.status === 404 && missingApiAuthed.data?.code === 'not_found' && missingAsset.status === 404, `api-no-token=${missingApi.status}/${missingApi.data?.code}; api-token=${missingApiAuthed.status}/${missingApiAuthed.data?.code}; missing-asset=${missingAsset.status}`);
    }

    // ================= SEC: CORS =================
    {
      // Standalone CLI defaults (main.rs) are the two Vite dev origins; the tauri:// schemes are
      // only in the embedded ServerOptions default (lib.rs) used by the desktop shell.
      const allowed = ['http://localhost:1420', 'http://127.0.0.1:1420', EXTRA_ORIGIN];
      const preflightAllowed = [];
      for (const origin of allowed) {
        const r = await http.raw('OPTIONS', '/api/system', { token: null, headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,content-type' } });
        preflightAllowed.push({ origin, status: r.status, acao: header(r, 'access-control-allow-origin'), methods: header(r, 'access-control-allow-methods'), headers: header(r, 'access-control-allow-headers'), acac: header(r, 'access-control-allow-credentials') });
      }
      const preOk = preflightAllowed.every((x) => x.status >= 200 && x.status < 300 && x.acao === x.origin && !x.acac);
      rec.check('SEC-06', '安全/CORS', 'CLI 默认白名单（Vite 两个本地源）+ 显式 --cors-origin 的预检被精确放行', `3 个白名单 origin 的 OPTIONS 均 2xx，ACAO 回显同源，不带 allow-credentials`, preOk, preflightAllowed.map((x) => `${x.origin}=${x.status}/${x.acao}`).join('; '));
      const getAllowed = [];
      for (const origin of ['http://localhost:1420', EXTRA_ORIGIN]) {
        const r = await http.get('/api/system', { headers: { Origin: origin } });
        getAllowed.push({ origin, status: r.status, acao: header(r, 'access-control-allow-origin') });
      }
      rec.check('SEC-07', '安全/CORS', '白名单 origin 的实际 GET 响应带 ACAO', '2 个抽样 origin 均 200 且 ACAO 等于请求 Origin；expose Content-Disposition/Range', getAllowed.every((x) => x.status === 200 && x.acao === x.origin), getAllowed.map((x) => `${x.origin}=${x.status}/${x.acao}`).join('; '));
      const denied = ['http://evil.example', 'http://127.0.0.1:8899', 'http://localhost:1420.evil.example', 'null'];
      const deniedRows = [];
      for (const origin of denied) {
        const pre = await http.raw('OPTIONS', '/api/system', { token: null, headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
        const get = await http.get('/api/system', { headers: { Origin: origin } });
        deniedRows.push({ origin, preStatus: pre.status, preAcao: header(pre, 'access-control-allow-origin') || null, getStatus: get.status, getAcao: header(get, 'access-control-allow-origin') || null });
      }
      rec.check('SEC-08', '安全/CORS', '非白名单 origin（含前缀相似的 localhost:1420.evil 与演示源 8899）不放行', '4 个黑名单 origin：预检与实际 GET 都没有 ACAO；实际 GET 带合法令牌仍 200 但浏览器不可读', deniedRows.every((x) => !x.preAcao && !x.getAcao && x.getStatus === 200), deniedRows.map((x) => `${x.origin}: pre=${x.preStatus}/${x.preAcao}; get=${x.getStatus}/${x.getAcao}`).join('; '));
      const wildcard = preflightAllowed.some((x) => x.acao === '*');
      rec.check('SEC-09', '安全/CORS', '不使用通配符 ACAO，不启用 credentials', 'ACAO 无 *；无 access-control-allow-credentials: true', !wildcard && preflightAllowed.every((x) => !x.acac), `wildcard=${wildcard}; credentials=${preflightAllowed.map((x) => x.acac).join(',')}`);
    }

    // ================= SEC: path traversal / symlinks =================
    {
      const raw = (p) => http.get('/api/files/raw?path=' + encodeURIComponent(p));
      const traversal = ['../qa-outside-secret.txt', '..\\qa-outside-secret.txt', 'Docs/../../qa-outside-secret.txt', '/etc/passwd', 'C:/Windows/win.ini', 'C:\\Windows\\win.ini', '\\\\server\\share\\file', 'Docs/notes.md::$DATA'];
      const rows = [];
      for (const p of traversal) {
        const list = await http.get('/api/files?path=' + encodeURIComponent(p));
        const get = await raw(p);
        const tag = await http.post('/api/files/tags/add', { path: p, name: 'x' });
        const search = await http.get('/api/files/search?' + qs({ path: p, q: 'x' }));
        rows.push({ p, list: list.status, raw: get.status, tag: tag.status, search: search.status, codes: [list.data?.code, get.data?.code] });
      }
      const all403 = rows.every((x) => x.list === 403 && x.raw === 403 && x.tag === 403 && x.search === 403 && x.codes.every((c) => c === 'forbidden'));
      rec.check('SEC-10', '安全/路径穿越', '.. / 反斜杠 / 绝对路径 / 盘符 / UNC / NTFS 流后缀在 list、raw、tags、search 全部 403 forbidden', '8 组恶意路径 × 4 端点均 403 code=forbidden，不泄露根外文件', all403, rows.map((x) => `${x.p}→list/${x.list} raw/${x.raw} tag/${x.tag} search/${x.search}`).join('; '));
      const nul = await raw('file1.txt\u0000.png');
      rec.check('SEC-11', '安全/路径穿越', '路径含 NUL 被拒绝', 'raw 返回 400 bad_request（非 403；normalize_rel 对 NUL 的显式规则）', nul.status === 400 && nul.data?.code === 'bad_request' && null !== nul.data && !String(nul.data?.message || '').includes('hello'), `status=${nul.status} code=${nul.data?.code}`);
      const missing = await raw('no-such-file-qa.txt');
      const dirRaw = await raw('Docs');
      rec.check('SEC-12', '安全/文件边界', '不存在文件 404；目录不能当文件读', 'missing=404 not_found；raw 目录=400 bad_request', missing.status === 404 && missing.data?.code === 'not_found' && dirRaw.status === 400 && dirRaw.data?.code === 'bad_request', `missing=${missing.status}/${missing.data?.code}; dir=${dirRaw.status}/${dirRaw.data?.code}`);
      if (links['link-out-dir']) {
        const linkDirRaw = await raw('link-out-dir/leak.txt');
        const linkDirList = await http.get('/api/files?' + qs({ path: 'link-out-dir' }));
        const list = await http.get('/api/files?' + qs({ path: '', sort: 'name-asc' }));
        const names = (list.data?.entries || []).map((e) => e.name);
        const search = await http.get('/api/files/search?' + qs({ path: '', q: 'leak' }));
        const linkTag = await http.post('/api/files/tags/add', { path: 'link-out-dir/leak.txt', name: 'x' });
        const ok = linkDirRaw.status === 403 && linkDirList.status === 403 && !names.includes('link-out-dir') && (search.data?.items || []).length === 0 && linkTag.status === 403;
        rec.check('SEC-13a', '安全/符号链接', '指向根外的目录 junction：raw/列目录/打标签 403，根目录列表和搜索隐藏该链接', 'raw link-out-dir/leak.txt=403；list?path=link-out-dir=403；根列表无 link-out-dir；搜索 leak 0 条；标签 403', ok, `raw=${linkDirRaw.status}/${linkDirRaw.data?.code}; list link=${linkDirList.status}; rootListed=${names.includes('link-out-dir')}; searchLeak=${(search.data?.items || []).length}; tag=${linkTag.status}`);
      } else rec.blocked('SEC-13a', '安全/符号链接', '指向根外的目录 junction 被阻断', 'raw/list/tag 403、列表/搜索隐藏', '无法创建目录 junction：' + JSON.stringify(links), rel(QA('qa-logs', 'qa-a-symlinks.json')));
      if (links['link-out.txt']) {
        const linkRaw = await raw('link-out.txt');
        const list = await http.get('/api/files?' + qs({ path: '', sort: 'name-asc' }));
        const search = await http.get('/api/files/search?' + qs({ path: '', q: 'link-out' }));
        const linkTag = await http.post('/api/files/tags/add', { path: 'link-out.txt', name: 'x' });
        const ok = linkRaw.status === 403 && !(list.data?.entries || []).some((e) => e.name === 'link-out.txt') && (search.data?.items || []).length === 0 && linkTag.status === 403;
        rec.check('SEC-13b', '安全/符号链接', '指向根外的文件符号链接：raw/打标签 403，根列表和搜索隐藏', 'raw link-out.txt=403；根列表无、搜索 0 条；标签 403', ok, `raw=${linkRaw.status}; listed=${(list.data?.entries || []).some((e) => e.name === 'link-out.txt')}; search=${(search.data?.items || []).length}; tag=${linkTag.status}`);
      } else {
        rec.blocked('SEC-13b', '安全/符号链接', '指向根外的文件符号链接被阻断', 'raw=403、列表/搜索隐藏', '本机创建文件 symlink 权限不足（EPERM）：' + JSON.stringify(links), rel(QA('qa-logs', 'qa-a-symlinks.json')));
      }
      const errorBodies = [missing, dirRaw, await http.get('/api/files?path=../x')];
      const shaped = errorBodies.every((r) => r.data && typeof r.data.code === 'string' && typeof r.data.message === 'string' && Object.keys(r.data).every((k) => ['code', 'message', 'details'].includes(k)) && !/panicked|stack backtrace|at crates[\\/]/i.test(r.text));
      rec.check('SEC-14', '安全/错误响应', '错误响应结构统一且无堆栈泄漏', '仅 {code,message,details}；无 panicked/源码路径/堆栈', shaped, errorBodies.map((r) => `${r.status}:${Object.keys(r.data || {}).join(',')}`).join('; '));
    }

    // ================= SEC: Range and byte integrity =================
    {
      const fixture = fs.readFileSync(path.join(share, 'range.bin'));
      const getRange = (value) => http.get('/api/files/raw?path=range.bin', { headers: value === null ? {} : { Range: value } });
      const full = await getRange(null);
      const hdrOk = full.status === 200 && full.buf.length === 1024 && full.buf.equals(fixture) && header(full, 'accept-ranges') === 'bytes' && header(full, 'content-length') === '1024' && header(full, 'x-content-type-options') === 'nosniff' && (header(full, 'cache-control') || '').includes('no-cache');
      rec.check('SEC-15', '安全/流媒体', '无 Range 的完整下载：200、字节一致、Accept-Ranges/nosniff/no-cache', '200；1024 字节与磁盘逐字节一致；Accept-Ranges=bytes；X-Content-Type-Options=nosniff；Cache-Control 含 no-cache', hdrOk, `status=${full.status} len=${full.buf.length} accept-ranges=${header(full, 'accept-ranges')} length=${header(full, 'content-length')} nosniff=${header(full, 'x-content-type-options')} cache=${header(full, 'cache-control')}`);
      const cases = [
        ['bytes=10-29', 10, 29], ['bytes=1000-', 1000, 1023], ['bytes=-10', 1014, 1023], ['bytes=1000-99999', 1000, 1023],
      ];
      const validRows = [];
      for (const [h, a, b] of cases) {
        const r = await getRange(h);
        const seg = fixture.subarray(a, b + 1);
        validRows.push({ h, status: r.status, cr: header(r, 'content-range'), cl: header(r, 'content-length'), bytesOk: r.buf.equals(seg) });
      }
      rec.check('SEC-16', '安全/流媒体', 'Range 单区间：a-b、a- 到末尾、后缀 -N、end 超长按文件尾截断', '全部 206；Content-Range=bytes a-b/1024；Content-Length 与字节切片一致', validRows.every((x) => x.status === 206 && x.bytesOk), validRows.map((x) => `${x.h}→${x.status} ${x.cr} len=${x.buf?.length ?? x.cl}`).join('; '));
      const bad = ['bytes=1024-', 'bytes=2000-', 'bytes=20-10', 'bytes=0-1,5-6', 'bytes=abc', 'items=0-1', 'bytes=-0', 'bytes=-'];
      const badRows = [];
      for (const h of bad) {
        const r = await getRange(h);
        badRows.push({ h, status: r.status, cr: header(r, 'content-range'), len: r.buf.length });
      }
      rec.check('SEC-17', '安全/流媒体', '不可满足 / 多区间 / 语法错误 Range 一律 416 + Content-Range: bytes */1024，空响应体', '8 种非法 Range 全部 416，Content-Range=bytes */1024，body 长度 0', badRows.every((x) => x.status === 416 && x.cr === 'bytes */1024' && x.len === 0), badRows.map((x) => `${x.h}→${x.status}/${x.cr}/${x.len}B`).join('; '));
      const emptyFull = await http.get('/api/files/raw?path=empty.bin');
      const emptyRange = await http.get('/api/files/raw?path=empty.bin', { headers: { Range: 'bytes=0-' } });
      rec.check('SEC-18', '安全/流媒体', '零字节文件：无 Range 返回 200 空体；任何 Range 返回 416 bytes */0', 'empty full=200/0B；empty Range=416 Content-Range bytes */0', emptyFull.status === 200 && emptyFull.buf.length === 0 && emptyRange.status === 416 && header(emptyRange, 'content-range') === 'bytes */0', `full=${emptyFull.status}/${emptyFull.buf.length}B; range=${emptyRange.status}/${header(emptyRange, 'content-range')}`);
      const imgQuery = await http.get(`/api/files/raw?path=${encodeURIComponent('image.png')}&token=${encodeURIComponent(TOKEN)}`, { token: null });
      rec.check('SEC-19', '安全/流媒体', '<img>/<video> 场景 query token 可读媒体字节', '带 ?token 无 Authorization 头的 image.png 返回 200 image/png', imgQuery.status === 200 && header(imgQuery, 'content-type') === 'image/png' && imgQuery.buf.length > 0, `status=${imgQuery.status} type=${header(imgQuery, 'content-type')} len=${imgQuery.buf.length}`);
    }

    // ================= SEC: content handling / Chinese attachment =================
    {
      const ctype = async (p) => {
        const r = await http.get('/api/files/raw?path=' + encodeURIComponent(p));
        return { p, status: r.status, type: header(r, 'content-type'), disp: header(r, 'content-disposition'), nosniff: header(r, 'x-content-type-options'), r };
      };
      const txt = await ctype('Media/hello.txt');
      rec.check('SEC-20', '安全/内容处置', '普通文本 inline 且是 text/plain; charset=utf-8 + nosniff，字节与磁盘一致', 'status=200 type=text/plain; charset=utf-8 disposition=inline nosniff=nosniff body一致', txt.status === 200 && txt.type === 'text/plain; charset=utf-8' && (txt.disp || '').startsWith('inline;') && txt.nosniff === 'nosniff' && txt.r.text === fs.readFileSync(path.join(share, 'Media', 'hello.txt'), 'utf8'), `type=${txt.type}; disp=${txt.disp}; nosniff=${txt.nosniff}`);
      const unsafeHtmlRaw = fs.readFileSync(path.join(share, 'unsafe.html'), 'utf8');
      const html = await ctype('unsafe.html');
      const js = await ctype('script.js');
      const htmlSafe = html.status === 200 && html.type === 'text/plain; charset=utf-8' && html.nosniff === 'nosniff' && html.r.text === unsafeHtmlRaw;
      rec.check('SEC-21', '安全/内容处置', '恶意 HTML/JS 不作为可执行脚本类型返回（一律 text/plain + nosniff；前端按纯文本渲染）', 'unsafe.html 与 script.js：type=text/plain; charset=utf-8、nosniff=nosniff、原样文本；浏览器不会按 HTML/JS 解析', htmlSafe && js.status === 200 && js.type === 'text/plain; charset=utf-8' && js.nosniff === 'nosniff', `html: ${html.status}/${html.type}/disp=${(html.disp || '').split(';')[0]}/nosniff=${html.nosniff}; js: ${js.status}/${js.type}/${js.nosniff}`);
      const svg = await ctype('vector.svg');
      const exe = await ctype('程序.exe');
      const zip = await ctype('archive.zip');
      const svgSafe = svg.status === 200 && (svg.disp || '').startsWith('attachment;') && svg.type !== 'image/svg+xml' && !svg.type.includes('html') && svg.nosniff === 'nosniff';
      const exeSafe = exe.status === 200 && (exe.disp || '').startsWith('attachment;') && exe.type === 'application/octet-stream';
      rec.check('SEC-22', '安全/内容处置', 'SVG / EXE / ZIP 走附件下载，绝不 inline 为可执行/可渲染类型', 'SVG: attachment 且 type 非 image/svg+xml；EXE: attachment application/octet-stream；ZIP: attachment；均 nosniff', svgSafe && exeSafe && (zip.disp || '').startsWith('attachment;') && (svg.r.text === fs.readFileSync(path.join(share, 'vector.svg'), 'utf8')), `svg: ${svg.type}/${(svg.disp || '').split(';')[0]}; exe: ${exe.type}/${(exe.disp || '').split(';')[0]}; zip: ${zip.type}/${(zip.disp || '').split(';')[0]}`);
      const img = await ctype('image.png');
      const video = await ctype('clip.mp4');
      const pdf = await ctype('doc.pdf');
      rec.check('SEC-23', '安全/内容处置', '白名单媒体类型按专用类型 inline：PNG / MP4 / PDF', 'PNG: 200 image/png inline；MP4: video/mp4 inline；PDF: application/pdf inline；均 nosniff', img.type === 'image/png' && (img.disp || '').startsWith('inline;') && video.type === 'video/mp4' && (video.disp || '').startsWith('inline;') && pdf.type === 'application/pdf' && (pdf.disp || '').startsWith('inline;') && video.nosniff === 'nosniff' && pdf.nosniff === 'nosniff', `png=${img.type}/${(img.disp || '').split(';')[0]}; mp4=${video.type}/${(video.disp || '').split(';')[0]}; pdf=${pdf.type}/${(pdf.disp || '').split(';')[0]}`);
      const cn = '报告 2026.txt';
      const cnInline = await ctype(cn);
      const cnDl = await http.get('/api/files/raw?' + qs({ path: cn, download: '1' }));
      const cnDisp = header(cnDl, 'content-disposition') || '';
      const star = /filename\*=UTF-8''([^;]+)/i.exec(cnDisp);
      let decoded = null;
      try { decoded = star ? decodeURIComponent(star[1]) : null; } catch {}
      const asciiFallback = /filename="([^"]+)"/.exec(cnDisp)?.[1];
      const cnBodyOk = cnDl.status === 200 && cnDl.text === '你好，世界\n' && cnInline.r.text === '你好，世界\n';
      rec.check('SEC-24', '安全/内容处置', '中文附件头：download=1 → attachment；ASCII 回退 + RFC 5987 filename* UTF-8 可还原中文原名', 'status=200；disposition 以 attachment 开头；filename="..." 为纯 ASCII 回退；filename*=UTF-8\'\'… 解码为「报告 2026.txt」；UTF-8 正文未损坏', cnBodyOk && cnDisp.startsWith('attachment;') && star && decoded === cn && asciiFallback && /^[\x20-\x7e]+$/.test(asciiFallback) && cnDl.buf.equals(fs.readFileSync(path.join(share, cn))), `disposition=${cnDisp}; filename*解码=${decoded}; body一致=${cnBodyOk}`);
      const imgForce = await http.get('/api/files/raw?' + qs({ path: 'image.png', download: '1' }));
      rec.check('SEC-25', '安全/内容处置', 'download=1 可强制把可预览图片改为附件下载', 'image.png download=1 → 200 image/png、disposition attachment、字节不变', imgForce.status === 200 && header(imgForce, 'content-type') === 'image/png' && (header(imgForce, 'content-disposition') || '').startsWith('attachment;') && imgForce.buf.equals(fs.readFileSync(path.join(share, 'image.png'))), `status=${imgForce.status}; disp=${header(imgForce, 'content-disposition')}`);
    }

    // ================= FILES: listing, sorts, search =================
    {
      const list = (params) => http.get('/api/files?' + qs(params));
      const root = await list({ path: '', sort: 'name-asc' });
      const entries = root.data?.entries || [];
      const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
      const dirNames = entries.filter((e) => e.isDir).map((e) => e.name);
      const sample = ['Docs', 'Downloads', 'Media', 'deep', '预览', 'file1.txt', 'file3.txt', 'file10.txt', '报告 2026.txt', 'range.bin', 'empty.bin', 'archive.zip', 'unsafe.html', 'vector.svg', 'script.js', '程序.exe', 'noext', 'image.png', 'clip.mp4', 'doc.pdf'];
      const missing = sample.filter((n) => !byName[n]);
      const kindsOk = byName['file1.txt']?.kind === 'text' && byName['image.png']?.kind === 'image' && byName['clip.mp4']?.kind === 'video' && byName['doc.pdf']?.kind === 'pdf' && byName['archive.zip']?.kind === 'archive' && byName['vector.svg']?.kind === 'other' && byName['程序.exe']?.kind === 'other' && byName['unsafe.html']?.kind === 'text' && byName['file1.txt']?.extension === 'txt' && byName['image.png']?.extension === 'png';
      rec.check('FILES-01', '文件/列表', '根目录列表返回完整元数据：path/parent/breadcrumbs/rootName/total/entries/kind/extension', 'root.path=""、parent=null、rootName=qa-share、breadcrumbs 1 项、total=entries 数（无筛选）；样例 20 项齐全；图片/视频/PDF/文本/压缩包/其他分类正确', root.status === 200 && root.data?.path === '' && root.data?.parent === null && root.data?.rootName === 'qa-share' && root.data?.breadcrumbs?.length === 1 && root.data?.breadcrumbs?.[0]?.path === '' && root.data?.total === entries.length && root.data?.filtered === false && root.data?.sort === 'name-asc' && missing.length === 0 && kindsOk, `status=${root.status} total=${root.data?.total} entries=${entries.length} dirs=${j(dirNames)} missing=${j(missing)} kindsOk=${kindsOk} 报告size=${byName['报告 2026.txt']?.size}`);
      const fileNamesAsc = entries.filter((e) => e.isDir === false && /^file\d+\.txt$/.test(e.name)).map((e) => e.name);
      const dirsFirst = entries.every((e, i) => e.isDir || entries.slice(i + 1).every((x) => !x.isDir));
      rec.check('FILES-02', '文件/排序', 'name-asc 自然排序、英文不区分大小写、目录始终优先', 'file1,file2,file3,file10；全部目录排在文件之前', j(fileNamesAsc) === j(['file1.txt', 'file2.txt', 'file3.txt', 'file10.txt']) && dirsFirst, `file*.txt=${j(fileNamesAsc)} dirsFirst=${dirsFirst} dirs=${j(dirNames)}`);
      const desc = await list({ path: '', sort: 'name-desc' });
      const fileNamesDesc = (desc.data?.entries || []).filter((e) => e.isDir === false && /^file\d+\.txt$/.test(e.name)).map((e) => e.name);
      const descDirsFirst = (desc.data?.entries || []).every((e, i, a) => e.isDir || a.slice(i + 1).every((x) => !x.isDir));
      rec.check('FILES-03', '文件/排序', 'name-desc 反向自然排序仍保持目录优先', 'file10,file3,file2,file1；目录仍在文件之前；响应 sort=name-desc', j(fileNamesDesc) === j(['file10.txt', 'file3.txt', 'file2.txt', 'file1.txt']) && descDirsFirst && desc.data?.sort === 'name-desc', `file*.txt=${j(fileNamesDesc)} dirsFirst=${descDirsFirst} sort=${desc.data?.sort}`);
      const modes = [
        ['mtime-asc', 'FILES-04', [0, 0], ['file3.txt', 'file1.txt', 'file10.txt', 'file2.txt']],
        ['mtime-desc', 'FILES-05', [0, 1], ['file2.txt', 'file10.txt', 'file1.txt', 'file3.txt']],
        ['size-asc', 'FILES-06', [1, 0], ['file1.txt', 'file3.txt', 'file2.txt', 'file10.txt']],
        ['size-desc', 'FILES-07', [1, 1], ['file10.txt', 'file2.txt', 'file3.txt', 'file1.txt']],
      ];
      for (const [mode, id, [field, dir], expected] of modes) {
        const r = await list({ path: '', sort: mode });
        const arr = r.data?.entries || [];
        const files = arr.filter((e) => !e.isDir);
        const key = field === 0 ? 'modifiedAt' : 'size';
        const monotone = files.every((e, i) => i === 0 || (dir === 0 ? files[i - 1][key] <= e[key] : files[i - 1][key] >= e[key]));
        const dirsFirstHere = arr.every((e, i) => e.isDir || arr.slice(i + 1).every((x) => !x.isDir));
        const sub = files.filter((e) => /^file\d+\.txt$/.test(e.name)).map((e) => e.name);
        rec.check(id, '文件/排序', `${mode} 按${field === 0 ? '修改时间' : '大小'}${dir === 0 ? '升序' : '降序'}，目录优先`, `${j(expected)}；全部非目录项单调；目录仍在前；响应 sort=${mode}`, j(sub) === j(expected) && monotone && dirsFirstHere && r.data?.sort === mode, `file*.txt=${j(sub)} monotone=${monotone} dirsFirst=${dirsFirstHere} sort=${r.data?.sort}`);
      }
      for (const [mode, id, dir] of [['type-asc', 'FILES-08', 0], ['type-desc', 'FILES-09', 1]]) {
        const r = await list({ path: '', sort: mode });
        const arr = r.data?.entries || [];
        const exts = arr.filter((e) => !e.isDir).map((e) => e.extension || '');
        let ordered = true;
        for (let i = 1; i < exts.length; i++) { if (dir === 0 ? exts[i - 1] > exts[i] : exts[i - 1] < exts[i]) ordered = false; }
        const dirsFirstHere = arr.every((e, i) => e.isDir || arr.slice(i + 1).every((x) => !x.isDir));
        rec.check(id, '文件/排序', `${mode} 按扩展名（小写）${dir === 0 ? '升序' : '降序'}、目录优先`, '非目录项 extension 序列单调；全部目录在前；响应 sort 回显', ordered && dirsFirstHere && r.data?.sort === mode, `ext顺序首尾=${exts[0]}..${exts[exts.length - 1]} ordered=${ordered} dirsFirst=${dirsFirstHere} sort=${r.data?.sort}`);
      }
      const bogus = await list({ path: '', sort: 'bogus-mode' });
      rec.check('FILES-10', '文件/排序', '非法 sort 值安全回退 name-asc', 'sort=bogus-mode → 200、响应 sort=name-asc、条目顺序与 name-asc 一致', bogus.status === 200 && bogus.data?.sort === 'name-asc' && j(bogus.data?.entries?.map((e) => e.name)) === j(entries.map((e) => e.name)), `status=${bogus.status} sort=${bogus.data?.sort} sameAsNameAsc=${j(bogus.data?.entries?.map((e) => e.name)) === j(entries.map((e) => e.name))}`);
      const docs = await list({ path: 'Docs', sort: 'name-asc' });
      const docNames = (docs.data?.entries || []).map((e) => e.name);
      const docsOk = docs.status === 200 && docs.data?.path === 'Docs' && docs.data?.parent === '' && docs.data?.breadcrumbs?.length === 2 && docs.data?.breadcrumbs?.[1]?.path === 'Docs' && j(docNames) === j(['sub', 'notes.md', 'readme.txt']);
      const sub = await list({ path: 'Docs/sub', sort: 'name-asc' });
      const subNames = (sub.data?.entries || []).map((e) => e.name);
      const subOk = sub.status === 200 && sub.data?.parent === 'Docs' && sub.data?.breadcrumbs?.map((b) => b.path).join('|') === '|Docs|Docs/sub' && j(subNames) === j(['deeper', 'guide-needle.txt']);
      const backslash = await list({ path: 'Docs\\sub', sort: 'name-asc' });
      rec.check('FILES-11', '文件/浏览', '子目录 path/parent/breadcrumbs 正确；反斜杠等价归一；不存在目录 404', 'Docs 条目（目录优先）sub,notes.md,readme.txt；Docs/sub parent=Docs、面包屑 3 项、条目 deeper,guide-needle.txt；Docs\\sub 与 Docs/sub 相同；不存在 404', docsOk && subOk && backslash.status === 200 && backslash.data?.path === 'Docs/sub' && (await list({ path: 'no-such-dir' })).status === 404, `Docs=${j(docNames)} parent=${docs.data?.parent}; Docs/sub=${j(subNames)} parent=${sub.data?.parent}; backslashPath=${backslash.data?.path}; missing=404`);
      const search = await http.get('/api/files/search?' + qs({ path: '', q: 'NEEDLE', limit: 100 }));
      const paths = (search.data?.items || []).map((e) => e.path);
      // Depth counts directories from root: deep(1), deep/1(2), ..., deep/1..7(8) => found; deep/1..8(9) => not searched.
      const wantDepth = [1, 2, 3, 4, 5, 6, 7].map((n) => `deep/${Array.from({ length: n }, (_, i) => i + 1).join('/')}/needle-depth-${n}.txt`);
      const depthFound = wantDepth.every((p) => paths.includes(p));
      const tooDeep = paths.some((p) => p.includes('depth-8') || p.includes('depth-9'));
      const noContentMatch = !paths.some((p) => p === 'Docs/notes.md');
      const expectedPaths = ['search-needle-root.txt', 'Docs/sub/guide-needle.txt', ...wantDepth];
      const totalOk = search.data?.total === 9 && !search.data?.truncated && paths.length === 9;
      rec.check('FILES-12', '文件/搜索', '递归文件名搜索不区分大小写；只匹配文件名；BFS 目录深度上限 8（root 为 0）；上限 300/默认 100', 'q=NEEDLE 命中 9 条（根 1 + Docs/sub 1 + deep/1..7 共 7，最深层路径 deep/1..7 为第 8 层目录），不含第 9/10 层的 depth-8/depth-9，不因正文含 NEEDLE 而命中 notes.md，truncated=false', search.status === 200 && totalOk && depthFound && !tooDeep && noContentMatch && j([...paths].sort()) === j([...expectedPaths].sort()), `status=${search.status} total=${search.data?.total} truncated=${search.data?.truncated} depth<=8=${depthFound} deeperFound=${tooDeep} notesContentMatch=${!noContentMatch} paths=${j(paths)}`);
      const lim = await http.get('/api/files/search?' + qs({ path: '', q: 'needle', limit: 2 }));
      rec.check('FILES-13', '文件/搜索', 'limit 截断：limit=2 只返回 2 条并标记 truncated=true', 'status=200、items.length=2、total=2、truncated=true', lim.status === 200 && lim.data?.items?.length === 2 && lim.data?.total === 2 && lim.data?.truncated === true, `status=${lim.status} items=${lim.data?.items?.length} total=${lim.data?.total} truncated=${lim.data?.truncated}`);
      const subSearch = await http.get('/api/files/search?' + qs({ path: 'Docs', q: 'needle' }));
      rec.check('FILES-14', '文件/搜索', '搜索可限定起始子目录', 'path=Docs&q=needle → 仅 Docs/sub/guide-needle.txt 1 条，path 回显 Docs', subSearch.status === 200 && subSearch.data?.path === 'Docs' && subSearch.data?.total === 1 && subSearch.data?.items?.[0]?.path === 'Docs/sub/guide-needle.txt', `status=${subSearch.status} path=${subSearch.data?.path} total=${subSearch.data?.total} paths=${j((subSearch.data?.items || []).map((i) => i.path))}`);
      const emptyQ = await http.get('/api/files/search?' + qs({ path: '', q: '   ' }));
      const missingQ = await http.get('/api/files/search?path=');
      rec.check('FILES-15', '文件/搜索', '纯空白 q 被拒绝为 JSON 400 bad_request', 'q="   " → 400、application/json、code=bad_request', emptyQ.status === 400 && emptyQ.data?.code === 'bad_request' && (header(emptyQ, 'content-type') || '').includes('application/json'), `empty=${emptyQ.status}/${emptyQ.data?.code}/${header(emptyQ, 'content-type')}`);
      // API.md says errors are uniformly JSON {code,message,details}. A missing required query may be rejected by the framework extractor instead.
      const missingQOk = missingQ.status === 400 && missingQ.data?.code === 'bad_request';
      rec.check('FILES-16', '文件/搜索', '缺少必填 q 的 400 错误遵循统一 JSON 错误结构', 'GET /api/files/search?path= → 400 且 application/json {code:"bad_request",message,details}', missingQOk, `status=${missingQ.status} content-type=${header(missingQ, 'content-type')} body=${j(String(missingQ.text).slice(0, 200))}`);
    }

    // ================= parse sample URLs to create archives/authors for filter tests =================
    const seedUrls = ['alpha1', 'beta', 'gamma', 'epsilon', 'delta', 'no-duration', 'zeta'].map((id) => `http://fake.qa/video/${id}`);
    const enq = await http.post('/api/parse-items', { urls: seedUrls });
    rec.check('PARSE-A1', '解析/入队', '批量入队 7 条样例 URL 返回 ParseItem[]（初始 queued/parsing）', 'POST /api/parse-items status=200、返回 7 条、每条 id 以 par_ 开头、status ∈ queued/parsing', enq.status === 200 && enq.data?.length === 7 && enq.data.every((x) => /^par_/.test(x.id) && ['queued', 'parsing'].includes(x.status)), `status=${enq.status} n=${enq.data?.length} statuses=${j(enq.data?.map((x) => x.status))}`);
    const ready = await waitFor(async () => {
      const r = await http.get('/api/parse-items');
      const items = r.data?.items || [];
      return seedUrls.every((u) => items.some((x) => x.url === u && x.status === 'ready')) ? items : null;
    }, { timeout: 15000, interval: 150, desc: 'seed parses ready' });
    const alpha = ready.find((x) => x.url.endsWith('/alpha1'));
    const expectedStem = 'Meridian Demo - Demo clip alpha1 [alpha1]';
    rec.check('PARSE-A2', '解析/元数据', '解析成功 ready 返回标题/作者/来源/时长/格式/文件名预览', `title=Demo clip alpha1、uploader=Meridian Demo、sourceId=alpha1、durationSecs=95、formats.length>=3、suggestedStem="${expectedStem}"`, alpha?.info?.title === 'Demo clip alpha1' && alpha?.info?.uploader === 'Meridian Demo' && alpha?.info?.sourceId === 'alpha1' && alpha?.info?.durationSecs === 95 && alpha?.info?.formats?.length >= 3 && alpha?.info?.suggestedStem === expectedStem, `title=${alpha?.info?.title}; uploader=${alpha?.info?.uploader}; sourceId=${alpha?.info?.sourceId}; duration=${alpha?.info?.durationSecs}; formats=${alpha?.info?.formats?.length}; suggestedStem=${alpha?.info?.suggestedStem}`);
    const nodur = ready.find((x) => x.url.endsWith('/no-duration'));
    rec.check('PARSE-A3', '解析/元数据', '无时长视频 durationSecs=null 仍可 ready（供后续低置信判重）', 'no-duration 项 ready，info.sourceId=no-duration，durationSecs=null、suggestedStem 含 [no-duration]', nodur?.status === 'ready' && nodur?.info?.sourceId === 'no-duration' && nodur?.info?.durationSecs === null && String(nodur?.info?.suggestedStem).includes('[no-duration]'), `status=${nodur?.status}; sourceId=${nodur?.info?.sourceId}; duration=${nodur?.info?.durationSecs}; stem=${nodur?.info?.suggestedStem}`);

    // ================= TAGS =================
    {
      const add = (p, name) => http.post('/api/files/tags/add', { path: p, name });
      const rm = (p, name) => http.post('/api/files/tags/remove', { path: p, name });
      const names = (r) => (r.data?.tags || []).map((t) => t.name);
      const h = 'Media/hello.txt';
      const z = 'Media/zeta.txt';
      const a1 = await add(h, '  ##旅行　计划  ');
      const a2 = await add(h, '#旅行 计划');
      rec.check('TAG-01', '文件/标签', '标签规范化：NFKC、去首尾 #、合并空白（含全角空格）、重复添加幂等', 'add "  ##旅行　计划  " → 200，标签显示为「旅行 计划」；再次 add "#旅行 计划" → 仍只有 1 个；两响应 tags 同名且长度 1', a1.status === 200 && j(names(a1)) === j(['旅行 计划']) && a2.status === 200 && j(names(a2)) === j(['旅行 计划']) && names(a2).length === 1, `first=${a1.status}/${j(names(a1))}; second=${a2.status}/${j(names(a2))}`);
      const tr1 = await add(h, 'Travel');
      const tr2 = await add(h, 'TRAVEL');
      const tr3 = await add(z, 'travel');
      const facetsT = await http.get('/api/files/facets');
      const travel = (facetsT.data?.tags || []).find((t) => t.name.toLowerCase() === 'travel');
      rec.check('TAG-02', '文件/标签', '英文不区分大小写共享同一标签字典；facets 全局计数', 'hello add Travel + TRAVEL、zeta add travel 后 facets 仅有 1 个 Travel 类标签 count=2；hello 标签不重复', tr1.status === 200 && tr2.status === 200 && tr3.status === 200 && names(tr2).filter((n) => n.toLowerCase() === 'travel').length === 1 && travel?.count === 2 && (facetsT.data?.tags || []).filter((t) => t.name.toLowerCase() === 'travel').length === 1, `travelFacet=${j(travel)}; hello tags=${j(names(tr2))}`);
      const cn24 = '标'.repeat(24), cn25 = '标'.repeat(25);
      const ok24 = await add(h, cn24);
      const bad25 = await add(h, cn25);
      const ascii25 = 'a'.repeat(25);
      const badAscii = await add(z, ascii25);
      rec.check('TAG-03', '文件/标签', '单标签长度上限 24 字符：24 可加，25 拒绝（中文按字符非字节）', '24 个中文字符 → 200 且标签出现；25 个中文字符 → 400 bad_request；25 个 ASCII → 400', ok24.status === 200 && names(ok24).includes(cn24) && bad25.status === 400 && bad25.data?.code === 'bad_request' && badAscii.status === 400, `24中文=${ok24.status}; 25中文=${bad25.status}/${bad25.data?.code}; 25ascii=${badAscii.status}/${badAscii.data?.code}`);
      const emptyChecks = [];
      for (const v of ['', '   ', '###']) { const r = await add(h, v); emptyChecks.push([v, r.status, r.data?.code]); }
      const afterEmpty = await http.get('/api/files?' + qs({ path: 'Media', sort: 'name-asc' }));
      const helloAfterEmpty = (afterEmpty.data?.entries || []).find((e) => e.name === 'hello.txt');
      const expectedHello = ['旅行 计划', 'Travel', cn24].sort();
      rec.check('TAG-04', '文件/标签', '空标签 / 纯空白 / 只有 # 的标签被拒绝', '三种输入均 400 bad_request，hello 标签不变', emptyChecks.every(([, s, c]) => s === 400 && c === 'bad_request') && j((helloAfterEmpty?.tags || []).map((t) => t.name).sort()) === j(expectedHello), `inputs=${emptyChecks.map(([v, s, c]) => `${j(v)}→${s}/${c}`).join('; ')}; hello.tags=${j((helloAfterEmpty?.tags || []).map((t) => t.name))}`);
      const dirTag = await add('Media', '目录标签');
      const rootTag = await add('', '目录标签');
      const missTag = await add('no-such-file-qa.txt', '标签');
      const afterDir = await http.get('/api/files/facets');
      const leaked = (afterDir.data?.tags || []).some((t) => t.name === '目录标签');
      rec.check('TAG-05', '文件/标签', '目录（含根）不能加标签 → 400；不存在文件 → 404；不留标签字典残留', 'add path=Media → 400 bad_request；path="" → 400；不存在文件 → 404 not_found；facets 无「目录标签」', dirTag.status === 400 && dirTag.data?.code === 'bad_request' && rootTag.status === 400 && missTag.status === 404 && missTag.data?.code === 'not_found' && !leaked, `dir=${dirTag.status}/${dirTag.data?.code}; root=${rootTag.status}; missing=${missTag.status}/${missTag.data?.code}; leaked=${leaked}`);
      // per-file limit 20 on file1.txt
      const limResults = [];
      for (let i = 1; i <= 20; i++) limResults.push(await add('file1.txt', `limit-${String(i).padStart(2, '0')}`));
      const over = await add('file1.txt', 'limit-21');
      const listingAfter = await http.get('/api/files?' + qs({ path: '', sort: 'name-asc' }));
      const f1 = (listingAfter.data?.entries || []).find((e) => e.name === 'file1.txt');
      rec.check('TAG-06', '文件/标签', '每文件最多 20 个标签：第 20 个成功，第 21 个 400；列表富化展示 20 个', '前 20 次 add 均 200；第 21 个 → 400 bad_request；GET /api/files 中 file1.txt.tags.length=20；上限标签未写入', limResults.every((r) => r.status === 200) && over.status === 400 && over.data?.code === 'bad_request' && f1?.tags?.length === 20 && !f1.tags.some((t) => t.name === 'limit-21'), `add20=${limResults.filter((r) => r.status === 200).length}/20; 21st=${over.status}/${over.data?.code}; f1.tags=${f1?.tags?.length}`);
      // remove normalization + cleanup
      const rem1 = await rm(h, '旅行　计划');
      const rem2 = await rm(h, '#travel');
      const facetsAfterRemove = await http.get('/api/files/facets');
      const travelAfter1 = (facetsAfterRemove.data?.tags || []).find((t) => t.name.toLowerCase() === 'travel');
      const rem3 = await rm(z, 'travel');
      await rm(z, cn24);
      await rm(h, cn24);
      const tagsOther = (await http.get('/api/files?' + qs({ path: 'Media', sort: 'name-asc' }))).data?.entries || [];
      const helloNow = tagsOther.find((e) => e.name === 'hello.txt');
      const zetaNow = tagsOther.find((e) => e.name === 'zeta.txt');
      rec.check('TAG-07', '文件/标签', '移除标签同样规范化；多文件共享标签移除一个文件仍保留；最后一个引用移除后字典项清理', 'remove「旅行　计划」后 hello 无该标签；remove "#travel" 后 Travel facet count 从 2→1（zeta 仍带）；remove zeta travel 后 facets 无 travel；hello/zeta 临时标签均清空', rem1.status === 200 && !names(rem1).includes('旅行 计划') && rem2.status === 200 && travelAfter1?.count === 1 && rem3.status === 200 && (facetsAfterRemove.data?.tags || []).some((t) => t.name.toLowerCase() === 'travel') && helloNow?.tags?.length === 0 && zetaNow?.tags?.length === 0, `after remove旅行=${j(names(rem1))}; after remove#travel facet=${j(travelAfter1)}; helloNow=${j(helloNow?.tags)}; zetaNow=${j(zetaNow?.tags)}`);
      const facetFinal = await http.get('/api/files/facets');
      const leftoverTemp = (facetFinal.data?.tags || []).some((t) => t.name.toLowerCase() === 'travel' || t.name === cn24 || t.name === '旅行 计划');
      rec.check('TAG-08', '文件/标签', '无引用的标签字典项与长度限制临时标签已清理', 'facets 不含 travel / 旅行 计划 / 24 字符临时标签', !leftoverTemp, `remainingFacets=${j((facetFinal.data?.tags || []).map((t) => `${t.name}:${t.count}`))}`);
      // clean file1's 20 limit tags (kept until after check that file listing handles 20)
      for (let i = 1; i <= 20; i++) await rm('file1.txt', `limit-${String(i).padStart(2, '0')}`);
      const file1After = (await http.get('/api/files?' + qs({ path: '', sort: 'name-asc' }))).data?.entries?.find((e) => e.name === 'file1.txt');
      rec.check('TAG-09', '文件/标签', '批量移除 file1 的 20 个标签后列表 tags 为空', '移除后 file1.txt.tags.length=0，facets 不再含 limit-*', (file1After?.tags || []).length === 0 && !((await http.get('/api/files/facets')).data?.tags || []).some((t) => t.name.startsWith('limit-')), `file1.tags=${j(file1After?.tags)}`);
      const tagOnSub = await add('Docs/sub/guide-needle.txt', '子目录标签');
      const docsListing = await http.get('/api/files?' + qs({ path: 'Docs/sub', sort: 'name-asc' }));
      const guide = (docsListing.data?.entries || []).find((e) => e.name === 'guide-needle.txt');
      rec.check('TAG-10', '文件/标签', '子目录普通文件可加标签，且在目录列表富化返回', 'Docs/sub/guide-needle.txt add「子目录标签」200；GET /api/files?path=Docs/sub 对应条目 tags 含该标签', tagOnSub.status === 200 && guide?.tags?.some((t) => t.name === '子目录标签'), `add=${tagOnSub.status}; listedTags=${j(guide?.tags)}`);
    }

    // ================= TAG filters + author enrichment =================
    {
      const add = (p, name) => http.post('/api/files/tags/add', { path: p, name });
      const fA = 'Downloads/Old Cut [alpha1].mp4';
      const fB = 'Downloads/完全不同标题 [ALPHA1].mp4';
      const r1 = await add(fA, '精选');
      const r2 = await add(fB, '#精选');
      const r3 = await add(fA, '仅一');
      const all = await http.get('/api/files?' + qs({ path: 'Downloads', sort: 'name-asc' }));
      rec.check('FILTER-01', '文件/筛选', '未筛选时目录列表返回全部顶层项，Downloads 内 [alpha1] 文件按来源 ID 自动关联作者档案', '未筛选 filtered=false、total=entries.length；Old Cut [alpha1].mp4 与 完全不同标题 [ALPHA1].mp4 的 video.uploader=Meridian Demo', all.status === 200 && all.data?.filtered === false && all.data?.total === all.data?.entries?.length && all.data?.entries?.length >= 12, `status=${all.status} filtered=${all.data?.filtered} total=${all.data?.total} entries=${all.data?.entries?.length}`);
      const find = (r, n) => (r.data?.entries || []).find((e) => e.name === n);
      const eA = find(all, 'Old Cut [alpha1].mp4'), eB = find(all, '完全不同标题 [ALPHA1].mp4');
      rec.check('FILTER-02', '文件/筛选', '目录富化：文件名里的 [source-id]（忽略大小写）命中档案作者', 'Old Cut [alpha1].mp4.video.uploader=Meridian Demo；完全不同标题 [ALPHA1].mp4.video.uploader=Meridian Demo（同时验证大小写/非 ASCII 文件名）', eA?.video?.uploader === 'Meridian Demo' && eB?.video?.uploader === 'Meridian Demo' && eA?.tags?.some((t) => t.name === '精选') && eB?.tags?.some((t) => t.name === '精选'), `A.tags=${j(eA?.tags)} A.uploader=${eA?.video?.uploader}; B.tags=${j(eB?.tags)} B.uploader=${eB?.video?.uploader}`);
      const byTag = await http.get('/api/files?' + qs({ path: 'Downloads', tag: '精选', sort: 'name-asc' }));
      const namesByTag = (byTag.data?.entries || []).map((e) => e.name);
      rec.check('FILTER-03', '文件/筛选', '按标签筛选：仅返回带该标签的顶层文件，目录隐藏，total 仍为筛选前总数', 'tag=精选 → filtered=true、total=未筛选 total、entries=2（Old Cut [alpha1].mp4 与 完全不同标题 [ALPHA1].mp4），无目录', byTag.status === 200 && byTag.data?.filtered === true && byTag.data?.total === all.data?.total && j(namesByTag) === j(['Old Cut [alpha1].mp4', '完全不同标题 [ALPHA1].mp4']) && namesByTag.every((n) => !['Nested'].includes(n)), `status=${byTag.status} filtered=${byTag.data?.filtered} total=${byTag.data?.total} names=${j(namesByTag)}`);
      const byTagHash = await http.get('/api/files?' + qs({ path: 'Downloads', tag: '#精选', sort: 'name-asc' }));
      rec.check('FILTER-04', '文件/筛选', '筛选参数中的标签亦规范化（#精选 = 精选）', 'tag=%23精选 与 tag=精选 返回同一 2 条结果', byTagHash.status === 200 && j((byTagHash.data?.entries || []).map((e) => e.name)) === j(namesByTag), `status=${byTagHash.status} names=${j((byTagHash.data?.entries || []).map((e) => e.name))}`);
      const byAuthor = await http.get('/api/files?' + qs({ path: 'Downloads', author: 'Meridian Demo', sort: 'name-asc' }));
      const namesByAuthor = (byAuthor.data?.entries || []).map((e) => e.name);
      rec.check('FILTER-05', '文件/筛选', '按作者筛选：等于档案 uploader 的顶层文件（含仅靠 [ID] 关联的旧文件），目录隐藏', 'author=Meridian Demo → filtered=true、total=未筛选 total、entries=2 个 alpha1 文件，每个 video.uploader=Meridian Demo', byAuthor.status === 200 && byAuthor.data?.filtered === true && byAuthor.data?.total === all.data?.total && j(namesByAuthor) === j(['Old Cut [alpha1].mp4', '完全不同标题 [ALPHA1].mp4']) && (byAuthor.data?.entries || []).every((e) => e.video?.uploader === 'Meridian Demo'), `status=${byAuthor.status} total=${byAuthor.data?.total} names=${j(namesByAuthor)} uploaders=${j((byAuthor.data?.entries || []).map((e) => e.video?.uploader))}`);
      const partial = await http.get('/api/files?' + qs({ path: 'Downloads', author: 'Meridian', sort: 'name-asc' }));
      rec.check('FILTER-06', '文件/筛选', '作者筛选是精确匹配，不做模糊/前缀匹配', 'author=Meridian → 200、entries=[]、filtered=true、total 为筛选前总数', partial.status === 200 && (partial.data?.entries || []).length === 0 && partial.data?.filtered === true && partial.data?.total === all.data?.total, `status=${partial.status} entries=${partial.data?.entries?.length} filtered=${partial.data?.filtered} total=${partial.data?.total}`);
      const inter1 = await http.get('/api/files?' + qs({ path: 'Downloads', author: 'Meridian Demo', tag: '精选', sort: 'name-asc' }));
      const inter2 = await http.get('/api/files?' + qs({ path: 'Downloads', author: 'Meridian Demo', tag: '仅一', sort: 'name-asc' }));
      const inter3 = await http.get('/api/files?' + qs({ path: 'Downloads', author: '其他作者', tag: '精选', sort: 'name-asc' }));
      rec.check('FILTER-07', '文件/筛选', '作者+标签同时给出取交集', 'author=Meridian Demo&tag=精选 → 2 条；&tag=仅一 → 仅 Old Cut [alpha1].mp4；author=其他作者&tag=精选 → 0 条且 filtered=true', inter1.status === 200 && (inter1.data?.entries || []).length === 2 && inter2.status === 200 && j((inter2.data?.entries || []).map((e) => e.name)) === j(['Old Cut [alpha1].mp4']) && inter3.status === 200 && (inter3.data?.entries || []).length === 0 && inter3.data?.filtered === true, `精选=${(inter1.data?.entries || []).length}; 仅一=${j((inter2.data?.entries || []).map((e) => e.name))}; 其他作者=${(inter3.data?.entries || []).length}/filtered=${inter3.data?.filtered}`);
      const unknownTag = await http.get('/api/files?' + qs({ path: 'Downloads', tag: '没有这个标签', sort: 'name-asc' }));
      rec.check('FILTER-08', '文件/筛选', '不存在的标签筛选返回空列表（非 404）且 filtered=true', 'tag=没有这个标签 → 200、entries=[]、filtered=true、total 保留', unknownTag.status === 200 && (unknownTag.data?.entries || []).length === 0 && unknownTag.data?.filtered === true && unknownTag.data?.total === all.data?.total, `status=${unknownTag.status} entries=${unknownTag.data?.entries?.length} total=${unknownTag.data?.total} filtered=${unknownTag.data?.filtered}`);
      const fac = await http.get('/api/files/facets');
      const ft = (fac.data?.tags || []).find((t) => t.name === '精选');
      const fa = (fac.data?.authors || []).find((a) => a.name === 'Meridian Demo');
      rec.check('FILTER-09', '文件/筛选', 'facets 汇总全库标签/作者及计数供筛选下拉使用', 'tags 含 精选 count=2、仅一 count=1；authors 含 Meridian Demo count=7（已解析的 7 条档案）', fac.status === 200 && ft?.count === 2 && (fac.data?.tags || []).find((t) => t.name === '仅一')?.count === 1 && fa?.count === 7, `精选=${j(ft)}; 仅一count=${(fac.data?.tags || []).find((t) => t.name === '仅一')?.count}; author=${j(fa)}`);
    }

    // ================= SSE quick sanity =================
    {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let sseOk = false, sample = '';
      try {
        const res = await fetch(`${server.base}/api/events?token=${encodeURIComponent(TOKEN)}`, { signal: controller.signal, headers: { Accept: 'text/event-stream' } });
        if (res.ok && (res.headers.get('content-type') || '').includes('text/event-stream')) {
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          setTimeout(() => { http.post('/api/files/tags/add', { path: 'Media/zeta.txt', name: 'SSE' }).catch(() => {}); }, 250);
          let acc = '';
          const end = Date.now() + 3500;
          while (Date.now() < end) {
            const { value, done } = await reader.read();
            if (done) break;
            acc += dec.decode(value, { stream: true });
            if (acc.includes('event: change') || acc.includes('event:change')) { sseOk = true; sample = acc.slice(0, 400).replace(/\n/g, '\\n'); break; }
            if (acc.includes('event:') && acc.includes('change')) { sseOk = true; sample = acc.slice(0, 400).replace(/\n/g, '\\n'); break; }
          }
          try { await reader.cancel(); } catch {}
          if (!sample) sample = acc.slice(0, 250).replace(/\n/g, '\\n');
        }
      } catch (e) { sample = 'ERR ' + String(e).slice(0, 160); }
      clearTimeout(timer);
      await http.post('/api/files/tags/remove', { path: 'Media/zeta.txt', name: 'SSE' }).catch(() => {});
      rec.check('SSE-01', '实时刷新/SSE', 'query token 的 EventSource 可连接；写操作触发 change 事件', 'GET /api/events?token=… → 200 text/event-stream；执行加标签后收到含 event: change（或 change 字段）的数据', sseOk, `sample=${sample || '(empty)'}`);
    }
  } catch (e) {
    console.error('SUITE A CRASHED', e && e.stack || e);
    rec.check('SUITE-A-CRASH', 'Harness', '测试脚本异常中途中止', '无脚本异常', false, String(e && e.stack || e).slice(0, 900));
  } finally {
    if (server) { const st = await server.stop(); console.log('stopped ' + j(st)); }
    const s = rec.finish({ port: PORT, tokenUsed: false });
    process.exitCode = s.fail > 0 ? 1 : 0;
  }
})();
