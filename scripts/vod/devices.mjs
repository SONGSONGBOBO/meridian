// Run with a disposable vod_devices Rust example. Device keys remain inside
// private pipes / test-process environments. Never use installed profiles.
import { isolated, save, evidence } from './fixtures.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
const { values: opt } = parseArgs({
  options: {
    example: { type: 'string' },
    playwright: { type: 'string' },
    chromium: { type: 'string' },
    gradle: { type: 'string' },
  },
});
assert.ok(opt.example);
const { chromium } = createRequire(import.meta.url)(
  opt.playwright ? resolve(opt.playwright) : 'playwright',
);
const report = { when: new Date().toISOString(), passed: false };
await isolated(null, async ({ dir, env, origin, controls }) => {
  const app = spawn(resolve(opt.example), [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    cwd: dir,
    env: { ...env, MERIDIAN_VOD_DISPOSABLE: '1', TMP: dir, TEMP: dir },
  });
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  let browser;
  try {
    const first = await lines.next();
    assert.ok(first.value, 'no device test listener');
    const runtime = JSON.parse(first.value);
    const { local, remote, admin, phone, phoneId, tv, tvId, other } = runtime;
    for (const base of [local, remote]) assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const call = async (base, auth, path, body, code = 200) => {
      const r = await fetch(base + '/api/vod/' + path, {
        headers: {
          authorization: 'Bearer ' + auth,
          'content-type': 'application/json',
          ...(body ? { 'x-meridian-workspace': workspace } : {}),
        },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, code, path);
      return r.json();
    };
    const directory = await call(local, admin, 'sources');
    const workspace = directory.workspaceId;
    const spec = {
      kind: 'inline',
      name: '两个终端',
      lan: true,
      url: origin,
      share: 'selected',
      devices: [phoneId, tvId],
    };
    const content = {
      id: 'ocean',
      title: '海风',
      total: 4,
      year: 2026,
      category: '国产剧',
      episodes: [
        { number: 1, url: '/intro.mp4' },
        {
          number: 3,
          lines: [
            { name: '备份前的失效项', url: '/missing.mp4' },
            { name: '本地校准', url: '/intro.mp4?session=fixture_secret' },
          ],
        },
        { number: 4, url: '/master.m3u8' },
      ],
    };
    await call(local, admin, 'sources', { config: spec, text: JSON.stringify(content) });
    await call(local, admin, 'sources', {
      config: { kind: 'inline', name: '个人作品' },
      text: '个人作品,https://example.org/hello.mp4',
    });
    const visible = await call(remote, phone, 'sources');
    assert.equal(visible.sources.length, 1);
    assert.equal(visible.admin, false);
    assert.equal((await call(remote, tv, 'sources')).sources.length, 1);
    assert.equal((await call(remote, other, 'sources')).sources.length, 0);
    assert.doesNotMatch(JSON.stringify(visible), /http:|https:|fixture_secret|个人作品/);
    await call(remote, phone, 'sources', { config: spec, text: JSON.stringify(content) }, 403);
    report.grants = true;
    browser = await chromium.launch({
      headless: true,
      env,
      executablePath: opt.chromium,
      args: ['--disable-background-networking', '--disable-component-update', '--mute-audio'],
    });
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    page.setDefaultTimeout(15000);
    const violations = [];
    page.on('pageerror', (e) => violations.push(e.name));
    await page.addInitScript((t) => localStorage.setItem('meridian.access_token', t), phone);
    await page.route('**/*', (r) => {
      const req = r.request(),
        url = new URL(req.url());
      if (url.protocol === 'blob:') return r.continue();
      if (url.origin !== remote) {
        violations.push('cross origin');
        return r.abort();
      }
      if (
        url.pathname.startsWith('/api/vod/stream/') &&
        (url.search ||
          req.headers().authorization ||
          req.headers().cookie ||
          req.headers()['x-meridian-workspace'])
      )
        violations.push('credential on media');
      return r.continue();
    });
    const b = (name) => page.getByRole('button', { name, exact: true });
    const shot = (name) => page.screenshot({ path: join(evidence, 'paired-' + name + '.png') });
    try {
      await page.goto(remote + '/videos/online');
      await b('查看 海风，两个终端').waitFor();
      assert.equal(await b('管理来源').count(), 0);
      assert.equal(await b('公开片库').count(), 0);
      await shot('mobile');
      await b('查看 海风，两个终端').tap();
      await b('返回结果').waitFor();
      await b('收藏').tap();
      await b('已收藏').waitFor();
      await page.locator('.cinema-episode-grid button').nth(2).tap();
      await b('播放第 3 集').tap();
      const active = async (n) => {
        await page.waitForFunction(
          (i) => {
            const v = document.querySelector('video');
            return (
              v &&
              document.querySelector('.watch-heading h1')?.textContent.includes('第 ' + i + ' 集') &&
              v.videoWidth === 640 &&
              v.currentTime > 0.35 &&
              v.getVideoPlaybackQuality().totalVideoFrames > 2
            );
          },
          n,
          { timeout: 27000 },
        );
        return page
          .locator('video')
          .first()
          .evaluate((v) => ({
            width: v.videoWidth,
            height: v.videoHeight,
            time: v.currentTime,
            frames: v.getVideoPlaybackQuality().totalVideoFrames,
            audio: v.webkitAudioDecodedByteCount || 0,
          }));
      };
      report.mp4 = await active(3);
      await shot('playing');
      await page
        .locator('video')
        .first()
        .evaluate((v) => {
          v.currentTime = 9.4;
        });
      report.hls = await active(4);
      await page
        .locator('video')
        .first()
        .evaluate((v) => {
          v.currentTime = 4.25;
        });
      await page.waitForFunction(() => document.querySelector('video').currentTime > 4.5);
      await b('返回').tap();
      await b('返回结果').waitFor();
      await shot('episodes');
      await b('返回结果').tap();
      await page.locator('.film-resume-list button').first().waitFor();
      const [s] = (await call(remote, phone, 'shelf')).items;
      assert.equal(s.favorite, true);
      assert.equal(s.following, false);
      assert.deepEqual(s.watched, [3]);
      assert.equal(s.position.index, 3);
      report.phoneHistoryIsolated =
        (await call(remote, tv, 'shelf')).items.length === 0 &&
        (await call(local, admin, 'shelf')).items.length === 0;
      assert.ok(report.phoneHistoryIsolated);
      assert.deepEqual(violations, []);
      assert.deepEqual(controls.leaks, []);
    } catch (e) {
      await shot('issue');
      console.log(
        'Phone screen',
        (await page.locator('body').innerText()).replace(/https?:\/\/\S+/g, '[origin]').slice(-395),
        violations,
      );
      throw e;
    } finally {
      await browser.close();
      browser = null;
    }
    if (opt.gradle) {
      assert.ok(process.env.VOD_ANDROID_OUT);
      const gradle = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "& $env:VOD_GRADLE -p apps/android-tv -I ([IO.Path]::GetFullPath('scripts/vod/android.gradle')) --project-cache-dir (Join-Path $env:VOD_ANDROID_OUT 'cache') --offline --no-daemon --max-workers=2 --console=plain :app:testDebugUnitTest --tests '*VodTest.pairedServerRoundtrip'; exit $LASTEXITCODE",
        ],
        {
          windowsHide: true,
          env: {
            ...process.env,
            VOD_GRADLE: resolve(opt.gradle),
            MERIDIAN_VOD_FIXTURE: remote,
            MERIDIAN_VOD_TV_KEY: tv,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const listen = (chunk) => {
        for (const s of String(chunk).split('\n'))
          if (
            /^\s*(?:BUILD |\d+ tests|VodTest >|.*Exception |.*Exception: |.*assertEquals|.*failed$)/.test(
              s,
            )
          )
            console.log(s.replaceAll(tv, '[hidden]').slice(0, 160));
      };
      gradle.stdout.on('data', listen);
      gradle.stderr.on('data', listen);
      const [result] = await once(gradle, 'exit');
      assert.equal(result, 0);
      const xml = await readFile(
        join(
          process.env.VOD_ANDROID_OUT,
          'app/test-results/testDebugUnitTest/TEST-dev.meridian.tv.VodTest.xml',
        ),
        'utf8',
      );
      assert.match(xml, /name="pairedServerRoundtrip"/);
      assert.match(xml, /skipped="0"/);
      const tvShelf = (await call(remote, tv, 'shelf')).items;
      assert.equal(tvShelf.length, 1);
      assert.equal(tvShelf[0].following, true);
      assert.equal(tvShelf[0].favorite, false);
      assert.equal((await call(remote, phone, 'shelf')).items[0].following, false);
      report.tvMedia3 = true;
      report.tvHistoryIsolated = true;
    }
    const src = visible.sources[0];
    const results = await call(remote, phone, 'search', {
      sourceId: src.id,
      version: src.version,
      keyword: '海风',
      page: 1,
    });
    const read = await call(remote, phone, 'open', { items: [{ batch: results.batch, index: 0 }] });
    const play = await call(remote, phone, 'play', { id: read.id, index: 0, line: 0 });
    const fetchBytes = async (base) => {
      const r = await fetch(base + play.url, { headers: { range: 'bytes=0-7' } });
      await r.body?.cancel();
      return r.status;
    };
    assert.equal(await fetchBytes(remote), 206);
    assert.equal(await fetchBytes(local), 404);
    app.stdin.write('revoke\n');
    assert.equal((await lines.next()).value, 'revoked');
    assert.equal(await fetchBytes(remote), 404);
    await call(remote, phone, 'sources', undefined, 401);
    report.stoppedOnRevoke = true;
    report.passed = true;
    console.log('PASS device isolation, playback and revocation', report);
  } finally {
    await save(opt.gradle ? 'devices.json' : 'phone.json', report);
    await browser?.close().catch(() => {});
    if (app.exitCode === null) {
      const closed = once(app, 'exit').catch(() => {});
      app.stdin.end('exit\n');
      await Promise.race([closed, wait(4500, undefined, { ref: false })]);
      if (app.exitCode === null) app.kill();
    }
  }
});
