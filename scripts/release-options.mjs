import { parseArgs } from 'node:util';

export const optionalFeatures = ['downloads', 'library', 'clipboard', 'books', 'videos'];
export const backendFeatures = ['everything'];
const targets = ['server', 'portable', 'installer'];

function selection(raw, allowed, label) {
  if (raw === 'full') return [...allowed];
  const requested = raw.split(',').map(s => s.trim());
  for (const item of requested) {
    if (!allowed.includes(item)) throw new Error(`未知${label}「${item}」，可选 ${allowed.join(', ')} 或 full`);
  }
  return allowed.filter(item => requested.includes(item));
}

// Always canonicalize the order so equivalent selections share a build directory.
export function featuresFor(raw = 'full') {
  if (raw === 'full') return ['files', ...optionalFeatures];
  const selected = selection(raw, ['files', ...optionalFeatures, ...backendFeatures], '功能');
  return ['files', ...selected.filter(name => name !== 'files')];
}

export function uiFeatures(features) {
  return ['files', ...optionalFeatures].filter(name => features.includes(name));
}

export function validateReleasePlatform(plan, platform = process.platform) {
  if (plan.features.includes('everything') && platform !== 'win32') {
    throw new Error('everything 仅支持 Windows 发布包');
  }
}

export function releaseOptions(args) {
  const aliases = {
    '-features': '--features', '-targets': '--targets', '-noytdlp': '--no-ytdlp',
    '-skipinstall': '--skip-install', '-skipserver': '--skip-server',
    '-skipdesktop': '--skip-desktop', '-runtests': '--run-tests', '-dryrun': '--dry-run',
    '-outputdir': '--output-dir', '-signwindows': '--sign-windows',
  };
  const { values } = parseArgs({
    args: args.filter(arg => arg !== '--').map(arg => aliases[arg.toLowerCase()] ?? arg),
    options: {
      features: { type: 'string' }, targets: { type: 'string' },
      'no-ytdlp': { type: 'boolean' }, 'skip-install': { type: 'boolean' },
      'skip-server': { type: 'boolean' }, 'skip-desktop': { type: 'boolean' },
      'run-tests': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      'output-dir': { type: 'string' }, 'sign-windows': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values['output-dir'] !== undefined && !values['output-dir'].trim()) {
    throw new Error('输出目录不能为空');
  }
  if (values['output-dir'] && values['output-dir'].includes('\0')) {
    throw new Error('输出目录包含无效字符');
  }
  const features = featuresFor(values.features);
  const selected = selection(values.targets ?? 'full', targets, '产物')
    .filter(name => name === 'server' ? !values['skip-server'] : !values['skip-desktop']);
  if (!selected.length) throw new Error('请至少选择一种构建目标');
  const bundled = features.includes('downloads') && !values['no-ytdlp'];
  const isDefaultFull = !features.includes('everything')
    && optionalFeatures.every(name => features.includes(name));
  const suffix = [
    isDefaultFull ? '' : features.join('-'),
    features.includes('downloads') && !bundled ? 'external' : '',
    selected.length === targets.length ? '' : selected.join('-'),
  ].filter(Boolean).map(name => '-' + name).join('');
  return {
    features, targets: selected, bundled, suffix,
    skipInstall: values['skip-install'], runTests: values['run-tests'],
    dryRun: values['dry-run'], help: values.help,
    outputDir: values['output-dir'], signWindows: values['sign-windows'] === true,
  };
}

export function cargoFeatures(features) {
  const optional = features.filter(name => name !== 'files');
  return ['--no-default-features', ...(optional.length ? ['--features', optional.join(',')] : [])];
}

export function releaseManifest(plan, name, signing) {
  return {
    name,
    features: plan.features,
    targets: plan.targets,
    bundledYtDlp: plan.bundled,
    everything: plan.features.includes('everything'),
    signing,
  };
}

export function desktopPlan({ features, targets, bundled }, windows, windowsSigning) {
  const installer = targets.includes('installer');
  const bundles = windows
    ? (installer ? ['--bundles', 'nsis'] : ['--no-bundle'])
    : ['--bundles', installer ? 'app,dmg' : 'app'];
  const bundle = bundled ? {} : { resources: null };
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
