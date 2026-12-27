import { parseArgs } from 'node:util';

export const optionalFeatures = ['downloads', 'library', 'clipboard', 'books'];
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
  const selected = selection(raw, ['files', ...optionalFeatures], '功能');
  return ['files', ...selected.filter(name => name !== 'files')];
}

export function releaseOptions(args) {
  const aliases = {
    '-features': '--features', '-targets': '--targets', '-noytdlp': '--no-ytdlp',
    '-skipinstall': '--skip-install', '-skipserver': '--skip-server',
    '-skipdesktop': '--skip-desktop', '-runtests': '--run-tests', '-dryrun': '--dry-run',
  };
  const { values } = parseArgs({
    args: args.filter(arg => arg !== '--').map(arg => aliases[arg.toLowerCase()] ?? arg),
    options: {
      features: { type: 'string' }, targets: { type: 'string' },
      'no-ytdlp': { type: 'boolean' }, 'skip-install': { type: 'boolean' },
      'skip-server': { type: 'boolean' }, 'skip-desktop': { type: 'boolean' },
      'run-tests': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const features = featuresFor(values.features);
  const selected = selection(values.targets ?? 'full', targets, '产物')
    .filter(name => name === 'server' ? !values['skip-server'] : !values['skip-desktop']);
  if (!selected.length) throw new Error('请至少选择一种构建目标');
  const bundled = features.includes('downloads') && !values['no-ytdlp'];
  const suffix = [
    features.length === optionalFeatures.length + 1 ? '' : features.join('-'),
    features.includes('downloads') && !bundled ? 'external' : '',
    selected.length === targets.length ? '' : selected.join('-'),
  ].filter(Boolean).map(name => '-' + name).join('');
  return {
    features, targets: selected, bundled, suffix,
    skipInstall: values['skip-install'], runTests: values['run-tests'],
    dryRun: values['dry-run'], help: values.help,
  };
}

export function cargoFeatures(features) {
  const optional = features.filter(name => name !== 'files');
  return ['--no-default-features', ...(optional.length ? ['--features', optional.join(',')] : [])];
}

export function desktopPlan({ features, targets, bundled }, windows) {
  const installer = targets.includes('installer');
  const bundles = windows
    ? (installer ? ['--bundles', 'nsis'] : ['--no-bundle'])
    : ['--bundles', installer ? 'app,dmg' : 'app'];
  return {
    config: {
      build: {
        beforeBuildCommand: null,
        frontendDist: '../../../.scratch/package-web/' + features.join('-'),
      },
      // JSON Merge Patch deletes the platform mapping even if yt-dlp exists locally.
      bundle: bundled ? {} : { resources: null },
    },
    bundles,
  };
}
