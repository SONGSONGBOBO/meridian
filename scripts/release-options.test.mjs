import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  backendFeatures,
  cargoFeatures,
  desktopProductName,
  desktopPlan,
  featuresFor,
  isVisionStandalone,
  optInUiFeatures,
  optionalFeatures,
  releaseManifest,
  releaseOptions,
  tauriResourceSourceKey,
  uiFeatures,
  validateReleasePlatform,
} from './release-options.mjs';

test('legacy non-interactive builds keep the standard workbench, all targets and yt-dlp', () => {
  const plan = releaseOptions([]);
  assert.deepEqual(plan.features, ['files', 'downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music']);
  assert.deepEqual(plan.targets, ['server', 'portable', 'installer']);
  assert.equal(plan.suffix, '');
  assert.equal(plan.bundled, true);
  assert.deepEqual(desktopPlan(plan, true).config.bundle, {});
});

test('all feature and target subsets have stable distinct outputs and matching desktop resources', () => {
  const outputs = new Set();
  const subsets = names => Array.from({ length: 2 ** names.length }, (_, mask) =>
    names.filter((_, i) => mask & (1 << i)));
  for (const features of subsets(optionalFeatures)) {
    for (const targets of subsets(['server', 'portable', 'installer']).slice(1)) {
      for (const external of features.includes('downloads') ? [true, false] : [false]) {
        const args = ['--features', [...features, 'files'].reverse().join(','), '--targets', targets.join(',')];
        if (external) args.push('--no-ytdlp');
        const plan = releaseOptions(args);
        assert.equal(outputs.has(plan.suffix), false, plan.suffix);
        outputs.add(plan.suffix);
        assert.deepEqual(plan.features, ['files', ...features]);
        assert.deepEqual(plan.targets, targets);
        assert.equal(plan.bundled, features.includes('downloads') && !external);
        assert.deepEqual(cargoFeatures(plan.features), ['--no-default-features',
          ...(features.length ? ['--features', features.join(',')] : [])]);
        for (const windows of [true, false]) {
          const { config, bundles } = desktopPlan(plan, windows);
          assert.equal(config.build.beforeBuildCommand, null);
          assert.ok(config.build.frontendDist.endsWith('/' + plan.features.join('-')));
          assert.equal(config.bundle.resources, plan.bundled ? undefined : null);
          assert.deepEqual(bundles, windows
            ? (targets.includes('installer') ? ['--bundles', 'nsis'] : ['--no-bundle'])
            : ['--bundles', targets.includes('installer') ? 'app,dmg' : 'app']);
        }
      }
    }
  }
});

test('legacy switches and custom selections agree, typos and empty selections fail', () => {
  assert.deepEqual(releaseOptions(['-SkipServer', '-SkipInstall']),
    releaseOptions(['--targets', 'portable,installer', '--skip-install']));
  assert.deepEqual(releaseOptions(['-SkipDesktop', '-Features', 'clipboard,downloads', '-NoYtDlp']),
    releaseOptions(['--targets=server', '--features=downloads,clipboard,files', '--no-ytdlp']));
  for (const args of [['--skip-server', '--skip-desktop'], ['--features', 'files,'],
    ['--features', 'download'], ['--targets', '../'], ['--targets', 'server', '-SkipServer'],
    ['--features', 'full,books'], ['--unknown']]) {
    assert.throws(() => releaseOptions(args));
  }
});

test('music is lazy-selectable without the downloads UI and included in the media preset', () => {
  assert.deepEqual(featuresFor('music'), ['files', 'music']);
  assert.deepEqual(cargoFeatures(featuresFor('music')), ['--no-default-features', '--features', 'music']);
  assert.deepEqual(featuresFor('files'), ['files']);
  assert.ok(releaseOptions(['--preset', 'media']).features.includes('music'));
});

test('videos is independently selectable and legacy feature names stay stable', () => {
  const videos = releaseOptions(['--features', 'videos']);
  assert.deepEqual(videos.features, ['files', 'videos']);
  assert.equal(videos.suffix, '-files-videos');
  assert.deepEqual(cargoFeatures(videos.features), ['--no-default-features', '--features', 'videos']);
  assert.equal(releaseOptions(['--features', 'library']).suffix, '-files-library');
  assert.equal(releaseOptions(['--features', 'books']).suffix, '-files-books');
});

test('everything is opt-in outside default full and the 128 base UI combinations', () => {
  assert.deepEqual(optionalFeatures, ['downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music']);
  assert.deepEqual(optInUiFeatures, ['vision']);
  assert.deepEqual(backendFeatures, ['everything']);
  const full = releaseOptions([]);
  assert.equal(full.features.includes('everything'), false);
  assert.equal(full.features.includes('vision'), false);

  const all = releaseOptions([
    '--features', 'files,everything,mail,videos,books,clipboard,library,downloads,music',
  ]);
  assert.deepEqual(all.features, [
    'files', 'downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music', 'everything',
  ]);
  assert.equal(all.suffix, '-files-downloads-library-clipboard-books-videos-mail-music-everything');
  assert.equal(all.bundled, true);
  assert.deepEqual(cargoFeatures(all.features), [
    '--no-default-features', '--features', 'downloads,library,clipboard,books,videos,mail,music,everything',
  ]);
  assert.deepEqual(uiFeatures(all.features), full.features);
  assert.equal(
    desktopPlan(all, true).config.build.frontendDist,
    '../../../.scratch/package-web/files-downloads-library-clipboard-books-videos-mail-music',
  );
  assert.deepEqual(releaseManifest(all, 'Meridian-test', 'unsigned'), {
    name: 'Meridian-test',
    features: all.features,
    visionProfile: null,
    visionRuntime: null,
    targets: all.targets,
    bundledYtDlp: true,
    everything: true,
    signing: 'unsigned',
  });
  assert.equal(releaseManifest(full, 'Meridian-full', 'unsigned').everything, false);

  const explicit = releaseOptions([
    '--features', 'files,videos,everything', '--targets', 'server,portable',
  ]);
  assert.deepEqual(explicit.features, ['files', 'videos', 'everything']);
  assert.deepEqual(explicit.targets, ['server', 'portable']);
  assert.equal(explicit.suffix, '-files-videos-everything-server-portable');
  assert.equal(explicit.bundled, false);
  assert.deepEqual(cargoFeatures(explicit.features), [
    '--no-default-features', '--features', 'videos,everything',
  ]);
  assert.equal(
    desktopPlan(explicit, true).config.build.frontendDist,
    '../../../.scratch/package-web/files-videos',
  );
  assert.doesNotThrow(() => validateReleasePlatform(explicit, 'win32'));
  assert.throws(() => validateReleasePlatform(explicit, 'darwin'), /Windows/);
  assert.deepEqual(releaseOptions(['--features', 'full,everything']), all);
  assert.deepEqual(releaseOptions(['--features', 'full,vision,everything']).features,
    [...full.features, 'vision', 'everything']);
});

test('vision is explicit outside full and composes with everything', () => {
  assert.deepEqual(featuresFor('videos'), ['files', 'videos']);
  assert.deepEqual(featuresFor('vision'), ['vision']);
  assert.deepEqual(featuresFor('vision,vision'), ['vision']);
  assert.deepEqual(featuresFor('files,vision'), ['files', 'vision']);
  assert.deepEqual(featuresFor('videos,vision'), ['files', 'videos', 'vision']);
  assert.deepEqual(featuresFor('vision,everything'), ['files', 'vision', 'everything']);

  const filesVision = releaseOptions(['--features', 'files,vision']);
  assert.deepEqual(filesVision.features, ['files', 'vision']);
  assert.equal(filesVision.suffix, '-files-vision');
  assert.deepEqual(cargoFeatures(filesVision.features), [
    '--no-default-features', '--features', 'vision',
  ]);
  assert.equal(releaseOptions(['--features', 'videos']).suffix, '-files-videos');

  const fullVision = releaseOptions(['--features', 'full,vision']);
  assert.deepEqual(fullVision.features, [
    'files', 'downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music', 'vision',
  ]);
  assert.equal(fullVision.suffix, '-files-downloads-library-clipboard-books-videos-mail-music-vision');
  assert.deepEqual(cargoFeatures(fullVision.features), [
    '--no-default-features', '--features', 'downloads,library,clipboard,books,videos,mail,music,vision',
  ]);
  assert.deepEqual(uiFeatures(fullVision.features), fullVision.features);
  assert.equal(
    desktopPlan(fullVision, true).config.build.frontendDist,
    '../../../.scratch/package-web/files-downloads-library-clipboard-books-videos-mail-music-vision',
  );
  assert.equal(desktopPlan(fullVision, true).config.identifier, undefined);
  assert.equal(desktopPlan(fullVision, true).config.productName, undefined);

  const withEverything = releaseOptions([
    '--features', 'files,vision,everything', '--targets', 'server',
  ]);
  assert.deepEqual(withEverything.features, ['files', 'vision', 'everything']);
  assert.equal(withEverything.suffix, '-files-vision-everything-server');
  assert.deepEqual(cargoFeatures(withEverything.features), [
    '--no-default-features', '--features', 'vision,everything',
  ]);
  assert.doesNotThrow(() => validateReleasePlatform(withEverything, 'win32'));
  assert.throws(() => validateReleasePlatform(withEverything, 'darwin'), /Windows/);
});

test('vision alone is standalone with its own resources, targets and desktop identity', () => {
  assert.equal(isVisionStandalone(['vision']), true);
  assert.equal(isVisionStandalone(['files', 'vision']), false);
  assert.equal(desktopProductName(['vision']), 'Meridian Vision');
  assert.equal(desktopProductName(['files', 'vision']), 'Meridian');

  const standalone = releaseOptions(['--features', 'vision']);
  assert.deepEqual(standalone.features, ['vision']);
  assert.deepEqual(standalone.targets, ['server', 'portable', 'installer']);
  assert.equal(standalone.suffix, '-vision');
  assert.equal(standalone.bundled, false);
  assert.deepEqual(cargoFeatures(standalone.features), [
    '--no-default-features', '--features', 'vision-standalone',
  ]);
  assert.deepEqual(uiFeatures(standalone.features), ['vision']);
  assert.deepEqual(standalone, releaseOptions(['--features', 'vision,vision']));
  assert.deepEqual(standalone, releaseOptions(['--features', 'vision', '--no-ytdlp']));
  assert.deepEqual(releaseManifest(standalone, 'Meridian-vision', 'unsigned'), {
    name: 'Meridian-vision',
    features: ['vision'],
    visionProfile: null,
    visionRuntime: null,
    targets: ['server', 'portable', 'installer'],
    bundledYtDlp: false,
    everything: false,
    signing: 'unsigned',
  });

  const targetCases = [
    [undefined, '-vision'],
    ['server', '-vision-server'],
    ['portable', '-vision-portable'],
    ['installer', '-vision-installer'],
    ['server,portable', '-vision-server-portable'],
    ['server,installer', '-vision-server-installer'],
    ['portable,installer', '-vision-portable-installer'],
  ];
  for (const [targets, suffix] of targetCases) {
    const args = ['--features', 'vision'];
    if (targets) args.push('--targets', targets);
    const plan = releaseOptions(args);
    assert.equal(plan.suffix, suffix);
  }

  const base = JSON.parse(readFileSync(
    new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url),
    'utf8',
  ));
  for (const windows of [true, false]) {
    const { config, bundles } = desktopPlan(standalone, windows);
    assert.equal(config.productName, 'Meridian Vision');
    assert.equal(config.identifier, 'com.meridian.vision');
    assert.equal(config.mainBinaryName, 'meridian-desktop');
    assert.equal(config.build.beforeBuildCommand, null);
    assert.equal(config.build.frontendDist, '../../../.scratch/package-web/vision');
    assert.deepEqual(
      config.app.windows,
      base.app.windows.map(window => ({ ...window, title: 'Meridian Vision' })),
    );
    assert.equal(config.bundle.resources, null);
    assert.equal(config.bundle.shortDescription, '本机离线视觉标注、训练与识别');
    assert.match(config.bundle.longDescription, /Meridian Vision/);
    assert.doesNotMatch(JSON.stringify(config.bundle), /yt-dlp|局域网文件/);
    assert.deepEqual(bundles, windows
      ? ['--bundles', 'nsis']
      : ['--bundles', 'app,dmg']);
  }
  assert.doesNotThrow(() => validateReleasePlatform(standalone, 'darwin'));

  const regular = desktopPlan(releaseOptions([]), true).config;
  assert.equal(regular.productName, undefined);
  assert.equal(regular.identifier, undefined);
  assert.equal(regular.mainBinaryName, undefined);
  assert.equal(regular.app, undefined);
});

const visionProfileCases = [
  ['label', []],
  ['inference', ['vision-onnx']],
  ['train-rust', ['vision-burn']],
  ['train-python', []],
  ['full', ['vision-onnx', 'vision-burn']],
  ['runtime', ['vision-onnx']],
];

test('vision profile aliases map to standalone vision with distinct names and Cargo flags', () => {
  for (const [profile, extraFeatures] of visionProfileCases) {
    const alias = `vision-${profile}`;
    const plan = releaseOptions(['--features', alias]);
    assert.deepEqual(plan.features, ['vision']);
    assert.equal(plan.visionProfile, profile);
    assert.equal(plan.suffix, `-vision-${profile}` + (extraFeatures.length ? '-no-runtime' : ''));
    assert.equal(plan.bundled, false);
    assert.equal(isVisionStandalone(plan.features), true);
    assert.equal(desktopProductName(plan.features), 'Meridian Vision');
    assert.deepEqual(cargoFeatures(plan.features, plan.visionProfile), [
      '--no-default-features',
      '--features',
      ['vision-standalone', ...extraFeatures].join(','),
    ]);
    assert.deepEqual(plan, releaseOptions(['--features', 'vision', '--vision-profile', profile]));
    assert.deepEqual(plan, releaseOptions(['--features', alias, '--vision-profile', profile]));
    assert.deepEqual(plan, releaseOptions(['--features', `${alias},${alias}`]));
  }
  assert.equal(
    releaseOptions(['--features', 'vision-inference', '--targets', 'server']).suffix,
    '-vision-inference-no-runtime-server',
  );
  assert.equal(
    releaseOptions(['--features', 'vision-full']).features.includes('files'),
    false,
  );
});

test('vision profile options reject conflicts and invalid combinations', () => {
  for (const args of [
    ['--features', 'vision-label', '--vision-profile', 'inference'],
    ['--features', 'vision-inference', '--vision-profile', 'full'],
    ['--features', 'vision-label,vision'],
    ['--features', 'vision-label,vision-inference'],
    ['--features', 'files', '--vision-profile', 'inference'],
    ['--features', 'vision', '--vision-profile', 'unknown'],
    ['--features', 'vision', '--vision-profile', ''],
    ['--features', 'label'],
    ['--features', 'vision', '--vision-runtime-dir', '.'],
    ['--features', 'vision-label', '--vision-runtime-dir', '.'],
    ['--features', 'vision-train-python', '--vision-runtime-dir', '.'],
    ['--features', 'vision-inference', '--vision-runtime-dir', ''],
  ]) {
    assert.throws(() => releaseOptions(args), undefined, args.join(' '));
  }
  assert.throws(
    () => releaseOptions(['--features', 'vision-label', '--vision-profile', 'inference']),
    /冲突/,
  );
  assert.throws(
    () => releaseOptions(['--features', 'files,vision-label,vision-inference']),
    /只能选择一种/,
  );
  assert.throws(
    () => releaseOptions(['--features', 'vision', '--vision-runtime-dir', '.']),
    /--vision-runtime-dir/,
  );
});

test('vision profile composes with integrated builds while legacy full,vision stays stable', () => {
  for (const [profile] of visionProfileCases) {
    const manual = releaseOptions(['--features', 'files,vision', '--vision-profile', profile]);
    assert.deepEqual(releaseOptions(['--features', 'vision-' + profile + ',files']), manual);
    assert.deepEqual(releaseOptions(['--features', 'full,vision-' + profile]),
      releaseOptions(['--features', 'full,vision', '--vision-profile', profile]));
  }
  const legacy = releaseOptions(['--features', 'files,vision']);
  assert.equal(legacy.visionProfile, null);
  assert.equal(legacy.suffix, '-files-vision');
  assert.deepEqual(cargoFeatures(legacy.features, legacy.visionProfile), [
    '--no-default-features', '--features', 'vision',
  ]);

  const inferred = releaseOptions([
    '--features', 'files,vision', '--vision-profile', 'inference',
  ]);
  assert.equal(inferred.visionProfile, 'inference');
  assert.equal(inferred.suffix, '-files-vision-inference-no-runtime');
  assert.deepEqual(inferred.features, ['files', 'vision']);
  assert.deepEqual(cargoFeatures(inferred.features, inferred.visionProfile), [
    '--no-default-features', '--features', 'vision,vision-onnx',
  ]);
  assert.equal(desktopProductName(inferred.features), 'Meridian');

  const fullVision = releaseOptions([
    '--features', 'full,vision', '--vision-profile', 'full',
  ], { platform: 'win32' });
  assert.deepEqual(fullVision.features, [
    'files', 'downloads', 'library', 'clipboard', 'books', 'videos', 'mail', 'music', 'vision',
  ]);
  assert.equal(
    fullVision.suffix,
    '-files-downloads-library-clipboard-books-videos-mail-music-vision-full-no-runtime',
  );
  assert.deepEqual(cargoFeatures(fullVision.features, fullVision.visionProfile), [
    '--no-default-features',
    '--features',
    'downloads,library,clipboard,books,videos,mail,music,vision,vision-onnx,vision-burn',
  ]);

  const withEverything = releaseOptions([
    '--features', 'files,vision,everything',
    '--vision-profile', 'full',
    '--targets', 'server',
  ]);
  assert.equal(withEverything.suffix, '-files-vision-full-everything-no-runtime-server');
  assert.deepEqual(cargoFeatures(withEverything.features, withEverything.visionProfile), [
    '--no-default-features',
    '--features',
    'vision,vision-onnx,vision-burn,everything',
  ]);
});

test('vision runtime profiles support external and bundled manifest resources', () => {
  const inference = releaseOptions(['--features', 'vision-inference']);
  assert.deepEqual(releaseManifest(inference, 'Meridian-inference', 'unsigned'), {
    name: 'Meridian-inference',
    features: ['vision'],
    visionProfile: 'inference',
    visionRuntime: { mode: 'external', files: [] },
    targets: ['server', 'portable', 'installer'],
    bundledYtDlp: false,
    everything: false,
    signing: 'unsigned',
  });
  const root = path.resolve('fixtures');
  const runtimeFiles = [
    {
      source: path.join(root, 'onnxruntime.dll'),
      relative: 'vision-runtime/onnxruntime.dll',
    },
    {
      source: path.join(root, 'DirectML.dll'),
      relative: 'vision-runtime/DirectML.dll',
    },
    {
      source: path.join(root, 'ocr', 'ch_PP-OCRv4_det_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_PP-OCRv4_det_infer.onnx',
    },
    {
      source: path.join(root, 'ocr', 'ch_ppocr_mobile_v2.0_cls_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_ppocr_mobile_v2.0_cls_infer.onnx',
    },
    {
      source: path.join(root, 'ocr', 'ch_PP-OCRv4_rec_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_PP-OCRv4_rec_infer.onnx',
    },
  ];
  const manifest = releaseManifest(inference, 'Meridian-inference', 'unsigned', {
    visionRuntimeFiles: runtimeFiles,
  });
  assert.deepEqual(manifest.visionRuntime, {
    mode: 'bundled',
    files: runtimeFiles.map(file => file.relative),
  });
  assert.throws(() => releaseManifest(inference, 'Meridian-inference', 'unsigned', {
    visionRuntimeFiles: [
      ...runtimeFiles,
      {
        source: path.join(root, 'ocr', 'notes.txt'),
        relative: 'vision-runtime/ocr/notes.txt',
      },
    ],
  }), /白名单/);
  const trainRust = releaseOptions([
    '--features', 'vision-train-rust', '--vision-runtime-dir', 'fixtures',
  ]);
  assert.throws(() => releaseManifest(trainRust, 'Meridian-train-rust', 'unsigned', {
    visionRuntimeFiles: [
      { source: path.join(root, 'DirectML.dll'), relative: 'vision-runtime/DirectML.dll' },
      {
        source: path.join(root, 'meridian-vision-burn.exe'),
        relative: 'vision-runtime/meridian-vision-burn.exe',
      },
    ],
  }), /不应包含 ONNX/);
  assert.equal(releaseManifest(releaseOptions(['--features', 'vision-label']), 'x', 'unsigned')
    .visionRuntime, null);
  assert.equal(
    releaseOptions(['--features', 'vision-full', '--vision-runtime-dir', 'some-dir'])
      .visionRuntimeDir,
    'some-dir',
  );
});

test('installer config maps selected runtime files to vision-runtime Tauri resources', () => {
  const plan = releaseOptions([
    '--features', 'vision-inference', '--vision-runtime-dir', 'fixtures',
  ]);
  const root = path.resolve('fixtures');
  const runtimeFiles = [
    {
      source: path.join(root, 'onnxruntime.dll'),
      relative: 'vision-runtime/onnxruntime.dll',
    },
    {
      source: path.join(root, 'DirectML.dll'),
      relative: 'vision-runtime/DirectML.dll',
    },
    {
      source: path.join(root, 'ocr', 'ch_PP-OCRv4_det_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_PP-OCRv4_det_infer.onnx',
    },
    {
      source: path.join(root, 'ocr', 'ch_ppocr_mobile_v2.0_cls_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_ppocr_mobile_v2.0_cls_infer.onnx',
    },
    {
      source: path.join(root, 'ocr', 'ch_PP-OCRv4_rec_infer.onnx'),
      relative: 'vision-runtime/ocr/ch_PP-OCRv4_rec_infer.onnx',
    },
  ];
  const { config, bundles } = desktopPlan(plan, true, undefined, runtimeFiles);
  assert.deepEqual(config.bundle.resources, Object.fromEntries(
    runtimeFiles.map(file => [tauriResourceSourceKey(file.source), file.relative]),
  ));
  assert.equal(
    config.bundle.resources[tauriResourceSourceKey(runtimeFiles[0].source)],
    'vision-runtime/onnxruntime.dll',
  );
  assert.deepEqual(bundles, ['--bundles', 'nsis']);
  assert.equal(desktopPlan(plan, true).config.bundle.resources, null);
  assert.throws(() => desktopPlan(plan, true, undefined, [
    { source: runtimeFiles[0].source, relative: '../evil.dll' },
  ]), /白名单/);
});

test('all 256 UI subsets with backend off or on keep distinct output names', () => {
  const uiFeaturesList = [...optionalFeatures, ...optInUiFeatures];
  const subsets = names => Array.from({ length: 2 ** names.length }, (_, mask) =>
    names.filter((_, index) => mask & (1 << index)));
  const outputs = new Set();
  let variants = 0;
  for (const ui of subsets(uiFeaturesList)) {
    for (const everything of [false, true]) {
      const requested = ['files', ...ui, ...(everything ? ['everything'] : [])];
      for (const targets of subsets(['server', 'portable', 'installer']).slice(1)) {
        const plan = releaseOptions([
          '--features', requested.join(','), '--targets', targets.join(','),
        ]);
        const key = plan.suffix + '|' + plan.targets.join(',');
        assert.equal(outputs.has(key), false, key);
        outputs.add(key);
        variants++;
        const isDefaultFull = !everything && !ui.includes('vision')
          && ui.length === optionalFeatures.length;
        assert.equal(plan.suffix.startsWith('-files') || isDefaultFull, true);
        const expectedDefaultSuffix = targets.length === 3 ? '' : '-' + targets.join('-');
        assert.equal(plan.suffix === expectedDefaultSuffix, isDefaultFull);
        assert.equal(plan.features.includes('everything'), everything);
        assert.equal(plan.features.includes('vision'), ui.includes('vision'));
      }
    }
  }
  assert.equal(variants, 2 * 2 ** uiFeaturesList.length * 7);
  assert.equal(outputs.size, variants);
});

test('output directory and explicit Windows signing options parse without becoming defaults', () => {
  const defaults = releaseOptions([]);
  assert.equal(defaults.outputDir, undefined);
  assert.equal(defaults.signWindows, false);

  const explicit = releaseOptions([
    '--output-dir', '../releases/meridian/0.2.0', '--sign-windows',
  ]);
  assert.equal(explicit.outputDir, '../releases/meridian/0.2.0');
  assert.equal(explicit.signWindows, true);
  assert.equal(explicit.visionProfile, null);
  assert.equal(explicit.visionRuntimeDir, undefined);
  assert.equal(explicit.packageTargetDir, undefined);
  assert.deepEqual(
    releaseOptions(['-OutputDir', 'dist-custom', '-SignWindows']).outputDir,
    'dist-custom',
  );
  assert.equal(
    releaseOptions(['--features', 'vision-inference', '--target-dir', 'vision-target'])
      .packageTargetDir,
    'vision-target',
  );
  assert.throws(() => releaseOptions(['--output-dir', '']), /输出目录不能为空/);
});

test('Windows signing config is attached only when explicitly enabled', () => {
  const plan = releaseOptions(['--features', 'files']);
  assert.equal(desktopPlan(plan, true).config.bundle.windows, undefined);
  const signing = {
    enabled: true,
    certificateThumbprint: 'A'.repeat(40),
    timestampUrl: 'http://timestamp.digicert.com',
  };
  assert.deepEqual(desktopPlan(plan, true, signing).config.bundle.windows, {
    certificateThumbprint: 'A'.repeat(40),
    digestAlgorithm: 'sha256',
    timestampUrl: 'http://timestamp.digicert.com',
    tsp: true,
  });
  assert.equal(desktopPlan(plan, false, signing).config.bundle.windows, undefined);

  const standalone = releaseOptions(['--features', 'vision']);
  const signedStandalone = desktopPlan(standalone, true, signing).config;
  assert.equal(signedStandalone.identifier, 'com.meridian.vision');
  assert.equal(signedStandalone.bundle.resources, null);
  assert.deepEqual(signedStandalone.bundle.windows, {
    certificateThumbprint: 'A'.repeat(40),
    digestAlgorithm: 'sha256',
    timestampUrl: 'http://timestamp.digicert.com',
    tsp: true,
  });
  assert.equal(desktopPlan(standalone, false, signing).config.bundle.windows, undefined);
});

test('package:vision invokes the standalone release entry', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(
    pkg.scripts['package:vision'],
    'node scripts/package-release.mjs --features vision',
  );
});
