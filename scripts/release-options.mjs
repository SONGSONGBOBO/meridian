import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  VISION_PROFILE_ALIASES,
  isAllowedVisionRuntimeRelative,
  normalizeVisionProfile,
  validateVisionRuntimeFileList,
  visionCargoFeatureNames,
  visionProfileRequiresRuntime,
  visionRuntimeManifest,
} from './vision-profiles.mjs';

export const optionalFeatures = ['downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music'];
export const optInUiFeatures = ['vision'];
export const backendFeatures = ['everything'];
const uiFeatureOrder = [...optionalFeatures, ...optInUiFeatures];
const allFeatures = ['files', ...uiFeatureOrder, ...backendFeatures];
const targets = ['server', 'portable', 'installer'];
export const localVisionRuntime = fileURLToPath(new URL('../.dev/vision/vision-runtime', import.meta.url));

export function availableFeatures(platform = process.platform) {
  return allFeatures.filter(name => name !== 'everything' || platform === 'win32');
}

// The menu and non-interactive builds share the same recipes and validation.
export function releasePresets(platform = process.platform) {
  return [
    { id: 'all', label: '全功能集成版', features: availableFeatures(platform).join(','), profile: 'full' },
    { id: 'standard', label: '标准工作台', features: 'full' },
    { id: 'lite', label: '轻量文件版', features: 'files' },
    { id: 'media', label: '影音工作台', features: 'files,downloads,library,videos,music' },
    { id: 'vision-full', label: '独立视觉训练版', features: 'vision', profile: 'full' },
    { id: 'vision-runtime', label: '独立视觉识别版', features: 'vision', profile: 'runtime' },
  ];
}

function selection(raw, allowed, label) {
  if (raw === 'full') return [...allowed];
  const requested = raw.split(',').map(s => s.trim());
  for (const item of requested) {
    if (!allowed.includes(item)) throw new Error(`未知${label}「${item}」，可选 ${allowed.join(', ')} 或 full`);
  }
  return allowed.filter(item => requested.includes(item));
}

function visionProfileAliasFor(requested) {
  const aliases = [...new Set(requested.filter(item =>
    Object.prototype.hasOwnProperty.call(VISION_PROFILE_ALIASES, item)))];
  if (!aliases.length) return null;
  if (aliases.length > 1) {
    throw new Error(`视觉 profile 别名只能选择一种，实际为 ${aliases.join(', ')}`);
  }
  const [alias] = aliases;
  if (requested.includes('vision')) throw new Error('vision 与视觉配置别名请只选一种');
  return VISION_PROFILE_ALIASES[alias];
}

function parseFeatureSelection(raw = 'full') {
  const tokens = raw.split(',').map(s => s.trim());
  const visionProfile = visionProfileAliasFor(tokens);
  let requested = tokens.map(name => Object.hasOwn(VISION_PROFILE_ALIASES, name) ? 'vision' : name);
  if (requested.includes('full')) {
    const extra = requested.filter(item => item !== 'full');
    if (extra.some(item => !optInUiFeatures.includes(item) && !backendFeatures.includes(item))) {
      throw new Error('full 已包含全部常规功能，可再添加 vision 或 everything');
    }
    requested = ['files', ...optionalFeatures, ...extra];
  }
  const selected = selection(requested.join(','), allFeatures, '功能');
  return {
    features: isVisionStandalone(selected) ? selected : ['files', ...selected.filter(name => name !== 'files')],
    visionProfile,
  };
}

// Always canonicalize the order so equivalent selections share a build directory.
export function featuresFor(raw = 'full') {
  if (raw === 'all') return availableFeatures();
  return parseFeatureSelection(raw).features;
}

export function isVisionStandalone(features) {
  return Array.isArray(features) && features.length === 1 && features[0] === 'vision';
}

export function uiFeatures(features) {
  return ['files', ...uiFeatureOrder].filter(name => features.includes(name));
}

export function validateReleasePlatform(plan, platform = process.platform) {
  if (plan.features.includes('everything') && platform !== 'win32') {
    throw new Error('everything 仅支持 Windows 发布包');
  }
}

function optionalDirectoryValue(value, label) {
  if (value === undefined) return undefined;
  if (!value.trim()) throw new Error(`${label}不能为空`);
  if (value.includes('\0')) throw new Error(`${label}包含无效字符`);
  return value;
}

export function normalizeReleaseArgs(args) {
  const aliases = {
    '-interactive': '--interactive', '-list': '--list', '-help': '--help',
    '-preset': '--preset', '-externalruntime': '--external-runtime',
    '-features': '--features', '-targets': '--targets', '-noytdlp': '--no-ytdlp',
    '-skipinstall': '--skip-install', '-skipserver': '--skip-server',
    '-skipdesktop': '--skip-desktop', '-runtests': '--run-tests', '-dryrun': '--dry-run',
    '-outputdir': '--output-dir', '-signwindows': '--sign-windows',
    '-visionprofile': '--vision-profile',
    '-visionruntimedir': '--vision-runtime-dir',
    '-packagetargetdir': '--package-target-dir',
    '--target-dir': '--package-target-dir',
    '-targetdir': '--package-target-dir',
  };
  return args.filter(arg => arg !== '--').map(arg => aliases[arg.toLowerCase()] ?? arg);
}

export function parseReleaseFlags(args) {
  const { values } = parseArgs({
    args: normalizeReleaseArgs(args),
    options: {
      preset: { type: 'string' }, 'external-runtime': { type: 'boolean' },
      features: { type: 'string' }, targets: { type: 'string' },
      'no-ytdlp': { type: 'boolean' }, 'skip-install': { type: 'boolean' },
      'skip-server': { type: 'boolean' }, 'skip-desktop': { type: 'boolean' },
      'run-tests': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      'output-dir': { type: 'string' }, 'sign-windows': { type: 'boolean' },
      'vision-profile': { type: 'string' },
      'vision-runtime-dir': { type: 'string' },
      'package-target-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  return values;
}

export function releaseOptions(args, { platform = process.platform, runtimeDir = localVisionRuntime } = {}) {
  const values = parseReleaseFlags(args);
  if (values.preset !== undefined && values.features !== undefined) {
    throw new Error('请用 --preset 选择预设，或用 --features 自定义组合，不能同时指定');
  }
  const presetId = values.preset ?? (values.features === 'all' ? 'all' : undefined);
  const preset = releasePresets(platform).find(item => item.id === presetId);
  if (presetId !== undefined && !preset) throw new Error(`未知打包预设「${presetId}」，请用 --list 查看可选项`);
  const outputDir = optionalDirectoryValue(values['output-dir'], '输出目录');
  let visionRuntimeDir = optionalDirectoryValue(
    values['vision-runtime-dir'],
    '视觉运行库目录',
  );
  const packageTargetDir = optionalDirectoryValue(
    values['package-target-dir'],
    '构建目标目录',
  );
  const selectionPlan = parseFeatureSelection(preset?.features ?? values.features);
  const { features } = selectionPlan;
  const aliasProfile = preset?.profile ?? selectionPlan.visionProfile;
  let explicitProfile = null;
  if (values['vision-profile'] !== undefined) {
    const rawProfile = values['vision-profile'].trim();
    if (!rawProfile) throw new Error('视觉 profile 不能为空');
    explicitProfile = normalizeVisionProfile(rawProfile);
  }
  if (aliasProfile && explicitProfile && aliasProfile !== explicitProfile) {
    throw new Error(
      `视觉 profile 冲突：所选配置要求 ${aliasProfile}，--vision-profile 指定 ${explicitProfile}`,
    );
  }
  const visionProfile = explicitProfile ?? aliasProfile ?? null;
  if (visionProfile && !features.includes('vision')) {
    throw new Error('--vision-profile 仅可与包含 vision 功能的构建一起使用');
  }
  const needsRuntime = visionProfile && visionProfileRequiresRuntime(visionProfile);
  if (visionRuntimeDir !== undefined && values['external-runtime']) {
    throw new Error('--external-runtime 与 --vision-runtime-dir 不能同时指定');
  }
  if (!needsRuntime && (visionRuntimeDir !== undefined || values['external-runtime'])) {
    throw new Error('此组合不使用原生视觉运行库，不能指定 --vision-runtime-dir 或 --external-runtime');
  }
  if (preset && needsRuntime && !visionRuntimeDir && !values['external-runtime']
    && platform === 'win32' && existsSync(runtimeDir)) visionRuntimeDir = runtimeDir;
  const selected = selection(values.targets ?? (preset ? 'portable' : 'full'), targets, '产物')
    .filter(name => name === 'server' ? !values['skip-server'] : !values['skip-desktop']);
  if (!selected.length) throw new Error('请至少选择一种构建目标');
  const bundled = features.includes('downloads') && !values['no-ytdlp'];
  const isDefaultFull = !features.includes('everything') && !features.includes('vision')
    && optionalFeatures.every(name => features.includes(name));
  const integrated = visionProfile === 'full' && availableFeatures(platform).every(name => features.includes(name));
  const suffixFeatures = features.flatMap(name =>
    name === 'vision' && visionProfile ? ['vision', visionProfile] : [name]);
  const suffix = [
    integrated ? 'all' : isDefaultFull ? '' : suffixFeatures.join('-'),
    features.includes('downloads') && !bundled ? 'external' : '',
    needsRuntime && !visionRuntimeDir ? 'no-runtime' : '',
    selected.length === targets.length ? '' : selected.join('-'),
  ].filter(Boolean).map(name => '-' + name).join('');
  return {
    features, visionProfile, targets: selected, bundled, suffix,
    skipInstall: values['skip-install'], runTests: values['run-tests'],
    dryRun: values['dry-run'], help: values.help,
    outputDir, visionRuntimeDir, packageTargetDir,
    signWindows: values['sign-windows'] === true,
  };
}

export function cargoFeatures(features, visionProfile = null) {
  const profile = normalizeVisionProfile(visionProfile);
  const extras = visionCargoFeatureNames(profile);
  if (profile && !features.includes('vision')) {
    throw new Error('视觉 profile 需要包含 vision 功能');
  }
  if (isVisionStandalone(features)) {
    return ['--no-default-features', '--features', ['vision-standalone', ...extras].join(',')];
  }
  let optional = features.filter(name => name !== 'files');
  if (extras.length) {
    const visionIndex = optional.indexOf('vision');
    if (visionIndex < 0) throw new Error('视觉 profile 需要包含 vision 功能');
    optional = [
      ...optional.slice(0, visionIndex + 1),
      ...extras,
      ...optional.slice(visionIndex + 1),
    ];
  }
  return ['--no-default-features', ...(optional.length ? ['--features', optional.join(',')] : [])];
}

export function releaseManifest(plan, name, signing, { visionRuntimeFiles = [] } = {}) {
  const visionProfile = normalizeVisionProfile(plan.visionProfile);
  if (visionProfile && !plan.features.includes('vision')) {
    throw new Error('视觉 profile 需要包含 vision 功能');
  }
  return {
    name,
    features: plan.features,
    visionProfile,
    visionRuntime: plan.features.includes('vision')
      ? visionRuntimeManifest(visionProfile, visionRuntimeFiles)
      : null,
    targets: plan.targets,
    bundledYtDlp: plan.bundled,
    everything: plan.features.includes('everything'),
    signing,
  };
}

export function desktopProductName(features) {
  return isVisionStandalone(features) ? 'Meridian Vision' : 'Meridian';
}

export function tauriResourceSourceKey(source) {
  return path.resolve(source).split(path.sep).join('/');
}

function standaloneWindows() {
  const configPath = new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const windows = config?.app?.windows;
  if (!Array.isArray(windows) || !windows.length) {
    throw new Error('tauri.conf.json 缺少窗口配置');
  }
  return windows.map(window => ({ ...window, title: 'Meridian Vision' }));
}

export function desktopPlan(
  { features, targets, bundled, visionProfile = null },
  windows,
  windowsSigning,
  visionRuntimeFiles = [],
) {
  const standalone = isVisionStandalone(features);
  const profile = normalizeVisionProfile(visionProfile);
  const installer = targets.includes('installer');
  const bundles = windows
    ? (installer ? ['--bundles', 'nsis'] : ['--no-bundle'])
    : ['--bundles', installer ? 'app,dmg' : 'app'];
  const bundle = bundled && !standalone ? {} : { resources: null };
  const runtimeResources = {};
  if (visionRuntimeFiles.length > 0) {
    if (!profile || !visionProfileRequiresRuntime(profile)) {
      throw new Error('当前视觉 profile 不使用原生运行库，不能指定运行库资源');
    }
    validateVisionRuntimeFileList(
      profile,
      visionRuntimeFiles.map(file => file?.relative),
    );
  }
  for (const file of visionRuntimeFiles) {
    if (!file?.source || !file?.relative || !isAllowedVisionRuntimeRelative(file.relative)) {
      throw new Error(`视觉运行库资源无效：${String(file?.relative ?? '')}`);
    }
    runtimeResources[tauriResourceSourceKey(file.source)] = file.relative;
  }
  if (Object.keys(runtimeResources).length > 0) {
    bundle.resources = runtimeResources;
  }
  if (standalone) {
    bundle.shortDescription = '本机离线视觉标注、训练与识别';
    bundle.longDescription =
      'Meridian Vision 是一个本机离线运行的视觉训练工具，支持图像标注、YOLO 训练与受控识别，不会自动下载模型、安装依赖或上传数据。';
  }
  if (windows && windowsSigning?.enabled) {
    bundle.windows = {
      certificateThumbprint: windowsSigning.certificateThumbprint,
      digestAlgorithm: 'sha256',
      timestampUrl: windowsSigning.timestampUrl,
      tsp: true,
    };
  }
  return {
    config: {
      ...(standalone ? {
        productName: desktopProductName(features),
        identifier: 'com.meridian.vision',
        mainBinaryName: 'meridian-desktop',
        app: { windows: standaloneWindows() },
      } : {}),
      build: {
        beforeBuildCommand: null,
        frontendDist: '../../../.scratch/package-web/' + uiFeatures(features).join('-'),
      },
      // JSON Merge Patch deletes the platform mapping even if yt-dlp exists locally.
      bundle,
    },
    bundles,
  };
}
