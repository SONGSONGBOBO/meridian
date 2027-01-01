import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCleanPlan,
  cleanupArtifacts,
  parseCleanOptions,
} from './clean-artifacts.mjs';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-clean-test-'));
  const touch = (relative, content = 'x') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  touch('target/debug/incremental/session/file.bin', 'incremental');
  touch('target/debug/deps/libdep.rlib', 'dependency');
  touch('target/debug/build/out/file', 'build');
  touch('target/release/incremental/session/file.bin', 'incremental');
  touch('target/release/deps/libdep.rlib', 'dependency');
  touch('.scratch/package-target/release/cache.bin', 'package-deps');
  touch('.scratch/package-target-signed/release/cache.bin', 'signed-package-deps');
  touch('.scratch/package-web/files/index.html', 'web');
  touch('.scratch/review-target/debug/file', 'temp-target');
  touch('.scratch/review-tmp/notes.txt', 'temp');
  touch('.scratch/tauri-vision.json', '{}');
  touch('dist/Meridian-1.0/demo.exe', 'release');
  touch('dist/Meridian-1.0.zip', 'release');
  touch('release/app/Meridian/meridian-desktop.exe', 'running');
  touch('release/vision/Meridian.zip', 'release');
  touch('.dev/desktop/data/meridian.sqlite', 'data');
  touch('apps/web/dist/index.html', 'web');
  return root;
}

test('parseCleanOptions handles flags and rejects unknown arguments', () => {
  assert.deepEqual(parseCleanOptions(['--dry-run', '--all', '--keep-releases']), {
    dryRun: true,
    all: true,
    keepReleases: true,
    help: false,
  });
  assert.throws(() => parseCleanOptions(['--wat']), /未知参数/);
});

test('default plan removes transient data and preserves reusable dependency caches', () => {
  const root = makeFixture();
  try {
    for (const name of ['package-target-vision', 'package-target-vision-signed', 'burn-target']) {
      fs.mkdirSync(path.join(root,'.scratch',name));
    }
    const options = parseCleanOptions([]);
    const plan = buildCleanPlan(root, options);
    const relative = plan.map((item) => item.relative).sort();
    assert.deepEqual(relative, [
      '.scratch/package-web',
      '.scratch/review-target',
      '.scratch/review-tmp',
      '.scratch/tauri-vision.json',
      'apps/web/dist',
      'target/debug/incremental',
      'target/release/incremental',
    ]);
    const preview = cleanupArtifacts({ root, options: { ...options, dryRun: true }, log: () => {} });
    assert.equal(preview.removed.length, 0);
    assert.ok(fs.existsSync(path.join(root, 'target/debug/incremental')));
    assert.ok(fs.existsSync(path.join(root, 'dist')));

    const result = cleanupArtifacts({ root, options, log: () => {} });
    assert.equal(result.failures.length, 0);
    assert.ok(!fs.existsSync(path.join(root, 'target/debug/incremental')));
    assert.ok(!fs.existsSync(path.join(root, 'target/release/incremental')));
    assert.ok(!fs.existsSync(path.join(root, '.scratch/review-target')));
    assert.ok(!fs.existsSync(path.join(root, '.scratch/package-web')));
    assert.ok(fs.existsSync(path.join(root, 'dist')));
    assert.ok(fs.existsSync(path.join(root, 'release/app/Meridian/meridian-desktop.exe')));
    assert.ok(fs.existsSync(path.join(root, 'target/debug/deps/libdep.rlib')));
    assert.ok(fs.existsSync(path.join(root, 'target/debug/build/out/file')));
    assert.ok(fs.existsSync(path.join(root, 'target/release/deps/libdep.rlib')));
    assert.ok(fs.existsSync(path.join(root, '.scratch/package-target/release/cache.bin')));
    assert.ok(fs.existsSync(path.join(root, '.scratch/package-target-signed/release/cache.bin')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keep-releases preserves dist while still removing incremental and scratch data', () => {
  const root = makeFixture();
  try {
    const options = parseCleanOptions(['--keep-releases']);
    cleanupArtifacts({ root, options, log: () => {} });
    assert.ok(fs.existsSync(path.join(root, 'dist/Meridian-1.0.zip')));
    assert.ok(!fs.existsSync(path.join(root, 'target/debug/incremental')));
    assert.ok(fs.existsSync(path.join(root, 'target/debug/deps/libdep.rlib')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('all plan removes reusable dependency caches too', () => {
  const root = makeFixture();
  try {
    const options = parseCleanOptions(['--all']);
    const plan = buildCleanPlan(root, options);
    const relative = plan.map((item) => item.relative).sort();
    assert.ok(relative.includes('target'));
    assert.ok(relative.includes('.scratch/package-target'));
    assert.ok(relative.includes('.scratch/package-target-signed'));
    assert.ok(!relative.includes('dist'));
    cleanupArtifacts({ root, options, log: () => {} });
    assert.ok(!fs.existsSync(path.join(root, 'target')));
    assert.ok(!fs.existsSync(path.join(root, '.scratch/package-target')));
    assert.ok(fs.existsSync(path.join(root, 'dist')));
    assert.ok(fs.existsSync(path.join(root, 'release/vision/Meridian.zip')));
    assert.ok(fs.existsSync(path.join(root, '.dev/desktop/data/meridian.sqlite')));
    assert.ok(!fs.existsSync(path.join(root, 'apps/web/dist')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanup never traverses a build directory linked into live releases', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-clean-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, 'release', 'app');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, 'running.exe'), 'running');
  fs.symlinkSync(live, path.join(root, '.scratch'), 'junction');
  for (const args of [[], ['--all']]) {
    assert.deepEqual(buildCleanPlan(root, parseCleanOptions(args)), []);
  }
});
