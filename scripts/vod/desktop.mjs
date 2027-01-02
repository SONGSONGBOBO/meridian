// Native workbench regression in a fresh WebView2 profile. The binary under
// test owns its loopback server. No running Meridian listener is contacted.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdir, copyFile, readdir } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { buildIsolatedLaunchEnv } from '../check-windows-release.mjs';
import { isolated, evidence, save } from './fixtures.mjs';

if (process.platform !== 'win32' || !process.argv[2] || !process.argv[3])
  throw Error('Pass a Windows release binary and Playwright module path');
const binary = resolve(process.argv[2]);
const launcher = process.argv.includes('--launcher');
const examples = process.argv.includes('--examples');
const catalogue = process.argv.includes('--catalogue');
const { chromium } = createRequire(import.meta.url)(resolve(process.argv[3]));
await isolated(null, async ({ dir, origin, controls }) => {
  const dataDir = join(dir, 'private'),
    rootDir = join(dir, 'files'),
    profileDir = launcher ? join(dir, 'Meridian-Online', 'WebView2') : join(dir, 'wv2');
  await Promise.all([dataDir, rootDir, profileDir].map((p) => mkdir(p, { recursive: true })));
  const env = buildIsolatedLaunchEnv(process.env, {
    dataDir,
    rootDir,
    profileDir,
    startupLog: join(dir, 'boot.log'),
  });
  env.TMP = env.TEMP = dir;
  env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS =
    '--remote-debugging-address=127.0.0.1 --remote-debugging-port=0 --disable-background-networking --disable-component-update --no-first-run --mute-audio --autoplay-policy=no-user-gesture-required';
  const testDir = join(dir, '验证包 launcher');
  const cmd = '打开在线影视.cmd';
  if (launcher) {
    await mkdir(testDir);
    await copyFile(binary, join(testDir, 'meridian-desktop.exe'));
    await copyFile(join(dirname(binary), cmd), join(testDir, cmd));
    env.LOCALAPPDATA = dir;
  }
  const app = spawn(launcher ? process.env.ComSpec : binary, launcher ? ['/d', '/c', cmd] : [], {
    cwd: launcher ? testDir : dirname(binary),
    env,
    windowsHide: true,
    stdio: 'ignore',
  });
  let browser, page;
  const issues = [];
  const report = { passed: false, when: new Date().toISOString(), launcher, videos: [] };
  try {
    let port;
    for (let i = 0; i < 170 && !port; i++) {
      if (!launcher || app.exitCode !== 0)
        assert.equal(app.exitCode, null, 'desktop process ended unexpectedly');
      for (const name of [
        join(profileDir, 'EBWebView', 'DevToolsActivePort'),
        join(profileDir, 'DevToolsActivePort'),
      ]) {
        try {
          port = (await readFile(name, 'utf8')).split(/\r?\n/)[0];
        } catch {}
      }
      if (!port) await wait(160);
    }
    assert.ok(/^\d+$/.test(port || ''), 'no dedicated WebView2 session');
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 10000 });
    for (let i = 0; i < 80; i++) {
      page = browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => /^https?:\/\/tauri\.localhost\//.test(p.url()));
      if (page) break;
      await wait(150);
    }
    assert.ok(page);
    page.setDefaultTimeout(20000);
    const btn = (name) => page.getByRole('button', { name, exact: true });
    page.on('pageerror', (e) => issues.push(e.name));
    page.on('request', (req) => {
      if (
        req.url().includes('/api/vod/stream/') &&
        (req.headers().authorization || req.headers().cookie || req.url().includes('?'))
      )
        issues.push('leaked credential');
    });
    await page.locator('a[href="/videos"]').filter({ visible: true }).first().click();
    await page.getByRole('link', { name: '在线影视' }).click();
    await btn('添加影视源').click();
    await page.getByLabel('来源名称').fill('桌面影视回归');
    await page.getByLabel('片单内容').fill(
      JSON.stringify({
        title: '桌面点播验收',
        total: 2,
        episodes: [
          { number: 1, url: '/intro.mp4' },
          { number: 2, url: '/master.m3u8' },
        ],
      }),
    );
    await page.getByText('网络与媒体域名').click();
    await page.getByLabel('允许指定内网 IP 和端口').check();
    await page.getByLabel('允许的内网服务地址').fill(origin);
    await btn('保存来源').click();
    await btn('查看 桌面点播验收，桌面影视回归').click();
    await btn('播放第 1 集').click();
    const inspect = async (index) => {
      await page.waitForFunction((i) => {
        const v = document.querySelector('video');
        return (
          v &&
          document.querySelector('.watch-heading h1')?.textContent.includes('第 ' + i + ' 集') &&
          v.currentTime > 0.35 &&
          !v.paused &&
          v.videoWidth === 640 &&
          v.videoHeight === 360 &&
          v.getVideoPlaybackQuality().totalVideoFrames > 0
        );
      }, index);
      const sample = await page
        .locator('video')
        .first()
        .evaluate((v) => ({
          w: v.videoWidth,
          h: v.videoHeight,
          t: v.currentTime,
          frames: v.getVideoPlaybackQuality().totalVideoFrames,
          audioBytes: v.webkitAudioDecodedByteCount || 0,
          transport: v.currentSrc.startsWith('blob:') ? 'mse' : 'native',
        }));
      assert.ok(sample.audioBytes > 0);
      report.videos.push(sample);
    };
    await inspect(1);
    await page
      .locator('video')
      .first()
      .evaluate((v) => {
        v.currentTime = 9.25;
      });
    await inspect(2);
    await btn('返回').click();
    await btn('返回结果').waitFor();
    await page.screenshot({ path: join(evidence, 'desktop-workbench.png') });
    if (examples) {
      await btn('返回结果').click();
      await btn('管理来源').click();
      await btn('批量导入').click();
      const modal = page.getByRole('dialog');
      await modal
        .locator('input[type=file]')
        .setInputFiles(join(dirname(binary), 'examples/online-vod-sources.json'));
      await modal.getByText('已选 2 / 2').waitFor();
      await btn('导入选中项').click();
      await btn('完成').click();
      await btn('编辑 天文高清选').waitFor();
      await btn('返回片库').click();
      await page.getByRole('textbox', { name: '搜索在线影视' }).fill('月球');
      await btn('搜索').click();
      const film = btn('查看 从月球南极看地球与太阳，2 个来源');
      await film.locator('img').waitFor({ timeout: 20000 });
      await film.click();
      await modal.getByRole('checkbox').nth(1).check();
      await btn('确认同版并合并').click();
      await page.getByText('3 条线路').waitFor();
      await btn('天文高清选 · 1080p').click();
      await page.locator('.cinema-detail-hero img').waitFor({ timeout: 20000 });
      await page.screenshot({ path: join(evidence, 'desktop-merged.png') });
      await btn('播放').click();
      await page.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return (
            v &&
            v.videoWidth === 1920 &&
            v.currentTime > 0.4 &&
            v.getVideoPlaybackQuality().totalVideoFrames > 4
          );
        },
        null,
        { timeout: 45000 },
      );
      await page
        .locator('video')
        .first()
        .evaluate((v) => {
          v.currentTime = 72;
        });
      await page.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return v && v.currentTime > 72.25 && !v.paused && !v.seeking && v.videoHeight === 1080;
        },
        null,
        { timeout: 35000 },
      );
      report.online = await page
        .locator('video')
        .first()
        .evaluate((v) => ({
          width: v.videoWidth,
          height: v.videoHeight,
          duration: v.duration,
          time: v.currentTime,
          frames: v.getVideoPlaybackQuality().totalVideoFrames,
        }));
      await page.screenshot({ path: join(evidence, 'desktop-sample.png') });
      await btn('返回').click();
      await page
        .getByText(/1920 × 1080 已出画/)
        .first()
        .waitFor();
      console.log('PASS: launcher and bundled dual-catalogue real MP4', report.online);
    }
    if (catalogue) {
      await btn('返回结果').click();
      await btn('公开片库').click();
      const modal = page.getByRole('dialog');
      await modal.getByRole('checkbox', { name: '选择 法国连续片' }).check();
      await btn('添加到片库').click();
      await btn('完成').waitFor({ timeout: 40000 });
      await btn('完成').click();
      const search = page.getByRole('textbox', { name: '搜索在线影视' });
      await search.fill('吸血鬼');
      await btn('搜索').click();
      await btn('查看 吸血鬼，法国连续片').click();
      await btn('返回结果').waitFor();
      await btn('追剧').click();
      await btn('追剧中').waitFor();
      assert.equal(await page.locator('.cinema-episode-grid button').count(), 10);
      await page.locator('.cinema-episode-grid button').nth(9).click();
      await page.screenshot({ path: join(evidence, 'desktop-series.png') });
      await btn('播放第 10 集').click();
      await page.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return (
            v &&
            v.videoWidth > 0 &&
            v.currentTime > 0.35 &&
            v.getVideoPlaybackQuality().totalVideoFrames > 2
          );
        },
        null,
        { timeout: 50000 },
      );
      const video = page.locator('video').first();
      await video.evaluate((v) => {
        v.currentTime = v.duration - 22;
      });
      await page.waitForFunction(
        () => {
          const v = document.querySelector('video');
          return v && v.currentTime > v.duration - 21.6 && !v.paused && !v.seeking;
        },
        null,
        { timeout: 40000 },
      );
      report.serial = await video.evaluate((v) => ({
        width: v.videoWidth,
        height: v.videoHeight,
        duration: v.duration,
        at: v.currentTime,
        frames: v.getVideoPlaybackQuality().totalVideoFrames,
      }));
      assert.ok(report.serial.duration > 3200);
      await page.screenshot({ path: join(evidence, 'desktop-episode10.png') });
      await btn('返回').click();
      await btn('返回结果').click();
      await page.locator('.film-nav button').nth(1).click();
      await btn('打开记录 吸血鬼').waitFor();
      console.log(
        'PASS packaged desktop: ten episodes, follow and seek on final episode',
        report.serial,
      );
    }
    assert.deepEqual(issues, []);
    assert.deepEqual(controls.leaks, []);
    if (launcher) {
      assert.ok((await readdir(join(dir, 'Meridian-Online', 'workspace'))).length);
      await readdir(join(dir, 'Meridian-Online', 'share'));
      assert.deepEqual(await readdir(dataDir), []);
    }
    report.passed = true;
    console.log('PASS: native desktop', report.videos);
  } catch (e) {
    if (page) {
      await page.screenshot({ path: join(evidence, 'desktop-error.png') }).catch(() => {});
      console.error(
        'Desktop',
        (
          (await page
            .locator('body')
            .innerText()
            .catch(() => '')) || ''
        )
          .replace(/https?:\/\/\S+/g, '[origin]')
          .slice(-500),
        issues,
      );
    }
    throw e;
  } finally {
    await save(
      catalogue
        ? 'desktop-series.json'
        : examples
          ? 'desktop-online.json'
          : launcher
            ? 'launcher.json'
            : 'desktop.json',
      report,
    );
    await browser?.close().catch(() => {});
    if (launcher) {
      // Stop solely the executable copied into this run's private temp directory.
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-Process -Name meridian-desktop -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:MERIDIAN_QA_EXE } | Stop-Process -Force; exit 0',
        ],
        {
          windowsHide: true,
          env: { ...process.env, MERIDIAN_QA_EXE: join(testDir, 'meridian-desktop.exe') },
        },
      );
    }
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit').catch(() => {});
      app.kill();
      await Promise.race([exited, wait(3000)]);
    }
    await wait(900);
  }
});
