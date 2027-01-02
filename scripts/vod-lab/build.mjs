// Build only the isolated VOD verification bundle. Do not touch app/dist,
// installed settings, the ordinary Cargo target, or any running session.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { samples } from './samples.mjs';

const base = resolve(import.meta.dirname, '../..');
const scratch = join(base, '.scratch/vod-lab');
const web = join(base, 'apps/web');
const app = join(scratch, 'Meridian-VOD');
const suffix = process.platform === 'win32' ? '.exe' : '';
const env = {
  ...process.env,
  CARGO_TARGET_DIR: join(scratch, 'target'),
  CARGO_BUILD_JOBS: '3',
  CARGO_PROFILE_DEV_DEBUG: '0',
  CARGO_PROFILE_TEST_DEBUG: '0',
};
for (const key of ['MERIDIAN_PACKAGE_FEATURES', 'MERIDIAN_DEV_VISION', 'MERIDIAN_VISION_PROFILE'])
  delete env[key];
const opts = { stdio: 'inherit', windowsHide: true, env };
mkdirSync(app, { recursive: true });
if (!process.argv.includes('--web-only')) {
  execFileSync(
    'cargo',
    ['build', '--locked', '-p', 'meridian-server', '--example', 'vod_lab', '--no-default-features'],
    { ...opts, cwd: base },
  );
  copyFileSync(
    join(env.CARGO_TARGET_DIR, 'debug/examples/vod_lab' + suffix),
    join(app, 'Meridian-VOD' + suffix),
  );
}
if (!process.argv.includes('--server-only')) {
  execFileSync(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'build', '--config', 'vod-lab/vite.config.mts'],
    { ...opts, cwd: web },
  );
  samples(join(app, 'web/samples'));
}
const executable = 'yt-dlp' + suffix;
const yt = join(base, 'resources/bin', executable);
if (existsSync(yt)) {
  const pin = JSON.parse(readFileSync(join(base, 'scripts/yt-dlp.json'), 'utf8'));
  const digest = createHash('sha256').update(readFileSync(yt)).digest('hex');
  if (
    process.platform === 'win32'
      ? digest !== pin.assets['yt-dlp.exe']
      : !Object.values(pin.assets).includes(digest)
  )
    throw Error('本机 yt-dlp 与项目固定版本不匹配，未复制。');
  mkdirSync(join(app, 'bin'), { recursive: true });
  copyFileSync(yt, join(app, 'bin', executable));
} else {
  if (existsSync(join(app, 'bin', executable))) {
    throw Error('源目录中缺少 yt-dlp，但目标目录存在上次的副本。请核对工具版本后重试。');
  }
  console.warn('Missing bundled yt-dlp. Bilibili checks require --yt-dlp <trusted path>.');
}
if (process.platform === 'win32') {
  writeFileSync(
    join(app, '打开影视源验证.cmd'),
    '@echo off\r\ncd /d "%~dp0"\r\n"%~dp0Meridian-VOD.exe" --open\r\nif errorlevel 1 pause\r\n',
    'ascii',
  );
}
const help = join(base, 'docs/VOD_LAB.md');
if (existsSync(help)) copyFileSync(help, join(app, 'README.md'));
console.log('Meridian VOD verification bundle:', app);
