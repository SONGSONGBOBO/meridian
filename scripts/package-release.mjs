#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  cargoFeatures,
  desktopPlan,
  releaseManifest,
  releaseOptions,
  validateReleasePlatform,
} from './release-options.mjs';
import {
  assertExistingWindowsCertificate,
  assertReplaceableReleaseOutput,
  assertWindowsExecutableUnsigned,
  assertWindowsPathsNormal,
  findWindowsSigntool,
  inspectWindowsPathsLow,
  prepareReleaseOutputBase,
  publishReleaseVariant,
  resolveWindowsReleaseOutput,
  resolveWindowsSigningOptions,
  signWindowsExecutable,
  verifyWindowsAuthenticode,
} from './windows-release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : 'macos';
const ext = windows ? '.exe' : '';
const tool = 'yt-dlp' + ext;

function run(command, args, env) {
  console.log('\n>', command, ...args);
  if (windows && command === 'pnpm') {
    // pnpm can be a .cmd shim. Only pass fixed arguments and canonical feature IDs.
    args = ['/d', '/c', 'pnpm', ...args];
    command = 'cmd.exe';
  }
  execFileSync(command, args, { cwd: root, stdio: 'inherit', env });
}

function usage(plan, name) {
  const lines = [name, '本包功能见 release.json。', ''];
  if (plan.targets.includes('portable')) {
    lines.push(windows ? '双击 meridian-desktop.exe 启动。' : '打开 Meridian.app，或拖入「应用程序」。');
  }
  if (plan.targets.includes('installer')) {
    lines.push(windows ? '运行 *-setup.exe 安装。' : '挂载 .dmg 后将 Meridian.app 拖入「应用程序」。');
  }
  if (plan.targets.includes('server')) {
    const exe = windows ? '.\\meridian-server.exe' : './meridian-server';
    lines.push('在终端启动独立服务，示例',
      exe + ' --root "./share" --data-dir "./data" --host 127.0.0.1 --port 9001',
      '数据目录需位于共享目录之外。局域网访问请指定 --host 0.0.0.0 并使用 --token 设置独立的随机令牌。');
  }
  lines.push('', '本机可浏览本机文件，远程设备只可访问共享目录和已配置的共享路径。');
  if (plan.features.includes('downloads')) {
    lines.push(plan.bundled ? '本包已附带 yt-dlp。' : '本包未附带 yt-dlp。请在「设置 → 媒体工具」下载，或配置 PATH / MERIDIAN_YTDLP。',
      windows ? '可在媒体工具中安装 ffmpeg 与 ffprobe。' : '可用 brew install ffmpeg 安装 ffmpeg 与 ffprobe。');
  }
  if (plan.features.includes('clipboard')) lines.push('剪贴板历史和共享开关可在设置中管理。');
  return lines.join(windows ? '\r\n' : '\n') + '\n';
}

function writeHashes(stage) {
  const lines = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file);
      if (stat.isFile()) {
        const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        lines.push(hash + '  ' + path.relative(stage, file).split(path.sep).join('/'));
      }
    }
  }
  walk(stage);
  fs.writeFileSync(path.join(stage, 'SHA256SUMS.txt'), lines.join('\n') + '\n');
}

function archive(stage, zip) {
  if (windows) {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[IO.Compression.ZipFile]::CreateFromDirectory($env:MERIDIAN_STAGE, $env:MERIDIAN_ZIP, "Optimal", $true)'],
    { ...process.env, MERIDIAN_STAGE: stage, MERIDIAN_ZIP: zip });
  } else {
    run('ditto', ['-c', '-k', '--keepParent', stage, zip]);
  }
}

function stagePaths(stage) {
  const paths = [stage];
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      paths.push(file);
      if (fs.lstatSync(file).isDirectory()) walk(file);
    }
  }
  walk(stage);
  return paths;
}

function collect(plan, name, installer, { outputBase, signing, env, releaseDir }) {
  prepareReleaseOutputBase(outputBase);
  assertReplaceableReleaseOutput(outputBase, name);
  const tmp = fs.mkdtempSync(path.join(outputBase, '.package-'));
  const stage = path.join(tmp, name);
  const output = path.join(outputBase, name);
  const previous = path.join(tmp, 'previous');
  const copy = (src, dest = path.basename(src)) => fs.copyFileSync(src, path.join(stage, dest));
  let published = false;
  try {
    fs.mkdirSync(stage);
    if (plan.targets.includes('server')) copy(path.join(releaseDir, 'meridian-server' + ext));
    if (plan.targets.includes('portable')) {
      if (windows) copy(path.join(releaseDir, 'meridian-desktop.exe'));
      else run('ditto', [path.join(releaseDir, 'bundle/macos/Meridian.app'), path.join(stage, 'Meridian.app')]);
    }
    if (installer) copy(installer);
    // NSIS, .app and DMG carry their own resources. Only loose executables need this copy.
    if (plan.bundled && (plan.targets.includes('server') || (windows && plan.targets.includes('portable')))) {
      fs.mkdirSync(path.join(stage, 'resources/bin'), { recursive: true });
      copy(path.join(root, 'resources/bin', tool), 'resources/bin/' + tool);
    }
    for (const file of ['README.md', 'LICENSE']) copy(path.join(root, file));
    fs.writeFileSync(path.join(stage, '使用说明.txt'), '\uFEFF' + usage(plan, name));
    fs.writeFileSync(
      path.join(stage, 'release.json'),
      JSON.stringify(releaseManifest(plan, name, signing.status), null, 2) + '\n',
    );
    if (windows) {
      const serverFile = plan.targets.includes('server') ? path.join(stage, 'meridian-server.exe') : null;
      const desktopFile = plan.targets.includes('portable') ? path.join(stage, 'meridian-desktop.exe') : null;
      const installerFile = installer ? path.join(stage, path.basename(installer)) : null;
      if (signing.enabled) {
        if (serverFile) signWindowsExecutable(serverFile, signing, env);
        if (desktopFile && !plan.targets.includes('installer')) {
          signWindowsExecutable(desktopFile, signing, env);
        }
        for (const file of [desktopFile, installerFile].filter(Boolean)) {
          verifyWindowsAuthenticode(file, signing.certificateThumbprint, env);
        }
      } else {
        for (const file of [serverFile, desktopFile, installerFile].filter(Boolean)) {
          assertWindowsExecutableUnsigned(file, env);
        }
      }
    }
    writeHashes(stage);
    if (windows) assertWindowsPathsNormal(stagePaths(stage), '暂存产物');
    if (!windows && plan.targets.includes('portable')) {
      run('codesign', ['--verify', '--deep', '--strict', path.join(stage, 'Meridian.app')]);
    }
    archive(stage, stage + '.zip');
    if (windows) assertWindowsPathsNormal([stage + '.zip'], '暂存压缩包');
    // Finish all fallible build and compression work before replacing this variant.
    assertReplaceableReleaseOutput(outputBase, name);
    publishReleaseVariant({
      output,
      outputArchive: output + '.zip',
      stage,
      stageArchive: stage + '.zip',
      previous,
      previousArchive: previous + '.zip',
    });
    published = true;
    console.log('\n已生成 ' + output + '.zip (' + (fs.statSync(output + '.zip').size / 1048576).toFixed(2) + ' MiB)');
  } finally {
    // Preserve the previous package if an open file blocked rollback.
    if (!published && (fs.existsSync(previous) || fs.existsSync(previous + '.zip'))) {
      console.warn('上次发布包已保留在 ' + previous);
    } else {
      fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

function main(plan) {
  if (plan.help) {
    console.log([
      'pnpm package:release [选项]',
      '  --features full | files,downloads,library,clipboard,books,videos[,everything]  逗号分隔，始终包含 files',
      '                    everything 仅 Windows 可选，--features full 默认不包含',
      '  --targets  full | server,portable,installer                只构建选中的产物',
      '  --no-ytdlp      保留下载功能，运行时另行提供 yt-dlp',
      '  --dry-run       仅预览选择和产物路径',
      '  --skip-install  跳过前端依赖安装',
      '  --run-tests     构建前执行 Rust 测试',
      '  --skip-server / --skip-desktop  跳过相应目标',
      '  --output-dir <dir>  覆盖输出目录；Windows 低完整性时默认 ../releases/meridian/<版本号>/',
      '  --sign-windows  显式启用现有证书签名（SHA256 + 时间戳；默认未签名）',
      '                 证书指纹仅从 MERIDIAN_WINDOWS_CERT_THUMBPRINT 读取',
    ].join('\n'));
    return;
  }
  if (!windows && process.platform !== 'darwin') throw new Error('发布包需在 Windows 或 macOS 上生成');
  validateReleasePlatform(plan, process.platform);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const arch = process.arch === 'ia32' ? 'x86' : process.arch;
  const name = 'Meridian-' + version + '-' + platform + '-' + arch + plan.suffix;
  if (!/^[a-zA-Z0-9._+-]+$/.test(name)) throw new Error('无效的输出目录名');

  let signing = resolveWindowsSigningOptions(false);
  if (plan.signWindows) {
    if (!windows) throw new Error('--sign-windows 仅支持在 Windows 上使用');
    signing = resolveWindowsSigningOptions(true, process.env);
  }
  let signtool;
  if (signing.enabled) {
    signtool = findWindowsSigntool(process.env);
    assertExistingWindowsCertificate(signing.certificateThumbprint, process.env);
  }
  const outputBase = resolveWindowsReleaseOutput({
    root,
    version,
    explicitOutputDir: plan.outputDir,
    platform: process.platform,
    isPathLow: file => inspectWindowsPathsLow([file])[0],
  });
  console.log('功能', plan.features.join(', '), '\n产物', plan.targets.join(', '),
    '\n内置 yt-dlp', plan.bundled ? '是' : '否', '\n输出', path.join(outputBase, name + '.zip'),
    '\nWindows 签名', signing.enabled ? '已显式启用（SHA256 + 时间戳）' : '未签名（默认）');
  if (plan.dryRun) return;

  prepareReleaseOutputBase(outputBase);
  assertReplaceableReleaseOutput(outputBase, name);
  const targetDir = path.join(root, '.scratch', windows && signing.enabled ? 'package-target-signed' : 'package-target');
  const releaseDir = path.join(targetDir, 'release');
  fs.mkdirSync(targetDir, { recursive: true });
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir, MERIDIAN_PACKAGE_FEATURES: plan.features.join(',') };
  if (signtool) env.TAURI_WINDOWS_SIGNTOOL_PATH = signtool;
  const flags = cargoFeatures(plan.features);
  const desktop = plan.targets.some(t => t !== 'server');
  if (!plan.skipInstall) run('pnpm', ['install', '--frozen-lockfile'], env);
  if (plan.bundled) run(process.execPath, ['scripts/setup-tools.mjs', '--verify-only'], env);
  if (!windows && plan.bundled) fs.chmodSync(path.join(root, 'resources/bin', tool), 0o755);
  run('pnpm', ['build:web'], env);
  if (plan.runTests) {
    const packages = desktop ? [] : ['--exclude', 'meridian-desktop'];
    // Direct cargo test does not receive the CLI's --config patch.
    const testEnv = plan.bundled ? env : { ...env, TAURI_CONFIG: '{"bundle":{"resources":null}}' };
    run('cargo', ['test', '--locked', '--workspace', ...packages, ...flags], testEnv);
  }
  if (plan.targets.includes('server')) {
    run('cargo', ['build', '--locked', '--release', '-p', 'meridian-server', ...flags], env);
  }
  let installer;
  if (desktop) {
    const { config, bundles } = desktopPlan(
      plan,
      windows,
      plan.targets.includes('installer') ? signing : undefined,
    );
    const configPath = '.scratch/tauri-' + plan.features.join('-') + (plan.bundled ? '-bundled' : '')
      + (windows && signing.enabled ? '-signed' : '') + '.json';
    if (!windows && !env.APPLE_SIGNING_IDENTITY) {
      config.bundle.macOS = { signingIdentity: '-' };
      console.log('未指定 Developer ID，将生成本机临时签名测试包。');
    }
    fs.writeFileSync(path.join(root, configPath), JSON.stringify(config));
    const start = Date.now();
    try {
      run('pnpm', ['--dir', 'apps/desktop', 'tauri', 'build', '--config', '../../' + configPath,
        ...bundles, '--', '--locked', ...flags], env);
    } finally {
      if (windows && signing.enabled) fs.rmSync(path.join(root, configPath), { force: true });
    }
    if (!windows) {
      const app = path.join(releaseDir, 'bundle/macos/Meridian.app');
      run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], env);
      run('lipo', [path.join(app, 'Contents/MacOS/meridian-desktop'), '-verify_arch', arch === 'x64' ? 'x86_64' : arch], env);
    }
    if (plan.targets.includes('installer')) {
      const dir = path.join(releaseDir, 'bundle', windows ? 'nsis' : 'dmg');
      const candidates = fs.readdirSync(dir)
        .filter(file => file.endsWith(windows ? '-setup.exe' : '.dmg'))
        .map(file => path.join(dir, file)).filter(file => fs.statSync(file).mtimeMs >= start - 1000);
      if (candidates.length !== 1) throw new Error('无法确认本次构建的安装包 ' + dir);
      [installer] = candidates;
      if (!windows) run('hdiutil', ['verify', installer], env);
    }
    if (windows) {
      const builtDesktop = path.join(releaseDir, 'meridian-desktop.exe');
      if (signing.enabled) {
        if (installer) {
          verifyWindowsAuthenticode(builtDesktop, signing.certificateThumbprint, env, signtool);
          verifyWindowsAuthenticode(installer, signing.certificateThumbprint, env, signtool);
        }
      } else {
        assertWindowsExecutableUnsigned(builtDesktop, env);
        if (installer) assertWindowsExecutableUnsigned(installer, env);
      }
    }
  }
  collect(plan, name, installer, { outputBase, signing, env, releaseDir });
}

try {
  main(releaseOptions(process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
