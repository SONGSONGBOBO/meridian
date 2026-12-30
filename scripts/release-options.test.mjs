import test from 'node:test';
import assert from 'node:assert/strict';
import {
  backendFeatures,
  cargoFeatures,
  desktopPlan,
  optionalFeatures,
  releaseManifest,
  releaseOptions,
  uiFeatures,
  validateReleasePlatform,
} from './release-options.mjs';

test('the default release keeps all features, both applications, installer and yt-dlp', () => {
  const plan = releaseOptions([]);
  assert.deepEqual(plan.features, ['files', 'downloads', 'library', 'clipboard', 'books', 'videos']);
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

test('videos is independently selectable and legacy feature names stay stable', () => {
  const videos = releaseOptions(['--features', 'videos']);
  assert.deepEqual(videos.features, ['files', 'videos']);
  assert.equal(videos.suffix, '-files-videos');
  assert.deepEqual(cargoFeatures(videos.features), ['--no-default-features', '--features', 'videos']);
  assert.equal(releaseOptions(['--features', 'library']).suffix, '-files-library');
  assert.equal(releaseOptions(['--features', 'books']).suffix, '-files-books');
});

test('everything is opt-in outside default full and the 32 UI combinations', () => {
  assert.deepEqual(optionalFeatures, ['downloads', 'library', 'clipboard', 'books', 'videos']);
  assert.deepEqual(backendFeatures, ['everything']);
  const full = releaseOptions([]);
  assert.equal(full.features.includes('everything'), false);

  const all = releaseOptions([
    '--features', 'files,everything,videos,books,clipboard,library,downloads',
  ]);
  assert.deepEqual(all.features, [
    'files', 'downloads', 'library', 'clipboard', 'books', 'videos', 'everything',
  ]);
  assert.equal(all.suffix, '-files-downloads-library-clipboard-books-videos-everything');
  assert.equal(all.bundled, true);
  assert.deepEqual(cargoFeatures(all.features), [
    '--no-default-features', '--features', 'downloads,library,clipboard,books,videos,everything',
  ]);
  assert.deepEqual(uiFeatures(all.features), full.features);
  assert.equal(
    desktopPlan(all, true).config.build.frontendDist,
    '../../../.scratch/package-web/files-downloads-library-clipboard-books-videos',
  );
  assert.deepEqual(releaseManifest(all, 'Meridian-test', 'unsigned'), {
    name: 'Meridian-test',
    features: all.features,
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
  assert.throws(() => releaseOptions(['--features', 'full,everything']));
});

test('all 32 UI subsets with backend off or on keep distinct output names', () => {
  const subsets = names => Array.from({ length: 2 ** names.length }, (_, mask) =>
    names.filter((_, index) => mask & (1 << index)));
  const outputs = new Set();
  let variants = 0;
  for (const ui of subsets(optionalFeatures)) {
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
        const isDefaultFull = !everything && ui.length === optionalFeatures.length;
        assert.equal(plan.suffix.startsWith('-files') || isDefaultFull, true);
        const expectedDefaultSuffix = targets.length === 3 ? '' : '-' + targets.join('-');
        assert.equal(plan.suffix === expectedDefaultSuffix, isDefaultFull);
        assert.equal(plan.features.includes('everything'), everything);
      }
    }
  }
  assert.equal(variants, 2 * 2 ** optionalFeatures.length * 7);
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
  assert.deepEqual(
    releaseOptions(['-OutputDir', 'dist-custom', '-SignWindows']).outputDir,
    'dist-custom',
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
});
