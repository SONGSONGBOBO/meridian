#!/usr/bin/env node
/**
 * Fetch the yt-dlp release binary into resources/bin/.
 * ffmpeg/ffprobe are intentionally left to the OS package manager (PATH or WinGet).
 */
import fs from 'node:fs';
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
const asset = isWindows ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp_linux';
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;

if (fs.existsSync(target) && !process.argv.includes('--force')) {
  console.log(`yt-dlp 已存在：${target}`);
} else {
  console.log(`正在下载 ${url} …`);
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    console.error(`下载失败：HTTP ${response.status}`);
    process.exit(1);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(target, buffer, { mode: 0o755 });
  console.log(`已保存：${target} (${(buffer.length / 1024 / 1024).toFixed(1)} MB)`);
}
if (!isWindows) {
  try {
    fs.chmodSync(target, 0o755);
  } catch {
    // best-effort
  }
}
try {
  const version = execFileSync(target, ['--version'], { encoding: 'utf8' }).trim();
  console.log(`yt-dlp 版本：${version}`);
} catch (error) {
  console.warn('已下载 yt-dlp，但无法执行版本检查。请确认当前平台的二进制可以进行。');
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
