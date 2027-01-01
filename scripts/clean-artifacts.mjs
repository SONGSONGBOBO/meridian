#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PRESERVED_SCRATCH = new Set([
  'package-target', 'package-target-signed', 'package-target-vision',
  'package-target-vision-signed', 'burn-target',
]);

export function parseCleanOptions(args = []) {
  const options = {
    dryRun: false,
    all: false,
    keepReleases: false,
    help: false,
  };
  for (const raw of args) {
    const arg = raw.toLowerCase();
    if (arg === '--dry-run' || arg === '-n') options.dryRun = true;
    else if (arg === '--all' || arg === '--deep' || arg === '-a') options.all = true;
    else if (arg === '--keep-releases') options.keepReleases = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${raw}。使用 --help 查看用法。`);
  }
  return options;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 2)} ${units[index]}`;
}

function assertInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`拒绝操作工作区之外的路径：${target}`);
  }
}

function entrySize(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += entrySize(path.join(target, entry.name));
  }
  return total;
}

function safeDirectoryEntries(dir) {
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Build the cleanup plan. Reusable dependency/build caches are preserved by
 * default:
 *   - target/<profile>/deps and target/<profile>/build
 *   - .scratch/package-target* (packaging Cargo dependency cache)
 *   - node_modules / apps/web/node_modules / Cargo registry
 * Only regenerable non-dependency data is removed: incremental compilation
 * sessions, .scratch test/staging outputs and web build artifacts.
 * Release folders (including legacy dist/) and .dev profiles are never targets.
 */
export function buildCleanPlan(root, options = parseCleanOptions([])) {
  const items = [];
  const seen = new Set();
  const add = (target, reason, category) => {
    const absolute = path.resolve(target);
    if (seen.has(absolute)) return;
    assertInside(root, absolute);
    if (!fs.existsSync(absolute)) return;
    for (let dir = absolute; dir !== path.resolve(root); dir = path.dirname(dir)) {
      if (fs.lstatSync(dir).isSymbolicLink()) return;
    }
    seen.add(absolute);
    items.push({
      absolute,
      relative: path.relative(root, absolute).split(path.sep).join('/'),
      reason,
      category,
      size: entrySize(absolute),
    });
  };
  const targetDir = path.join(root, 'target');
  const scratchDir = path.join(root, '.scratch');
  const webDist = path.join(root, 'apps', 'web', 'dist');

  if (options.all) {
    add(targetDir, 'Rust 编译缓存（含依赖与构建产物，下次需全量重编）', 'deep');
    add(webDist, '前端构建产物', 'web');
    for (const entry of safeDirectoryEntries(scratchDir)) {
      add(
        path.join(scratchDir, entry.name),
        entry.name.startsWith('package-target')
          ? '打包依赖编译缓存（--all 一并清理）'
          : '临时测试/构建数据',
        'scratch',
      );
    }
  } else {
    for (const entry of safeDirectoryEntries(targetDir)) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const incremental = path.join(targetDir, entry.name, 'incremental');
      add(incremental, 'Cargo 增量编译缓存（依赖缓存保留）', 'incremental');
    }
    for (const entry of safeDirectoryEntries(scratchDir)) {
      if (PRESERVED_SCRATCH.has(entry.name)) continue;
      add(path.join(scratchDir, entry.name), '临时测试/打包前端/日志数据', 'scratch');
    }
    add(webDist, '前端构建产物', 'web');
  }
  return items;
}

export function cleanupArtifacts({ root = ROOT, options = parseCleanOptions([]), log = console.log } = {}) {
  const plan = buildCleanPlan(root, options);
  if (plan.length === 0) {
    log('没有需要清理的非依赖缓存或临时数据。');
    return { plan, removed: [], failures: [], freedBytes: 0 };
  }
  const verb = options.dryRun ? '将删除' : '删除';
  log(options.dryRun ? '清理预览（不会删除任何文件）：' : '清理非依赖缓存与临时数据：');
  let freedBytes = 0;
  const removed = [];
  const failures = [];
  for (const item of plan) {
    log(`  [${verb}] ${item.relative}（${formatBytes(item.size)}）— ${item.reason}`);
    if (options.dryRun) {
      freedBytes += item.size;
      continue;
    }
    try {
      fs.rmSync(item.absolute, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(item);
      freedBytes += item.size;
    } catch (error) {
      failures.push({ ...item, error: error.message });
      log(`  [失败] ${item.relative}：${error.message}`);
    }
  }
  log('');
  log(`${options.dryRun ? '预计可释放' : '已释放'} ${formatBytes(freedBytes)}。`);
  if (!options.all) {
    log('已保留可复用依赖缓存：target/*/deps、target/*/build、.scratch/package-target*、node_modules。');
    log('如需连依赖缓存一起清理，请使用：pnpm clean:artifacts -- --all');
  }
  if (failures.length > 0) {
    throw new Error(`有 ${failures.length} 项清理失败（可能被运行中的程序占用）`);
  }
  return { plan, removed, failures, freedBytes };
}

function printHelp() {
  console.log(`用法：pnpm clean:artifacts [-- 选项]

默认清理（不删除每次构建都要复用的依赖缓存）：
  - target/*/incremental        Cargo 增量编译缓存
  - .scratch/*（保留 package-target*）  临时测试数据、截图、日志、打包前端产物
  - apps/web/dist               前端构建产物（存在时）

选项：
  --dry-run           仅预览将删除的路径和大小，不实际删除
  --keep-releases     兼容旧命令，所有模式都保留发布目录
  --all, --deep       同时清理 target/ 全部编译缓存和 .scratch/package-target*（下次构建需全量编译）
  -h, --help          显示本帮助

始终保留：
  - release/、旧 dist/、.dev/ 数据和配置，包含 --all 模式
  - target/*/deps、target/*/build 等可复用依赖构建缓存（除非使用 --all）
  - .scratch/package-target*（除非使用 --all）
  - node_modules、apps/web/node_modules、Cargo/Rustup 缓存
  - 共享目录、应用数据库和用户配置`);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const options = parseCleanOptions(process.argv.slice(2));
    if (options.help) {
      printHelp();
    } else {
      cleanupArtifacts({ root: ROOT, options });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
