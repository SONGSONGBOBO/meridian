// Disposable, controlled programmes, two CMS formats and a read-only
// subscriber. No web searches, third-party media, installed DB or credentials.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { samples } from '../vod-lab/samples.mjs';

export const work = resolve(import.meta.dirname, '../../.scratch/vod-std');
export const evidence = join(work, 'evidence');
export async function isolated(server, fn) {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'meridian-films-'));
  const token = randomUUID();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(MERIDIAN_|WEBVIEW2_)/i.test(k)),
  );
  Object.assign(env, { MERIDIAN_TOKEN: token, MERIDIAN_DISABLE_LEGACY_IMPORT: '1' });
  const controls = { down: false, failSubscription: false, queries: [], leaks: [], delayed: 0 };
  const provider = createServer(async (req, res) => {
    try {
      if (
        req.headers.authorization ||
        req.headers.cookie ||
        req.headers['x-meridian-workspace'] ||
        req.headers['x-meridian-token'] ||
        req.url.includes(token)
      )
        controls.leaks.push('request with local credentials');
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname.slice(1);
      const send = (body, format = 'application/json') => {
        res.setHeader('Content-Type', format);
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const film = {
        vod_id: '1234567890123456789',
        vod_name: '山海来信',
        vod_year: '2027',
        vod_total: 4,
        type_name: '短剧',
        vod_area: '中国',
        vod_lang: '国语',
        vod_actor: '示例演员',
        vod_content: '<p>两份互补的片单，测试多线路、缺集与续播。</p>',
        vod_remarks: '更新至第 4 集',
        vod_play_url: '第1集$/intro.mp4?session=fixture_secret#第3集$/broken.mp4',
      };
      if (path === 'subscribe') {
        if (controls.failSubscription) {
          res.writeHead(503).end();
          return;
        }
        send({
          list: [
            {
              vod_name: '晨昏之间',
              type_name: '纪录片',
              vod_year: '2026',
              vod_play_url: '正片$/intro.mp4?session=fixture_secret',
            },
          ],
        });
        return;
      }
      if (['a', 'b', 'c'].includes(path)) {
        const q = url.searchParams;
        controls.queries.push({
          origin: path,
          keyword: q.get('wd'),
          page: q.get('pg'),
          detail: !!q.get('ids'),
        });
        if (path === 'c' && controls.down) {
          res.writeHead(503).end();
          return;
        }
        if (path === 'b' && controls.delayed) await wait(controls.delayed);
        if (path === 'b') {
          send(
            '<?xml version="1.0"?><rss version="5.1"><list pagecount="1" recordcount="1"><video><id>5</id><name><![CDATA[山海来信]]></name><lang>国语</lang><area>中国</area><year>2027</year><total>4</total><type>短剧</type><dl><dd flag="备用"><![CDATA[第4集$/master.m3u8#第3集$/intro.mp4?session=fixture_secret]]></dd></dl></video></list></rss>',
            'application/xml',
          );
          return;
        }
        if (path === 'c') {
          send({
            pagecount: 1,
            list: [
              {
                ...film,
                vod_id: '77',
                vod_year: '2025',
                vod_total: 1,
                vod_play_url: '第1集$/intro.mp4',
              },
            ],
          });
          return;
        }
        if (q.get('ids')) {
          send({ list: q.get('ids') === film.vod_id ? [film] : [] });
          return;
        }
        if (q.get('pg') === '2') {
          send({
            pagecount: 2,
            list: [
              {
                ...film,
                vod_id: '78',
                vod_name: '山海来信 番外',
                vod_total: 1,
                vod_play_url: '正片$/intro.mp4',
              },
            ],
          });
          return;
        }
        send({ pagecount: 2, total: 2, list: [{ ...film, vod_play_url: undefined }] });
        return;
      }
      if (!/^(intro\.mp4|main\.m3u8|master\.m3u8|clip\d\d\.ts)$/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const raw = await readFile(join(dir, 'media', path));
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0);
      const end = Math.min(Number(range?.[2] || raw.length - 1), raw.length - 1);
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + raw.length }).end();
        return;
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader(
        'Content-Type',
        path.endsWith('ts')
          ? 'video/mp2t'
          : path.endsWith('m3u8')
            ? 'application/vnd.apple.mpegurl'
            : 'video/mp4',
      );
      if (range) {
        res.statusCode = 206;
        res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + raw.length);
      }
      res.end(raw.subarray(start, end + 1));
    } catch {
      res.writeHead(500).end();
    }
  });
  let child;
  let base = '';
  async function stop() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit').catch(() => {});
      child.kill();
      await Promise.race([exit, wait(4000, undefined, { ref: false })]);
    }
  }
  async function start() {
    await stop();
    child = spawn(
      resolve(server),
      [
        '--root',
        join(dir, 'share'),
        '--data-dir',
        join(dir, 'db'),
        '--host',
        '127.0.0.1',
        '--port',
        '0',
      ],
      { env, cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let startup = '',
      error;
    child.on('error', (e) => {
      error = e;
    });
    child.stdout.on('data', (chunk) => {
      startup = (startup + chunk).slice(-4096);
    });
    child.stderr.on('data', () => {});
    for (let i = 0; i < 200 && !startup.match(/http:\/\/127\.0\.0\.1:\d+/); i++) {
      if (error) throw error;
      assert.equal(child.exitCode, null, 'server exited before ready');
      await wait(100);
    }
    base = startup.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(base, 'no loopback listener');
    return base;
  }
  try {
    await mkdir(evidence, { recursive: true });
    samples(join(dir, 'media'));
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const origin = 'http://127.0.0.1:' + provider.address().port;
    if (server) await start();
    const catalog = async () =>
      await (
        await fetch(base + '/api/vod/sources', { headers: { authorization: 'Bearer ' + token } })
      ).json();
    const add = async (config, text) => {
      const initial = await catalog();
      const r = await fetch(base + '/api/vod/sources', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'x-meridian-workspace': initial.workspaceId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ config, text }),
      });
      assert.ok(r.ok, 'could not add fixture source ' + r.status);
      return r.json();
    };
    await fn({ token, catalog, add, server: () => base, restart: start, origin, controls, env, dir });
    assert.deepEqual(controls.leaks, []);
  } finally {
    await stop();
    provider.closeAllConnections();
    provider.close();
    const real = await realpath(dir);
    if (dirname(real) === root && real === dir && basename(real).startsWith('meridian-films-')) {
      await rm(real, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 });
    }
  }
}
export const save = (name, data) =>
  writeFile(join(evidence, name), JSON.stringify(data, null, 2) + '\n');
