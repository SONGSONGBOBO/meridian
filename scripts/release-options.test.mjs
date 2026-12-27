import test from 'node:test';
import assert from 'node:assert/strict';
import { cargoFeatures, desktopPlan, optionalFeatures, releaseOptions } from './release-options.mjs';

test('the default release keeps all features, both applications, installer and yt-dlp', () => {
  const plan = releaseOptions([]);
  assert.deepEqual(plan.features, ['files', 'downloads', 'library', 'clipboard', 'books']);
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
