// Build or stage an unsigned workbench test package without updating an
// installation, the ordinary Cargo target or a previously issued ZIP.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { desktopPlan } from '../release-options.mjs';
import { assertWindowsExecutableUnsigned } from '../windows-release.mjs';

const { values } = parseArgs({
  options: {
    'stage-only': { type: 'boolean' },
    offline: { type: 'boolean' },
    label: { type: 'string' },
  },
});
const base = resolve(import.meta.dirname, '../..');
const scratch = join(base, '.scratch/vod-std');
const tag =
  values.label ??
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()).replaceAll('-', '');
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64');
if (!/^[0-9]{8}(?:-[a-z0-9]{1,10})?$/.test(tag)) throw Error('Use --label YYYYMMDD or YYYYMMDD-r2');
const out = join(base, 'release/verification', 'Meridian-Online-' + tag + '-windows-x64');
const zip = out + '.zip';
if (existsSync(out) || existsSync(zip))
  throw Error('Test package already exists. Choose a different label.');
const bin = join(scratch, 'rust/release/meridian-desktop.exe');
const options = join(scratch, 'tauri.json');
const env = {
  ...process.env,
  MERIDIAN_PACKAGE_FEATURES: 'files,videos',
  CARGO_TARGET_DIR: join(scratch, 'rust'),
  CARGO_BUILD_JOBS: '3',
  CARGO_PROFILE_RELEASE_LTO: 'off',
  CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '8',
  CARGO_PROFILE_RELEASE_OPT_LEVEL: '2',
};
for (const k of ['MERIDIAN_VISION_PROFILE', 'MERIDIAN_DEV_VISION']) delete env[k];
const { config } = desktopPlan(
  { features: ['files', 'videos'], targets: ['portable'], bundled: false },
  true,
);
config.identifier = 'com.meridian.vodtest';
config.productName = 'Meridian Online';
const command = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: 'inherit', env, windowsHide: true });
if (!values['stage-only']) {
  mkdirSync(scratch, { recursive: true });
  writeFileSync(options, JSON.stringify(config));
  command(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], join(base, 'apps/web'));
  const cargo = [
    '--locked',
    ...(values.offline ? ['--offline'] : []),
    '--no-default-features',
    '--features',
    'videos',
  ];
  command(
    'cargo',
    ['build', '-p', 'meridian-server', '--release', '--bin', 'meridian-server', ...cargo],
    base,
  );
  command(
    process.execPath,
    [
      'node_modules/@tauri-apps/cli/tauri.js',
      'build',
      '--config',
      options,
      '--no-bundle',
      '--',
      ...cargo,
    ],
    join(base, 'apps/desktop'),
  );
}
assert.deepEqual(JSON.parse(readFileSync(options, 'utf8')), JSON.parse(JSON.stringify(config)));
assertWindowsExecutableUnsigned(bin);
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
mkdirSync(join(out, 'examples'), { recursive: true });
const start = '打开在线影视.cmd';
const name = 'meridian-desktop.exe';
copyFileSync(bin, join(out, name));
copyFileSync(
  join(base, 'docs/examples/online-vod-sources.json'),
  join(out, 'examples/online-vod-sources.json'),
);
writeFileSync(
  join(out, start),
  [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'cd /d "%~dp0"',
    'if not defined LOCALAPPDATA exit /b 1',
    'set "MERIDIAN_DATA_DIR=%LOCALAPPDATA%\\Meridian-Online\\workspace"',
    'set "MERIDIAN_ROOT=%LOCALAPPDATA%\\Meridian-Online\\share"',
    'set "WEBVIEW2_USER_DATA_FOLDER=%LOCALAPPDATA%\\Meridian-Online\\WebView2"',
    'set "MERIDIAN_DISABLE_LEGACY_IMPORT=1"',
    'set "MERIDIAN_SKIP_SHARE_RESTORE=1"',
    'set "MERIDIAN_DISABLE_CLIPBOARD=1"',
    'set "MERIDIAN_TOKEN="',
    'start "" "%~dp0meridian-desktop.exe"',
    '',
  ].join('\r\n'),
  'ascii',
);
const lead = [
  '# Meridian Online · Windows x64 点播测试包',
  '',
  '解压后双击「打开在线影视.cmd」，再进入「视频 → 在线影视」。需要已安装 Microsoft Edge WebView2 Runtime。此包未签名，只包含文件与视频功能。',
  '',
  '请用上述启动器打开，以便把本次数据、空共享目录和 WebView2 配置保存在 %LOCALAPPDATA%\\Meridian-Online 下。启动器不导入旧工作区，关闭网络共享自动启动和剪贴板监听。它不安装程序，不替换已有 Meridian。',
  '',
  '点「公开片库」即可选择真实的在线馆藏。也可以在「管理来源 → 批量导入」打开 examples 目录中的 online-vod-sources.json 试多来源合并。播放时需要联网。',
  '',
  '需要手机或电视时，每次启动后在「设置与系统 → 授权设备」手动打开网络共享并配对，再在影视来源编辑页选择可访问的设备。仅在可信局域网中使用。',
  '',
].join('\n');
const help = readFileSync(join(base, 'docs/ONLINE_VIDEO.md'), 'utf8').split('\n开发接口见')[0];
writeFileSync(join(out, 'README.md'), lead + '\n' + help);
const files = [name, start, 'README.md', 'examples/online-vod-sources.json'];
writeFileSync(
  join(out, 'SHA256SUMS.txt'),
  files.map((p) => digest(join(out, p)) + '  ' + p + '\n').join(''),
);
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:VOD_STAGE,$env:VOD_ZIP,[IO.Compression.CompressionLevel]::Optimal,$false,[Text.Encoding]::UTF8)",
  ],
  { env: { ...env, VOD_STAGE: out, VOD_ZIP: zip }, stdio: 'inherit', windowsHide: true },
);
console.log(zip, digest(zip));
