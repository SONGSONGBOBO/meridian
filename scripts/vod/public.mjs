// Explicit online acceptance only. Normal tests use isolated local sources.
// The receipt contains no host/CDN URLs, request headers or playback grants.
import { isolated, save, evidence } from './fixtures.mjs';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

const { values: opt } = parseArgs({
  options: {
    server: { type: 'string' },
    chromium: { type: 'string' },
    playwright: { type: 'string' },
    all: { type: 'boolean' },
    browser: { type: 'boolean' },
    season: { type: 'boolean' },
    uninterrupted: { type: 'boolean' },
    automatic: { type: 'boolean' },
    only: { type: 'string' },
    report: { type: 'string' },
    refresh: { type: 'boolean' },
  },
});
assert.ok(opt.server);
const label = opt.report || (opt.browser ? 'catalogue-player' : 'catalogue-network');
assert.match(label, /^[a-z0-9-]+$/);
const report = { when: new Date().toISOString(), passed: false, collections: [], playback: [] };
const abbreviated = (e) =>
  String(e.message)
    .replace(/https?:\/\/\S+|[a-zA-Z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 142);
await isolated(opt.server, async ({ server, catalog, token, env }) => {
  const initial = await catalog();
  const headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    'x-meridian-workspace': initial.workspaceId,
  };
  const post = async (path, obj) => {
    const r = await fetch(server() + '/api/vod/' + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(obj),
      signal: AbortSignal.timeout(55000),
    });
    const payload = await r.json();
    if (!r.ok) throw Error(r.status + ' ' + payload.message);
    return payload;
  };
  const retry = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (/429|频繁|权限/.test(e.message)) throw e;
      await wait(1800);
      return await fn();
    }
  };
  const selected = initial.collections.filter((s) => !opt.only || opt.only.split(',').includes(s.id));
  assert.ok(selected.length);
  try {
    for (const source of selected) {
      const receipt = { id: source.id, count: 0, checked: [], failures: [] };
      report.collections.push(receipt);
      const start = performance.now();
      try {
        let s = await retry(() =>
          post('sources', {
            config: { name: source.name, kind: 'subscription', url: source.url, hosts: source.hosts },
          }),
        );
        receipt.count = s.count;
        receipt.ms = Math.round(performance.now() - start);
        if (opt.refresh) {
          await post('sources/' + s.id + '/refresh', { version: s.version });
          s = (await catalog()).sources.find((row) => row.id === s.id);
          receipt.refreshed = true;
        }
        const result = await post('search', {
          sourceId: s.id,
          version: s.version,
          keyword: '',
          page: 1,
        });
        assert.equal(result.hits.length, s.count);
        assert.ok(result.hits.length > 0);
        assert.doesNotMatch(JSON.stringify(result), /:\/\/|[?&]token=/i);
        console.log('Saved', source.id, s.count, receipt.ms);
        if (opt.browser) continue;
        for (const hit of result.hits) {
          const b = await post('open', { items: [{ batch: result.batch, index: hit.index }] });
          if (source.id === 'serial') assert.equal(b.episodes.length, 10);
          assert.doesNotMatch(JSON.stringify(b), /:\/\/|[?&]token=/i);
          const shouldCheck =
            opt.all ||
            source.id === 'serial' ||
            source.id === 'shanghai' ||
            hit.index === 0 ||
            hit.title === '疯狂猫求爱记';
          if (!shouldCheck) continue;
          for (const [index, item] of b.episodes.entries()) {
            const begin = performance.now();
            try {
              if (!item.lines) throw Error('missing');
              const response = await retry(() => post('probe', { id: b.id, index, line: 0 }));
              const sample = {
                title: hit.title,
                number: item.number,
                format: response.engine,
                seconds: response.duration,
                audio: response.audio,
                width: response.width,
                height: response.height,
                line: response.line,
                attempts: response.attempts,
                ms: Math.round(performance.now() - begin),
              };
              receipt.checked.push(sample);
              console.log(
                source.id,
                hit.title,
                index + 1,
                response.engine,
                response.duration,
                sample.ms,
              );
            } catch (e) {
              receipt.failures.push({ title: hit.title, number: item.number, message: abbreviated(e) });
              console.log('FAILED', source.id, hit.title, index + 1, abbreviated(e));
            }
            await save(label + '.json', report);
            await wait(480);
          }
        }
      } catch (e) {
        receipt.failures.push({ message: abbreviated(e) });
        console.log('Source error', source.id, abbreviated(e));
      } finally {
        await save(label + '.json', report);
      }
    }
    if (opt.browser) {
      const { chromium } = createRequire(import.meta.url)(
        opt.playwright ? resolve(opt.playwright) : 'playwright',
      );
      const instance = await chromium.launch({
        headless: true,
        env,
        executablePath: opt.chromium,
        args: ['--disable-background-networking', '--disable-component-update', '--mute-audio'],
      });
      try {
        const page = await instance.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 945 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.name));
        await page.route('**/*', (route) => {
          const req = route.request();
          const u = new URL(req.url());
          if (u.protocol === 'blob:') return route.continue();
          if (u.origin !== server()) {
            errors.push('external request');
            return route.abort();
          }
          if (
            u.pathname.includes('/stream/') &&
            (u.search || req.headers().cookie || req.headers().authorization)
          )
            errors.push('credential on media');
          return route.continue();
        });
        await page.addInitScript((t) => localStorage.setItem('meridian.access_token', t), token);
        page.setDefaultTimeout(18000);
        await page.goto(server() + '/videos/online');
        const btn = (name) => page.getByRole('button', { name, exact: true });
        const shot = (s) => page.screenshot({ path: join(evidence, label + '-' + s + '.png') });
        const cases = opt.season
          ? Array.from({ length: 10 }, (_, i) => ['serial', '吸血鬼', i + 1, 0])
          : opt.uninterrupted
            ? [['shanghai', '劳工之爱情', 1, 0]]
            : [
                ['shanghai', '雪中孤雏', 1, 1100],
                ['shanghai', '劳工之爱情', 1, 351],
                ['serial', '吸血鬼', 1, 106],
                ['serial', '吸血鬼', 10, 1800],
                ['animation', '疯狂猫求爱记', 1, 70, 'HLS'],
                ['train', '火车大劫案', 1, 180, 'MP4'],
                ['comedies', '新婚夫妇', 1, 390],
                ['documentary', '爱迪生的一天', 1, 520],
              ];
        for (const [cid, title, n, seek, line] of cases) {
          const source = selected.find((p) => p.id === cid);
          if (!source) continue;
          const observation = { source: cid, title, episode: n, passed: false };
          report.playback.push(observation);
          try {
            await page.getByRole('textbox', { name: '搜索在线影视' }).fill(title);
            await btn('搜索').click();
            await btn('停止').waitFor({ state: 'hidden' });
            await page
              .getByRole('button', { name: new RegExp('^查看 ' + title + '，') })
              .first()
              .click();
            if (title === '劳工之爱情') await btn('打开选中项').click();
            if (cid === 'serial')
              await page
                .locator('.cinema-episode-grid button')
                .nth(n - 1)
                .click();
            if (line && !opt.automatic)
              await page.locator('.cinema-lines button').filter({ hasText: line }).first().click();
            let control = page.getByRole('button', { name: /^(播放|播放第 \d+ 集|从头播放)$/ }).first();
            const begin = Date.now();
            await control.click();
            await page.waitForFunction(
              () => {
                const v = document.querySelector('video');
                return (
                  v?.videoWidth &&
                  v.currentTime > 0.5 &&
                  !v.paused &&
                  v.getVideoPlaybackQuality().totalVideoFrames > 1
                );
              },
              null,
              { timeout: 52000 },
            );
            observation.startMs = Date.now() - begin;
            observation.choice = opt.automatic || !line ? 'auto' : line;
            const video = page.locator('video').first();
            observation.engine = await page
              .locator('.watch-heading p')
              .innerText()
              .catch(() => '');
            if (opt.uninterrupted) {
              observation.checkpoints = [];
              const began = Date.now();
              let prior = 0;
              while (true) {
                const step = await video.evaluate((v) => ({
                  time: v.currentTime,
                  seconds: v.duration,
                  frames: v.getVideoPlaybackQuality().totalVideoFrames,
                  ended: v.ended,
                  seeking: v.seeking,
                  paused: v.paused,
                  rate: v.playbackRate,
                }));
                assert.equal(step.rate, 1);
                if (step.ended) {
                  assert.ok(Math.abs(step.time - step.seconds) < 1 && step.seconds > 1300);
                  observation.ended = true;
                  observation.elapsedMs = Date.now() - began;
                  observation.seconds = step.seconds;
                  observation.frames = step.frames;
                  assert.ok(step.frames > 20000);
                  break;
                }
                assert.ok(
                  step.time + 0.5 >= prior && step.time <= prior + 38 && Date.now() - began < 1700000,
                );
                observation.checkpoints.push({ ...step, elapsedMs: Date.now() - began });
                prior = step.time;
                await save(label + '.json', report);
                await page.waitForTimeout(30000);
              }
              observation.passed = true;
              continue;
            }
            const duration = await video.evaluate((v) => v.duration);
            observation.points = [];
            for (const point of opt.season
              ? [Math.floor(duration * 0.5), Math.floor(duration - 15)]
              : [seek]) {
              await video.evaluate((v, time) => {
                v.currentTime = time;
              }, point);
              await page.waitForFunction(
                (t) => {
                  const v = document.querySelector('video');
                  return (
                    v && !v.seeking && !v.paused && v.currentTime > t + 0.33 && v.currentTime < t + 10
                  );
                },
                point,
                { timeout: 42000 },
              );
              observation.points.push(
                await video.evaluate((v) => ({
                  at: v.currentTime,
                  frames: v.getVideoPlaybackQuality().totalVideoFrames,
                  width: v.videoWidth,
                  height: v.videoHeight,
                })),
              );
            }
            observation.finalEngine = await page.locator('.watch-heading p').innerText();
            observation.totalMs = Date.now() - begin;
            Object.assign(
              observation,
              await video.evaluate((v) => ({
                width: v.videoWidth,
                height: v.videoHeight,
                seconds: v.duration,
                frames: v.getVideoPlaybackQuality().totalVideoFrames,
                seekTime: v.currentTime,
              })),
            );
            await shot(cid + '-' + n);
            await btn('返回').click();
            await btn('返回结果').waitFor();
            await btn('返回结果').click();
            observation.passed = true;
          } catch (e) {
            observation.error = abbreviated(e);
            await shot(cid + '-' + n + '-issue').catch(() => {});
            await page.goto(server() + '/videos/online');
          }
          console.log('Playback', observation);
          await save(label + '.json', report);
        }
        assert.ok(report.playback.length > 0);
        assert.deepEqual(errors, []);
      } finally {
        await instance.close();
      }
    }
    report.passed =
      report.collections.every((c) => c.count > 0 && !c.failures.length) &&
      report.playback.every((p) => p.passed);
    assert.ok(report.passed, 'Check catalogue receipt');
  } finally {
    await save(label + '.json', report);
  }
});
