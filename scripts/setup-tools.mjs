#!/usr/bin/env node
/**
 * Fetch the yt-dlp release binary into resources/bin/.
 * ffmpeg/ffprobe are intentionally left to the OS package manager (PATH or WinGet).
 */
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const binDir = path.join(REPO, 'resources', 'bin');
fs.mkdirSync(binDir, { recursive: true });

const isWindows = process.platform === 'win32';
const filename = isWindows ? 'yt-dlp.exe' : 'yt-dlp';
const target = path.join(binDir, filename);
const asset = isWindows ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos'
  : process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
const release = JSON.parse(fs.readFileSync(path.join(HERE, 'yt-dlp.json'), 'utf8'));
const url = 'https://github.com/yt-dlp/yt-dlp/releases/download/' + release.version + '/' + asset;
function verify(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== release.assets[asset]) {
    throw new Error('yt-dlp 校验失败，请确认版本。可通过 node scripts/setup-tools.mjs --force 重新下载。');
  }
}
if (fs.existsSync(target) && !process.argv.includes('--force')) {
  verify(fs.readFileSync(target));
} else {
  console.log('正在下载 ' + url);
  for (let attempt = 1; ; attempt++) {
    const temp = target + '.' + randomUUID() + '.tmp';
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const bytes = Buffer.from(await response.arrayBuffer());
      verify(bytes);
      fs.writeFileSync(temp, bytes, { mode: 0o755, flag: 'wx' });
      fs.renameSync(temp, target);
      break;
    } catch (error) {
      fs.rmSync(temp, { force: true });
      if (attempt === 3) throw error;
      console.warn('获取 yt-dlp 失败，准备重试', error.message);
      await delay(attempt * 1200);
    }
  }
}
if (!isWindows) fs.chmodSync(target, 0o755);
console.log('yt-dlp ' + release.version + ' 校验通过');
if (!process.argv.includes('--verify-only')) {
  const version = execFileSync(target, ['--version'], { encoding: 'utf8', timeout: 35_000 }).trim();
  console.log('yt-dlp 版本', version);
}
console.log(
  'ffmpeg / ffprobe：请通过系统包管理器安装（Windows 可用 winget install Gyan.FFmpeg；macOS 可用 brew install ffmpeg），服务会自动探测。'
);
console.log(
  '可选备用解析引擎：Lux（scoop install lux / brew install lux）与 You-Get（pip install you-get）；安装后 yt-dlp 解析失败时会自动回退。'
);
console.log(
  '解析规则扩展：把社区 yt-dlp 插件放入数据目录 yt-dlp-plugins（设置 → 媒体工具可打开），插件以本机权限执行，请只安装可信来源。'
);
