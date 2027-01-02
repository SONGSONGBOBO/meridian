import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promptRelease, presetList, useMenu } from './release-menu.mjs';
import { releaseChannel } from './release-history.mjs';
import {
  availableFeatures, cargoFeatures, desktopProductName, releaseOptions, releasePresets,
} from './release-options.mjs';

const win = { platform: 'win32', runtimeDir: path.resolve('scripts') };
const parse = args => releaseOptions(args, win);

async function menu(answers, flags = ['--dry-run'], overrides = {}) {
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8').on('data', chunk => { text += chunk; });
  const result = await promptRelease(flags, {
    input: Readable.from(answers.map(line => line + '\n')), output, ...win, ...overrides,
  });
  return { result, text };
}

test('one entry opens a menu only on explicit request or an idle interactive terminal', () => {
  const local = { tty: true, ci: '' };
  assert.equal(useMenu([], local), true);
  assert.equal(useMenu([], { tty: false }), false);
  assert.equal(useMenu([], { ...local, ci: 'true' }), false);
  assert.equal(useMenu(['--interactive', '--dry-run'], { tty: false }), true);
  assert.equal(useMenu(['--features', 'files'], local), false);
  assert.equal(useMenu(['--dry-run'], local), false);
  assert.match(presetList('win32'), /Everything/);
  assert.doesNotMatch(presetList('darwin'), /Everything/);
});

test('all builds a single integrated desktop by default and keeps custom combinations deterministic', () => {
  const plan = parse(['--preset', 'all']);
  assert.deepEqual(plan.features, availableFeatures('win32'));
  assert.equal(plan.visionProfile, 'full');
  assert.equal(plan.visionRuntimeDir, win.runtimeDir);
  assert.equal(plan.suffix, '-all-portable');
  assert.equal(plan.bundled, true);
  assert.deepEqual(plan.targets, ['portable']);
  assert.equal(desktopProductName(plan.features), 'Meridian');
  assert.equal(releaseChannel(plan), 'app');
  assert.deepEqual(cargoFeatures(plan.features, plan.visionProfile), [
    '--no-default-features', '--features',
    'downloads,library,clipboard,books,videos,mail,music,vision,vision-onnx,vision-burn,everything',
  ]);
  assert.deepEqual(plan, parse(['-Preset', 'all']));
  assert.deepEqual(plan, parse(['--features', 'all']));
  assert.deepEqual(plan, parse(['--features', 'everything,vision-full,full',
    '--targets', 'portable', '--vision-runtime-dir', win.runtimeDir]));
  const mac = releaseOptions(['--preset', 'all'], { platform: 'darwin' });
  assert.equal(mac.features.includes('everything'), false);
  assert.equal(mac.visionRuntimeDir, undefined);
  const external = parse(['--preset', 'all', '--external-runtime']);
  assert.equal(external.visionRuntimeDir, undefined);
  assert.notEqual(external.suffix, plan.suffix);
  assert.deepEqual(external, releaseOptions(['--preset', 'all'], { ...win, runtimeDir: 'missing-runtime-for-test' }));
  assert.deepEqual(parse(['--preset', 'standard', '--targets', 'full']), parse([]));
  assert.throws(() => parse(['--preset', 'bad']), /未知打包预设/);
  assert.throws(() => parse(['--preset', 'lite', '--features', 'files']), /不能同时/);
  assert.throws(() => parse(['--preset', 'lite', '--external-runtime']), /不使用/);
  assert.throws(() => parse(['--preset', 'vision-runtime', '--external-runtime', '--vision-runtime-dir', 'x']), /不能同时/);
});

test('every preset and artifact choice uses the same plan as non-interactive builds', async () => {
  for (const [index, preset] of releasePresets('win32').entries()) {
    for (const [answer, target] of [['1', 'portable'], ['2', 'installer'], ['3', 'server'], ['4', 'full'], ['3 1', 'server,portable']]) {
      const { result, text } = await menu([String(index + 1), answer]);
      assert.deepEqual(result, parse(['--preset', preset.id, '--targets', target, '--dry-run']));
      assert.match(text, /pnpm package:release --preset/);
      assert.doesNotMatch(text, /开始打包/);
    }
  }
});

test('custom accepts names, numbers, Chinese separators and independent vision profiles', async () => {
  const { result, text } = await menu(['7', '6，2、clipboard 2', '2', '1,3']);
  assert.deepEqual(result, parse(['--features', 'downloads,videos,clipboard',
    '--no-ytdlp', '--targets', 'server,portable', '--dry-run']));
  assert.match(text, /自定义组合/);
  const alone = await menu(['custom', 'vision', 'runtime', '1', '', '2']);
  assert.equal(releaseChannel(alone.result), 'vision');
  assert.equal(alone.result.visionRuntimeDir, win.runtimeDir);
  const combined = await menu(['7', '7,1', '4', '2', '1']);
  assert.deepEqual(combined.result.features, ['files', 'vision']);
  assert.equal(combined.result.visionProfile, 'inference');
  assert.equal(combined.result.visionRuntimeDir, undefined);
  const quoted = await menu(['7', '7', '1', '1', '"D:\\custom folder\\vision"', '1']);
  assert.equal(quoted.result.visionRuntimeDir, 'D:\\custom folder\\vision');
  assert.match(quoted.text, /'D:\\custom folder\\vision'/);
  const simple = await menu(['7', '7', '3', '1']);
  assert.equal(simple.result.visionProfile, 'label');
  assert.doesNotMatch(simple.text, /运行库目录|提供 yt-dlp/);
});

test('invalid input retries, reselect discards the first plan, and EOF never approves a build', async () => {
  assert.equal((await menu([], [])).result, null);
  assert.equal((await menu(['1', '1'], [])).result, null);
  assert.equal((await menu(['7', '0'], [])).result, null);
  assert.equal((await menu(['1', '1', '0'], [])).result, null);
  const { result, text } = await menu(['8', '1', '1', '2', '7', 'typo', '5', '3', '1'],
    ['--output-dir', 'my path', '--skip-install']);
  assert.match(text, /请按上面的编号/);
  assert.deepEqual(result, parse(['--features', 'books', '--targets', 'server', '--skip-install', '--output-dir', 'my path']));
  await assert.rejects(menu([], ['--features', 'files']), /交互选择/);
});

test('the real command can list presets and cancel without a build or a terminal', () => {
  const cli = fileURLToPath(new URL('./package-release.mjs', import.meta.url));
  for (const [args, expected] of [[['--list'], /全功能集成版/], [['--interactive'], /已取消打包/]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { input: '0\n', encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /> pnpm|> cargo/);
  }
});
