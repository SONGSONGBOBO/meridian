import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { developmentArguments, developmentEnvironment, developmentPlan, prepareDevelopmentHome } from './dev.mjs';

test('developer profiles isolate paths, webview, server and credentials from the caller', () => {
  const project = path.resolve('repo');
  const inherited = {
    PATH: 'kept', MERIDIAN_ROOT: 'live', MERIDIAN_DATA_DIR: 'live',
    MERIDIAN_PORT: '9001', MERIDIAN_TOKEN: 'live', MERIDIAN_HOST: '0.0.0.0',
    MERIDIAN_PACKAGE_FEATURES: 'files', MERIDIAN_VISION_PROFILE: 'runtime',
    MERIDIAN_LEGACY_DB: 'live', MERIDIAN_VISION_DATA_DIR: 'live',
    VITE_API_BASE: 'http://127.0.0.1:9001', WEBVIEW2_USER_DATA_FOLDER: 'live',
    CARGO_TARGET_DIR: 'live', TAURI_CONFIG: 'live',
  };
  const homes = new Set();
  for (const mode of ['server', 'desktop', 'vision', 'web', 'demo']) {
    const { home, env } = developmentEnvironment(mode, project, inherited);
    assert.equal(home, path.join(project, '.dev', mode));
    homes.add(home);
    assert.equal(env.PATH, 'kept');
    assert.equal(env.MERIDIAN_PORT, mode === 'demo' ? '19002' : '19001');
    assert.equal(env.MERIDIAN_HOST, '127.0.0.1');
    assert.equal(env.VITE_API_BASE, '');
    assert.equal(env.MERIDIAN_DISABLE_NETWORK_SHARE, '1');
    assert.equal(env.MERIDIAN_DISABLE_CLIPBOARD, '1');
    assert.equal(env.MERIDIAN_DISABLE_LEGACY_IMPORT, '1');
    assert.equal(env.CARGO_TARGET_DIR, path.join(project, 'target'));
    assert.equal(env.WEBVIEW2_USER_DATA_FOLDER, path.join(home, 'webview'));
    assert.equal(env.MERIDIAN_DATA_DIR, path.join(home, 'data'));
    assert.equal(env.MERIDIAN_VISION_DATA_DIR, path.join(home, 'data'));
    assert.equal(env.MERIDIAN_ROOT, path.join(home, 'share'));
    assert.ok(!Object.values(env).includes('live'));
    assert.equal(env.MERIDIAN_PACKAGE_FEATURES, undefined);
    assert.equal(env.MERIDIAN_VISION_PROFILE, mode === 'vision' ? 'full' : undefined);
  }
  assert.equal(homes.size, 5);
  assert.equal(inherited.MERIDIAN_PORT, '9001');
});

test('vision development activates the same UI and Cargo profile without publishing', () => {
  const { args: base, env } = developmentPlan('vision', path.resolve('repo'), {
    MERIDIAN_DEV_VISION_PYTHON: 'dev-python', MERIDIAN_VISION_PYTHON: 'live-python',
  });
  const args = developmentArguments('vision', base, ['--no-watch']);
  assert.ok(args.indexOf('--no-watch') < args.indexOf('--'));
  assert.equal(env.MERIDIAN_DEV_VISION, '1');
  assert.equal(env.MERIDIAN_VISION_PYTHON, 'dev-python');
  assert.ok(args.includes('--no-default-features'));
  assert.match(args.join(' '), /vision-standalone,vision-onnx,vision-burn/);
  assert.ok(!args.includes('--release'));
  assert.equal(developmentPlan('server').command, 'cargo');
});

test('a linked development directory is rejected before creating application state', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-dev-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, 'release');
  fs.mkdirSync(live);
  fs.symlinkSync(live, path.join(root, '.dev'), 'junction');
  assert.throws(() => prepareDevelopmentHome(path.join(root, '.dev', 'desktop')), /链接/);
  assert.deepEqual(fs.readdirSync(live), []);
});
