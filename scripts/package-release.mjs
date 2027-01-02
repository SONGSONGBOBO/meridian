#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { menuSummary, presetList, promptRelease, useMenu } from './release-menu.mjs';
import {
  cargoFeatures,
  desktopProductName,
  desktopPlan,
  isVisionStandalone,
  normalizeReleaseArgs,
  releaseManifest,
  releaseOptions,
  validateReleasePlatform,
} from './release-options.mjs';
import {
  copyVisionRuntimeFiles,
  isPythonVisionProfile,
  normalizeVisionProfile,
  resolveVisionRuntimeFiles,
  visionProfileRequiresBurn,
  visionProfileRequiresOnnx,
  visionProfileRequiresRuntime,
  visionPackageToolOptions,
} from './vision-profiles.mjs';
import {
  assertExistingWindowsCertificate,
  assertReplaceableReleaseOutput,
  assertWindowsExecutableUnsigned,
  assertWindowsPathsNormal,
  ensureProjectReleaseEntry,
  findWindowsSigntool,
  prepareReleaseOutputBase,
  publishReleaseVariant,
  resolveWindowsReleaseOutput,
  resolveWindowsSigningOptions,
  signWindowsExecutable,
  verifyWindowsAuthenticode,
} from './windows-release.mjs';
import {
  managedRelease,
  pruneReleaseHistory,
  releaseChannel,
  verifyDistribution,
} from './release-history.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : 'macos';
const ext = windows ? '.exe' : '';
const tool = 'yt-dlp' + ext;
const visionPythonScriptFiles = [
  'common.ps1',
  'setup-env.ps1',
  'start-meridian.ps1',
];
const visionLauncherFile = 'launch-vision.cmd';

// Resolve existing ancestors as well, so an override through a directory junction
// cannot turn a live application into a Cargo target or Vite output directory.
function physicalPath(value) {
  let parent = path.resolve(value);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (parent === next) throw new Error('构建或发布目录不可用：' + value);
    parent = next;
  }
  return path.resolve(fs.realpathSync.native(parent), path.relative(parent, value));
}

export function assertSeparateOutput(projectRoot, target, output) {
  const overlaps = (a, b) => [path.relative(a, b), path.relative(b, a)].some(
    rel => !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep),
  );
  const published = physicalPath(output);
  const build = physicalPath(target);
  const local = sub => physicalPath(path.resolve(projectRoot, sub));
  if (overlaps(build, published) || overlaps(build, local('release'))
      || overlaps(build, local('../releases/meridian/current'))
      || ['target', '.dev', 'apps/web/dist', '.scratch/package-web'].some(sub => overlaps(published, local(sub)))) {
    throw new Error('发布目录不能与开发数据或编译目录重叠');
  }
}

export function resolvePackageTargetDir({
  root: projectRoot,
  explicitDir,
  visionProfile = null,
  signingEnabled = false,
}) {
  const rootPath = path.resolve(projectRoot);
  let target;
  if (explicitDir !== undefined) {
    if (typeof explicitDir !== 'string' || !explicitDir.trim()) {
      throw new Error('构建目标目录不能为空');
    }
    if (explicitDir.includes('\0')) {
      throw new Error('构建目标目录包含无效字符');
    }
    target = path.resolve(rootPath, explicitDir);
  } else if (normalizeVisionProfile(visionProfile)) {
    target = path.join(
      rootPath,
      '.scratch',
      signingEnabled ? 'package-target-vision-signed' : 'package-target-vision',
    );
  } else {
    target = path.join(
      rootPath,
      '.scratch',
      signingEnabled ? 'package-target-signed' : 'package-target',
    );
  }
  if (target === path.parse(target).root) {
    throw new Error('构建目标目录不得为文件系统根目录');
  }
  if (target === rootPath) {
    throw new Error('构建目标目录不得为项目根目录');
  }
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      throw new Error(`构建目标目录拒绝符号链接/重解析点：${target}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`构建目标目录不是文件夹：${target}`);
    }
  }
  return target;
}

export function createBuildEnvironment({
  baseEnv = process.env,
  targetDir,
  plan,
  signtool,
}) {
  const profile = normalizeVisionProfile(plan.visionProfile ?? null);
  const env = {
    ...baseEnv,
    CARGO_TARGET_DIR: targetDir,
    MERIDIAN_PACKAGE_FEATURES: plan.features.join(','),
  };
  if (profile) env.MERIDIAN_VISION_PROFILE = profile;
  else delete env.MERIDIAN_VISION_PROFILE;
  if (signtool) env.TAURI_WINDOWS_SIGNTOOL_PATH = signtool;
  return env;
}

function run(command, args, env) {
  console.log('\n>', command, ...args);
  if (windows && command === 'pnpm') {
    // pnpm can be a .cmd shim. Only pass fixed arguments and canonical feature IDs.
    args = ['/d', '/c', 'pnpm', ...args];
    command = 'cmd.exe';
  }
  execFileSync(command, args, { cwd: root, stdio: 'inherit', env });
}

function runtimeUsageLines(plan, { runtimeBundled, looseRuntime }) {
  const profile = normalizeVisionProfile(plan.visionProfile);
  if (!profile || !visionProfileRequiresRuntime(profile)) return [];
  const components = [];
  if (visionProfileRequiresOnnx(profile)) {
    components.push('vision-runtime/onnxruntime.dll', 'vision-runtime/ocr/');
  }
  if (visionProfileRequiresBurn(profile)) {
    components.push('vision-runtime/meridian-vision-burn.exe');
  }
  if (!runtimeBundled) {
    const lines = [
      '本包未附带视觉原生运行库；请将可信的 vision-runtime/ 目录放在可执行文件同层，包含：'
        + components.join('、') + '。',
      '未随包提供运行库时不会自动下载或联网获取依赖。',
    ];
    if (visionProfileRequiresOnnx(profile)) {
      lines.push(
        'ONNX 可选同层 DLL：DirectML.dll、onnxruntime_providers_shared.dll、onnxruntime_providers_cuda.dll。',
      );
    }
    return lines;
  }
  const lines = [];
  if (looseRuntime) {
    lines.push('本包已在可执行文件同层附带 vision-runtime/ 运行库。');
  }
  if (plan.targets.includes('installer')
    || (!looseRuntime && plan.targets.includes('portable'))) {
    lines.push('已把所选 vision-runtime/ 文件作为 Tauri resources 嵌入应用或安装包。');
  }
  return lines;
}

function usage(plan, name, { runtimeBundled = false, looseRuntime = false } = {}) {
  const standalone = isVisionStandalone(plan.features);
  const appName = desktopProductName(plan.features);
  const profile = normalizeVisionProfile(plan.visionProfile);
  const pythonHelpers = isPythonVisionProfile(profile);
  const lines = [name, '本包功能见 release.json。', ''];
  if (standalone) {
    if (plan.targets.includes('portable')) {
      lines.push(windows
        ? '双击 meridian-desktop.exe 启动 Meridian Vision。'
        : `打开 ${appName}.app，或拖入「应用程序」。`);
    }
    if (plan.targets.includes('installer')) {
      lines.push(windows
        ? '运行 *-setup.exe 安装 Meridian Vision。'
        : `挂载 .dmg 后将 ${appName}.app 拖入「应用程序」。`);
    }
    if (plan.targets.includes('server')) {
      const exe = windows ? '.\\meridian-server.exe' : './meridian-server';
      lines.push(
        '在终端启动本机视觉训练服务，示例',
        exe + ' --data-dir "./vision-data" --host 127.0.0.1 --port 9001',
        '服务只监听 127.0.0.1，仅当前电脑可用。',
      );
    }
    lines.push('');
    if (profile) lines.push(`视觉 profile：${profile}。`);
    if (!pythonHelpers) {
      if (profile === 'label') {
        lines.push('本包为纯标注视觉 profile，不附带 Python 辅助脚本或依赖清单，不会自动寻找 Python 或隐式联网。');
      } else {
        lines.push('本包不附带 Python 辅助脚本或依赖清单，不会自动寻找 Python，也不允许隐式联网获取依赖或模型。');
      }
    } else if (profile === null) {
      lines.push('视觉训练在本机离线运行；首次标注与导出无需 Python，训练与识别使用本机配置的 Python 环境。');
      lines.push('离线旧 run 转换脚本位于 tools/vision/export_onnx.py（依赖同目录 worker/*.py）。');
    } else {
      lines.push('本包附带 Python 辅助脚本与依赖清单，不会自动下载模型、依赖或上传数据。');
      lines.push('离线旧 run 转换脚本位于 tools/vision/export_onnx.py（依赖同目录 worker/*.py）。');
    }
    lines.push(...runtimeUsageLines(plan, { runtimeBundled, looseRuntime }));
    if (profile && visionProfileRequiresBurn(profile)) {
      lines.push('Burn 组件许可文件位于 tools/vision/burn/LICENSE。');
    }
    lines.push('详见 README.md 与 docs/VISION.md。');
    return lines.join(windows ? '\r\n' : '\n') + '\n';
  }
  if (plan.targets.includes('portable')) {
    lines.push(windows
      ? '双击 meridian-desktop.exe 启动。'
      : `打开 ${appName}.app，或拖入「应用程序」。`);
  }
  if (plan.targets.includes('installer')) {
    lines.push(windows
      ? '运行 *-setup.exe 安装。'
      : `挂载 .dmg 后将 ${appName}.app 拖入「应用程序」。`);
  }
  if (plan.targets.includes('server')) {
    const exe = windows ? '.\\meridian-server.exe' : './meridian-server';
    lines.push('在终端启动独立服务，示例',
      exe + ' --root "./share" --data-dir "./data" --host 127.0.0.1 --port 9001',
      '数据目录需位于共享目录之外。局域网访问请指定 --host 0.0.0.0 并使用 --token 设置独立的随机令牌。');
  }
  lines.push('', '本机可浏览本机文件，远程设备只可访问共享目录和已配置的共享路径。');
  if (plan.features.includes('videos')) {
    lines.push('电视直播可在「管理 → 添加来源」导入频道。默认仅主机可见，编辑来源可指定共享设备。',
      '原流 HLS 可直接收看。主机转封装、时移、录像和转码需要 FFmpeg。详见 docs/LIVE_TV.md。');
  }
  if (plan.features.includes('downloads')) {
    lines.push(plan.bundled ? '本包已附带 yt-dlp。' : '本包未附带 yt-dlp。请在「设置 → 媒体工具」下载，或配置 PATH / MERIDIAN_YTDLP。',
      windows ? '可在媒体工具中安装 ffmpeg 与 ffprobe。' : '可用 brew install ffmpeg 安装 ffmpeg 与 ffprobe。');
  }
  if (plan.features.includes('clipboard')) lines.push('剪贴板历史和共享开关可在设置中管理。');
  if (profile) {
    lines.push('', `视觉 profile：${profile}。`);
    lines.push(...runtimeUsageLines(plan, { runtimeBundled, looseRuntime }));
    if (visionProfileRequiresBurn(profile)) {
      lines.push('Burn 组件许可文件位于 tools/vision/burn/LICENSE。');
    }
  }
  if (plan.features.includes('vision') && isPythonVisionProfile(profile)) {
    lines.push('视觉 Python 辅助与离线旧 run 转换脚本位于 tools/vision/（依赖同目录 worker/*.py）。');
  }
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

function collect(
  plan,
  name,
  installer,
  { outputBase, signing, env, releaseDir, visionRuntimeFiles = [] },
) {
  prepareReleaseOutputBase(outputBase);
  assertReplaceableReleaseOutput(outputBase, name);
  const tmp = fs.mkdtempSync(path.join(outputBase, '.package-'));
  const stage = path.join(tmp, name);
  const output = path.join(outputBase, name);
  const previous = path.join(tmp, 'previous');
  const standalone = isVisionStandalone(plan.features);
  const appName = desktopProductName(plan.features);
  const profile = normalizeVisionProfile(plan.visionProfile);
  const pythonHelpers = standalone && isPythonVisionProfile(profile);
  const looseRuntime = visionRuntimeFiles.length > 0
    && (plan.targets.includes('server') || (windows && plan.targets.includes('portable')));
  const copy = (src, dest = path.basename(src)) => {
    if (!fs.existsSync(src)) {
      throw new Error('缺少打包所需文件：' + src);
    }
    const target = path.join(stage, dest);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(src, target);
  };
  let published = false;
  try {
    fs.mkdirSync(stage);
    if (plan.targets.includes('server')) copy(path.join(releaseDir, 'meridian-server' + ext));
    if (plan.targets.includes('portable')) {
      if (windows) copy(path.join(releaseDir, 'meridian-desktop.exe'));
      else run('ditto', [
        path.join(releaseDir, 'bundle/macos', appName + '.app'),
        path.join(stage, appName + '.app'),
      ]);
    }
    if (installer) copy(installer);
    if (looseRuntime) copyVisionRuntimeFiles(visionRuntimeFiles, stage);
    // NSIS, .app and DMG carry their own resources. Only loose executables need this copy.
    if (plan.bundled && (plan.targets.includes('server') || (windows && plan.targets.includes('portable')))) {
      fs.mkdirSync(path.join(stage, 'resources/bin'), { recursive: true });
      copy(path.join(root, 'resources/bin', tool), 'resources/bin/' + tool);
    }
    if (standalone) {
      copy(path.join(root, 'docs/VISION.md'), 'README.md');
      copy(path.join(root, 'LICENSE'));
      copy(path.join(root, 'docs/VISION.md'), 'docs/VISION.md');
      copy(path.join(root, 'docs/VISION_ACTIONS.md'), 'docs/VISION_ACTIONS.md');
      if (pythonHelpers) {
        for (const file of visionPythonScriptFiles) {
          copy(path.join(root, 'scripts/vision', file), `scripts/vision/${file}`);
        }
      }
      copy(
        path.join(root, 'scripts/vision', visionLauncherFile),
        `scripts/vision/${visionLauncherFile}`,
      );
      if (windows && (plan.targets.includes('portable') || plan.targets.includes('server'))) {
        copy(path.join(root, 'scripts/vision', visionLauncherFile), '启动视觉训练.cmd');
      }
    } else {
      for (const file of ['README.md', 'LICENSE']) copy(path.join(root, file));
      if (plan.features.includes('videos')) copy(path.join(root, 'docs/LIVE_TV.md'), 'docs/LIVE_TV.md');
    }
    if (plan.features.includes('vision')) {
      const tools = visionPackageToolOptions(profile);
      for (const relative of tools.required) {
        copy(path.join(root, relative), relative);
      }
      for (const relative of tools.optional) {
        const source = path.join(root, relative);
        if (fs.existsSync(source)) copy(source, relative);
      }
    }
    fs.writeFileSync(
      path.join(stage, '使用说明.txt'),
      '\uFEFF' + usage(plan, name, {
        runtimeBundled: visionRuntimeFiles.length > 0,
        looseRuntime,
      }),
    );
    fs.writeFileSync(
      path.join(stage, 'release.json'),
      JSON.stringify(
        releaseManifest(plan, name, signing.status, { visionRuntimeFiles }),
        null,
        2,
      ) + '\n',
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
      run('codesign', ['--verify', '--deep', '--strict', path.join(stage, appName + '.app')]);
    }
    archive(stage, stage + '.zip');
    if (windows) assertWindowsPathsNormal([stage + '.zip'], '暂存压缩包');
    if (windows) {
      verifyDistribution(stage);
      if (fs.existsSync(output)) verifyDistribution(output);
    }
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
    if (managedRelease(plan)) {
      try {
        pruneReleaseHistory(outputBase, name);
      } catch (error) {
        console.warn('新包已发布，旧版清理未完成。' + error.message);
      }
    }
  } finally {
    // Preserve the previous package if an open file blocked rollback.
    if (!published && (fs.existsSync(previous) || fs.existsSync(previous + '.zip'))) {
      console.warn('上次发布包已保留在 ' + previous);
    } else {
      fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

function printHelp() {
  console.log([
    'pnpm package:release [选项]',
    '  直接运行进入中文菜单。旧版无交互调用保持标准工作台和全部产物。',
    '  --interactive     打开菜单，可加 --dry-run、--output-dir、--skip-install、--run-tests 等',
    '  --list            查看全部方案',
    '  --preset <名称>   选择一个方案，预设默认构建便携桌面版',
    presetList(),
    '  --features <组合> 自定义 files,downloads,library,clipboard,books,videos,mail,music,vision,everything',
    '                    all 等价于 --preset all，full 是旧版标准功能，可追加 vision-full,everything',
    '                    单选 vision 或 vision-* 生成独立版，和其他功能组合时集成进主程序',
    '                    vision 未指定配置时保持传统 Python 功能',
    '                    inference/runtime/label/train-rust 不携带 Python 辅助脚本或要求文件',
    '                    everything 仅 Windows 可选',
    '  --vision-profile <label|inference|train-rust|train-python|full|runtime>',
    '                    为包含 vision 的构建指定 profile；与 vision-* 别名冲突时拒绝',
    '  --vision-runtime-dir <dir>  仅用于 inference/runtime/train-rust/full；白名单收集',
    '                    vision-runtime/onnxruntime.dll（可选 DirectML.dll、onnxruntime_providers_shared.dll、',
    '                    onnxruntime_providers_cuda.dll）、ocr（3 个 .onnx 及可选 ppocr_keys_v1.txt/keys.txt 字典）、',
    '                    vision-runtime/meridian-vision-burn.exe；installer 作为 Tauri resources 嵌入；',
    '                    Windows 预设优先使用项目 .dev/vision/vision-runtime，自定义组合请显式指定',
    '  --external-runtime  不附带运行库，运行时另行提供',
    '  --package-target-dir <dir>  覆盖 Cargo/Tauri 目标目录（别名 --target-dir）；profile 默认 .scratch/package-target-vision',
    '  --targets <组合>  portable,installer,server 可多选，full 全选',
    '  --no-ytdlp      保留下载功能，运行时另行提供 yt-dlp',
    '  --dry-run       仅预览选择和产物路径',
    '  --skip-install  跳过前端依赖安装',
    '  --run-tests     构建前执行 Rust 测试',
    '  --skip-server / --skip-desktop  跳过相应目标',
    '  --output-dir <dir>  覆盖默认的 release/app、release/vision 或 release/variants',
    '  Windows 低完整性项目使用 release 目录联接，实际写入 ../releases/meridian/current/',
    '  指定 --output-dir 或 --dry-run 时不清理历史版本',
    '  --sign-windows  显式启用现有证书签名（SHA256 + 时间戳；默认未签名）',
    '                 证书指纹仅从 MERIDIAN_WINDOWS_CERT_THUMBPRINT 读取',
  ].join('\n'));
}

function prepare(plan, compact = false) {
  if (!windows && process.platform !== 'darwin') throw new Error('发布包需在 Windows 或 macOS 上生成');
  validateReleasePlatform(plan, process.platform);
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const arch = process.arch === 'ia32' ? 'x86' : process.arch;
  const appName = desktopProductName(plan.features);
  const name = 'Meridian-' + version + '-' + platform + '-' + arch + plan.suffix;
  if (!/^[a-zA-Z0-9._+-]+$/.test(name)) throw new Error('无效的输出目录名');
  const visionRuntimeFiles = plan.visionRuntimeDir !== undefined
    ? resolveVisionRuntimeFiles(plan.visionProfile, plan.visionRuntimeDir)
    : [];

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
  const channel = releaseChannel(plan);
  const outputBase = resolveWindowsReleaseOutput({
    root,
    version,
    explicitOutputDir: plan.outputDir,
    channel,
    platform: process.platform,
  });
  const targetDir = resolvePackageTargetDir({
    root,
    explicitDir: plan.packageTargetDir,
    visionProfile: plan.visionProfile,
    signingEnabled: windows && signing.enabled,
  });
  assertSeparateOutput(root, targetDir, outputBase);
  const visibleBase = plan.outputDir ? outputBase : path.join(root, 'release', channel);
  const flags = cargoFeatures(plan.features, plan.visionProfile);
  const profileSummary = plan.visionProfile
    ?? (plan.features.includes('vision') ? 'legacy-python' : 'none');
  console.log('应用', appName);
  if (compact) console.log(menuSummary(plan));
  else console.log('功能', plan.features.join(', '), '\n产物', plan.targets.join(', '));
  if (plan.features.includes('vision')) {
    if (!compact) console.log('视觉配置', profileSummary);
    if (visionRuntimeFiles.length) {
      console.log('视觉运行库', `随包提供 ${visionRuntimeFiles.length} 个文件`, plan.visionRuntimeDir);
      if (!compact) console.log('运行库清单', visionRuntimeFiles.map(file => file.relative).join(', '));
    } else if (visionProfileRequiresRuntime(plan.visionProfile)) {
      console.log('视觉运行库外置，使用前需另行提供。');
    }
    if (isPythonVisionProfile(plan.visionProfile)) console.log('Python 训练需另配解释器和依赖。');
  }
  if (plan.features.includes('everything')) console.log('Everything 仅包含适配器，需另配软件和 SDK DLL。');
  if (plan.features.includes('downloads')) console.log('内置 yt-dlp', plan.bundled ? '是' : '否');
  if (!compact) {
    console.log('Cargo 功能参数', flags.join(' '), '\n构建目标目录', targetDir,
      '\n构建环境 MERIDIAN_VISION_PROFILE', plan.visionProfile ?? '(未设置)');
    if (visibleBase !== outputBase) console.log('Windows 发布存储位置', outputBase);
  }
  if (windows) console.log('Windows 签名', signing.enabled ? '已显式启用（SHA256 + 时间戳）' : '未签名（默认）');
  console.log('输出', path.join(visibleBase, name + '.zip'));
  if (plan.dryRun) console.log('仅预览，不编译、不发布、不清理。');
  return { plan, name, appName, arch, outputBase, visibleBase, targetDir, flags, signing, signtool, visionRuntimeFiles };
}

function build({
  plan, name, appName, arch, outputBase, visibleBase, targetDir, flags, signing, signtool, visionRuntimeFiles,
}) {
  prepareReleaseOutputBase(outputBase);
  if (!plan.outputDir) ensureProjectReleaseEntry(root, outputBase);
  assertReplaceableReleaseOutput(outputBase, name);
  if (windows && fs.existsSync(path.join(outputBase, name))) verifyDistribution(path.join(outputBase, name));
  const releaseDir = path.join(targetDir, 'release');
  fs.mkdirSync(targetDir, { recursive: true });
  const env = createBuildEnvironment({
    baseEnv: process.env,
    targetDir,
    plan,
    signtool,
  });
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
      visionRuntimeFiles,
    );
    const configStem = plan.features.flatMap(feature =>
      feature === 'vision' && plan.visionProfile
        ? ['vision', plan.visionProfile]
        : [feature]).join('-');
    const configPath = '.scratch/tauri-' + configStem + (plan.bundled ? '-bundled' : '')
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
      const app = path.join(releaseDir, 'bundle/macos', appName + '.app');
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
  collect(plan, name, installer, {
    outputBase,
    signing,
    env,
    releaseDir,
    visionRuntimeFiles,
  });
  if (visibleBase !== outputBase) console.log('项目入口', path.join(visibleBase, name));
}

async function main(argv) {
  const args = normalizeReleaseArgs(argv);
  if (args.includes('--help') || args.includes('-h')) return printHelp();
  if (args.length === 1 && args[0] === '--list') {
    console.log(presetList(), '\n  自定义组合请使用菜单最后一项，或指定 --features 和 --targets。');
    return;
  }
  const prepared = useMenu(args)
    ? await promptRelease(args.filter(arg => arg !== '--interactive'), { preview: plan => prepare(plan, true) })
    : prepare(releaseOptions(args));
  if (prepared && !prepared.plan.dryRun) build(prepared);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryPath === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
