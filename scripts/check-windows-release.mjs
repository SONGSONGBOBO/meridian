#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertWindowsExecutableUnsigned,
  assertWindowsPathsNormal,
  resolveWindowsSigningOptions,
  verifyWindowsAuthenticode,
} from './windows-release.mjs';
import {
  assertStandaloneDataIsolation,
  isVisionStandalonePlan,
  sanitizedBaseEnvironment,
  verifyStandalonePackageFiles,
  verifyVisionPackageRuntime,
} from './check-server-package.mjs';
import {
  visionProfileRequiresRuntime,
} from './vision-profiles.mjs';

const SELF = fileURLToPath(import.meta.url);

export function buildIsolatedLaunchEnv(baseEnv, {
  dataDir,
  rootDir,
  profileDir,
  startupLog,
  standalone = false,
}) {
  const env = sanitizedBaseEnvironment(baseEnv);
  return {
    ...env,
    ...(standalone
      ? { MERIDIAN_VISION_DATA_DIR: dataDir }
      : { MERIDIAN_DATA_DIR: dataDir, MERIDIAN_ROOT: rootDir }),
    WEBVIEW2_USER_DATA_FOLDER: profileDir,
    MERIDIAN_DISABLE_CLIPBOARD: '1',
    MERIDIAN_DISABLE_NETWORK_SHARE: '1',
    MERIDIAN_DISABLE_LEGACY_IMPORT: '1',
    MERIDIAN_NO_DIALOG: '1',
    MERIDIAN_STARTUP_LOG: startupLog,
    MERIDIAN_TOKEN: '',
    RUST_BACKTRACE: '0',
  };
}

export function safeDiagnosticLines(output) {
  return String(output || '')
    .split(/\r?\n/)
    .filter(line => /^\[meridian-desktop\] meridian-desktop [A-Za-z0-9._+-]+ startup-failure category=[a-z-]+ code=[A-Za-z0-9_-]+$/.test(line.trim()))
    .slice(-5);
}

export function findPackageRoot(directory) {
  if (fs.existsSync(path.join(directory, 'release.json'))) return directory;
  const candidates = fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(directory, entry.name))
    .filter(candidate => fs.existsSync(path.join(candidate, 'release.json')));
  assert.equal(candidates.length, 1, '无法唯一定位发布包根目录');
  return candidates[0];
}

function verifyHashes(root) {
  const file = path.join(root, 'SHA256SUMS.txt');
  assert.ok(fs.existsSync(file), '缺少 SHA256SUMS.txt');
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length > 0, 'SHA256SUMS.txt 为空');
  for (const line of lines) {
    assert.match(line, /^[0-9a-f]{64}  .+$/, 'SHA256SUMS.txt 格式无效');
    const relative = line.slice(66);
    assert.ok(!path.isAbsolute(relative), '校验路径不得为绝对路径');
    const normalized = relative.replaceAll('/', path.sep);
    const target = path.resolve(root, normalized);
    assert.ok(target.startsWith(root + path.sep), '校验路径越出发布目录');
    assert.ok(fs.existsSync(target) && fs.statSync(target).isFile(), `校验文件缺失：${relative}`);
    const hash = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    assert.equal(hash, line.slice(0, 64), `SHA256 不匹配：${relative}`);
  }
}

function assertOrdinaryPermissions(env = process.env) {
  const check = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command',
      "$identity=[Security.Principal.WindowsIdentity]::GetCurrent(); " +
      "$principal=New-Object Security.Principal.WindowsPrincipal($identity); " +
      "if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 43 }",
    ],
    { encoding: 'utf8', windowsHide: true, env: sanitizedBaseEnvironment(env) },
  );
  if (check.error) throw check.error;
  if (check.status !== 0) {
    throw new Error('请在未提权的普通权限终端中运行 Windows 产物检查。');
  }
}

function extractZip(zip, destination, env = process.env) {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command',
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      '[IO.Compression.ZipFile]::ExtractToDirectory($env:MERIDIAN_ZIP, $env:MERIDIAN_EXTRACT)',
    ],
    {
      env: {
        ...sanitizedBaseEnvironment(env),
        MERIDIAN_ZIP: zip,
        MERIDIAN_EXTRACT: destination,
      },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('无法解压 Windows 发布包');
}

function collectTree(root) {
  const entries = [root];
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      entries.push(file);
      if (entry.isDirectory()) walk(file);
    }
  }
  walk(root);
  return entries;
}

function verifySigningMetadata(root, metadata, env) {
  const signing = metadata.signing;
  assert.ok(
    signing === 'unsigned' || signing === 'authenticode-sha256-timestamp',
    'release.json 缺少有效的 signing 元数据',
  );
  const ownExecutables = [];
  if (metadata.targets.includes('portable')) ownExecutables.push(path.join(root, 'meridian-desktop.exe'));
  if (metadata.targets.includes('server')) ownExecutables.push(path.join(root, 'meridian-server.exe'));
  if (metadata.targets.includes('installer')) {
    const installers = fs.readdirSync(root).filter(name => name.endsWith('-setup.exe'));
    assert.equal(installers.length, 1, '安装包数量无效');
    ownExecutables.push(path.join(root, installers[0]));
  }
  if (signing === 'unsigned') {
    const toolEnv = sanitizedBaseEnvironment(env);
    for (const file of ownExecutables) assertWindowsExecutableUnsigned(file, toolEnv);
    return;
  }
  const options = resolveWindowsSigningOptions(true, env);
  const toolEnv = sanitizedBaseEnvironment(env);
  if (env.TAURI_WINDOWS_SIGNTOOL_PATH) {
    toolEnv.TAURI_WINDOWS_SIGNTOOL_PATH = env.TAURI_WINDOWS_SIGNTOOL_PATH;
  }
  for (const file of ownExecutables) {
    verifyWindowsAuthenticode(file, options.certificateThumbprint, toolEnv);
  }
}

async function stopChild(child, exited, env = process.env) {
  if (exited || child.exitCode !== null) return;
  if (child.pid) {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      env: sanitizedBaseEnvironment(env),
    });
  }
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    delay(5000),
  ]);
  if (!exited && child.exitCode === null) child.kill();
}

export async function checkWindowsRelease({
  artifact,
  timeoutSeconds = 8,
  checkOnly = false,
  keepTemp = false,
  env = process.env,
}) {
  if (process.platform !== 'win32') {
    throw new Error('Windows 产物检查仅支持在 Windows 上运行');
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) {
    throw new Error('--timeout 必须在 1 到 120 秒之间');
  }
  assertOrdinaryPermissions(env);

  const artifactPath = path.resolve(artifact);
  assert.ok(fs.existsSync(artifactPath), `找不到产物：${artifactPath}`);
  assertWindowsPathsNormal([artifactPath], '待检查产物');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-windows-check-'));
  let child = null;
  let exited = false;
  try {
    assertWindowsPathsNormal([tempRoot], '隔离临时目录');
    const extracted = path.join(tempRoot, 'extracted');
    if (fs.statSync(artifactPath).isDirectory()) {
      fs.cpSync(artifactPath, extracted, { recursive: true });
    } else {
      extractZip(artifactPath, extracted, env);
    }
    const packageRoot = findPackageRoot(extracted);
    const metadata = JSON.parse(fs.readFileSync(path.join(packageRoot, 'release.json'), 'utf8'));
    assert.ok(Array.isArray(metadata.features) && Array.isArray(metadata.targets), 'release.json 缺少 features/targets');
    const standalone = isVisionStandalonePlan(metadata);
    const visionProfile = verifyVisionPackageRuntime(packageRoot, metadata, { windows: true });
    verifyHashes(packageRoot);
    assertWindowsPathsNormal(collectTree(packageRoot), '解压后的产物');
    verifySigningMetadata(packageRoot, metadata, env);
    if (standalone) {
      assert.equal(metadata.bundledYtDlp, false, '独立版不应附带 yt-dlp');
      verifyStandalonePackageFiles(packageRoot, {
        windows: true,
        requireLauncher:
          metadata.targets.includes('portable') || metadata.targets.includes('server'),
        visionProfile,
        legacyCompatibility:
          metadata.visionProfile === undefined && metadata.visionRuntime === undefined,
      });
    }

    if (metadata.targets.includes('portable')) {
      assert.ok(fs.existsSync(path.join(packageRoot, 'meridian-desktop.exe')), '缺少 meridian-desktop.exe');
    }
    if (metadata.targets.includes('server')) {
      assert.ok(fs.existsSync(path.join(packageRoot, 'meridian-server.exe')), '缺少 meridian-server.exe');
    }
    if (metadata.targets.includes('portable') || metadata.targets.includes('server')) {
      const bundledTool = path.join(packageRoot, 'resources', 'bin', 'yt-dlp.exe');
      assert.equal(fs.existsSync(bundledTool), Boolean(metadata.bundledYtDlp), 'yt-dlp 资源与元数据不一致');
    }

    console.log(
      `${metadata.name} 结构/哈希/完整性/签名元数据 OK（${metadata.signing === 'unsigned' ? '未签名' : 'Authenticode SHA256 + 时间戳'}）`,
    );
    if (checkOnly) return { metadata, packageRoot };

    const desktop = path.join(packageRoot, 'meridian-desktop.exe');
    if (!metadata.targets.includes('portable')) {
      console.log('该包不含便携桌面程序，跳过启动检查。');
      return { metadata, packageRoot };
    }
    assert.ok(fs.existsSync(desktop), '缺少 meridian-desktop.exe');
    if (
      visionProfile
      && visionProfileRequiresRuntime(visionProfile)
      && metadata.visionRuntime?.mode === 'external'
      && !fs.existsSync(path.join(packageRoot, 'vision-runtime'))
    ) {
      console.log(
        `视觉 profile ${visionProfile} 的原生运行库按约定外置且未随包提供；跳过桌面启动检查。`,
      );
      return { metadata, packageRoot };
    }

    const runRoot = path.join(tempRoot, 'run');
    const dataDir = path.join(runRoot, 'data');
    const rootDir = path.join(runRoot, 'share');
    const profileDir = path.join(runRoot, 'webview2');
    const startupLog = path.join(runRoot, 'startup.log');
    fs.mkdirSync(runRoot, { recursive: true });
    const launchEnv = buildIsolatedLaunchEnv(env, {
      dataDir,
      rootDir,
      profileDir,
      startupLog,
      standalone,
    });

    let stderr = '';
    let stdout = '';
    child = spawn(desktop, [], {
      cwd: runRoot,
      env: launchEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', chunk => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8').slice(0, 64 * 1024 - stdout.length);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8').slice(0, 64 * 1024 - stderr.length);
    });
    child.on('exit', () => { exited = true; });
    let spawnError = null;
    child.on('error', error => {
      spawnError = error;
      exited = true;
    });

    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (exited) {
        const diagnostics = safeDiagnosticLines(stderr);
        throw new Error(
          `桌面程序提前退出（exit=${child.exitCode}）` +
          (diagnostics.length ? `\n${diagnostics.join('\n')}` : ''),
        );
      }
      await delay(100);
    }
    if (spawnError) throw spawnError;
    if (exited) {
      const diagnostics = safeDiagnosticLines(stderr);
      throw new Error(
        `桌面程序提前退出（exit=${child.exitCode}）` +
        (diagnostics.length ? `\n${diagnostics.join('\n')}` : ''),
      );
    }
    if (standalone) {
      assertStandaloneDataIsolation(runRoot, dataDir);
      console.log(
        `独立版普通权限启动检查 OK（${timeoutSeconds}s 内保持运行，MERIDIAN_VISION_DATA_DIR 已初始化 vision-v1，未创建主程序 SQLite）`,
      );
    } else {
      assert.ok(
        fs.existsSync(path.join(dataDir, 'meridian.sqlite')),
        '桌面程序未完成数据目录与内置服务初始化',
      );
      console.log(`普通权限启动检查 OK（${timeoutSeconds}s 内保持运行，隔离数据目录已初始化）`);
    }
    return { metadata, packageRoot };
  } finally {
    if (child) await stopChild(child, exited, env);
    if (!keepTemp) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        console.warn(`无法清理隔离临时目录：${tempRoot}`);
      }
    } else {
      console.log(`隔离临时目录保留在：${tempRoot}`);
    }
  }
}

function usage() {
  return [
    '用法：node scripts/check-windows-release.mjs --artifact <目录或zip> [选项]',
    '  --artifact <path>  待检查的 Windows 发布目录或压缩包（也可作为位置参数）',
    '  --timeout <秒>     启动检查观察时长，默认 8 秒',
    '  --check-only       只检查结构、哈希、完整性标签和签名元数据，不启动桌面程序',
    '  --keep-temp        保留隔离临时目录以便排查',
    '',
    '检查在普通权限下运行，仅启动本次子进程，并清理继承的 API 密钥与外部配置。',
    '普通版使用独立 MERIDIAN_DATA_DIR、MERIDIAN_ROOT；独立版使用 MERIDIAN_VISION_DATA_DIR，',
    '并校验 vision-v1 初始化且不创建主程序 SQLite。两者均使用隔离 WEBVIEW2_USER_DATA_FOLDER。',
    '视觉 profile 包会校验白名单运行库；外置且未随包提供时跳过启动检查。',
    '签名包校验需要 MERIDIAN_WINDOWS_CERT_THUMBPRINT（仅环境变量）。',
  ].join('\n');
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      artifact: { type: 'string' },
      timeout: { type: 'string' },
      'check-only': { type: 'boolean' },
      'keep-temp': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (positionals.length > 1) throw new Error('只接受一个产物路径');
  const artifact = values.artifact ?? positionals[0];
  if (!artifact) throw new Error(usage());
  const timeoutSeconds = values.timeout === undefined ? 8 : Number(values.timeout);
  await checkWindowsRelease({
    artifact,
    timeoutSeconds,
    checkOnly: Boolean(values['check-only']),
    keepTemp: Boolean(values['keep-temp']),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
