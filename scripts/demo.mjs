#!/usr/bin/env node
/**
 * One-command demo: build check → clean demo DB → launch server → seed → print URL.
 * Only rebuilds the database in the repository's `.dev/demo/data` directory.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedDemo } from './seed-demo.mjs';
import { developmentEnvironment, prepareDevelopmentHome } from './dev.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const rootDir = path.join(REPO, 'Meridian Space');
const { home, env } = developmentEnvironment('demo', REPO);
const dataDir = env.MERIDIAN_DATA_DIR;
const dbPath = path.join(dataDir, 'meridian.sqlite');
const port = Number(env.MERIDIAN_PORT);
const exeName = process.platform === 'win32' ? 'meridian-server.exe' : 'meridian-server';
const releaseExe = path.join(REPO, 'target', 'release', exeName);
const debugExe = path.join(REPO, 'target', 'debug', exeName);
const exe = process.env.MERIDIAN_SERVER_BIN ?? (fs.existsSync(releaseExe) ? releaseExe : debugExe);

if (!fs.existsSync(rootDir)) {
  console.error(`找不到演示共享目录：${rootDir}`);
  process.exit(1);
}
if (!fs.existsSync(exe)) {
  console.error('尚未构建 Meridian 服务端。请先运行：pnpm build（或 cargo build -p meridian-server）');
  process.exit(1);
}
if (!fs.existsSync(path.join(REPO, 'resources', 'bin', exeName.replace('meridian-server', 'yt-dlp')))) {
  console.warn('提示：未找到内置 yt-dlp，可运行 `pnpm setup:tools` 下载。演示界面与文件浏览仍然可用。');
}

prepareDevelopmentHome(home);
for (const suffix of ['', '-wal', '-shm']) {
  const target = path.join(dataDir, `meridian.sqlite${suffix}`);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });
}

const child = spawn(
  exe,
  ['--root', rootDir, '--data-dir', dataDir, '--port', String(port), '--host', '127.0.0.1'],
  {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
    env,
  },
);
let stopped = false;
const stop = (code = 0) => {
  if (stopped) return;
  stopped = true;
  if (!child.killed) child.kill();
  process.exit(code);
};
child.on('exit', (code) => stop(code ?? 0));
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

async function waitForHealth() {
  const url = `http://127.0.0.1:${port}/api/health`;
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`服务启动失败，退出码 ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`等待 ${url} 超时`);
}

try {
  await waitForHealth();
  const result = seedDemo({ dbPath, rootDir });
  console.log(`\n  ✓ 演示数据就绪：${result.videos} 条档案 · 3 条待下载 · 3 条历史下载 · ${result.tags} 个标签`);
  console.log(`  ✓ 打开浏览器访问  http://127.0.0.1:${port}/`);
  console.log('  按 Ctrl+C 停止演示服务\n');
} catch (error) {
  console.error(`演示初始化失败：${error.message}`);
  stop(1);
}
