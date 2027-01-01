import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertReplaceableReleaseOutput,
  ensureProjectReleaseEntry,
  pathIntegrityChain,
  publishReleaseVariant,
  resolveWindowsReleaseOutput,
  resolveWindowsSigningOptions,
  sddlHasLowIntegrity,
  windowsAuthenticodeSignArgs,
} from './windows-release.mjs';
import {
  buildIsolatedLaunchEnv,
  safeDiagnosticLines,
} from './check-windows-release.mjs';
import {
  assertStandaloneDataIsolation,
  buildIsolatedServerEnv,
  isVisionStandalonePlan,
  sanitizedBaseEnvironment,
  serverLaunchArgs,
  verifyStandalonePackageFiles,
  verifyVisionPackageRuntime,
} from './check-server-package.mjs';
import {
  VISION_PACKAGE_BURN_LICENSE,
  VISION_PACKAGE_EXPORT_ONNX,
  VISION_PACKAGE_WORKER_FILES,
  copyVisionRuntimeFiles,
  resolveVisionRuntimeFiles,
  verifyVisionRuntimePackage,
  verifyVisionToolPackage,
} from './vision-profiles.mjs';
import { releaseOptions } from './release-options.mjs';
import {
  managedRelease,
  previousOutputs,
  pruneReleaseHistory,
  releaseChannel,
  verifyDistribution,
} from './release-history.mjs';
import {
  assertSeparateOutput,
  createBuildEnvironment,
  resolvePackageTargetDir,
} from './package-release.mjs';

function writeTestFile(root, relative, content = 'fixture\n') {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

const OCR_MODELS = [
  'ch_PP-OCRv4_det_infer.onnx',
  'ch_ppocr_mobile_v2.0_cls_infer.onnx',
  'ch_PP-OCRv4_rec_infer.onnx',
];
const OCR_MODEL_ENTRIES = OCR_MODELS.map(name => `ocr/${name}`);
const OCR_MODEL_RELATIVES = OCR_MODELS.map(name => `vision-runtime/ocr/${name}`);
const OPTIONAL_PROVIDER_DLLS = [
  'DirectML.dll',
  'onnxruntime_providers_shared.dll',
  'onnxruntime_providers_cuda.dll',
];

function writeVisionPythonTools(root, { requirementsOnnx = true } = {}) {
  writeTestFile(root, VISION_PACKAGE_EXPORT_ONNX, '# export helper\n');
  for (const name of VISION_PACKAGE_WORKER_FILES) {
    writeTestFile(root, `tools/vision/worker/${name}`, '# worker helper\n');
  }
  writeTestFile(root, 'tools/vision/requirements.txt', 'torch==2.9.1\n');
  if (requirementsOnnx) {
    writeTestFile(root, 'tools/vision/requirements-onnx.txt', 'onnx==1.18.0\n');
  }
}

function writeVisionBurnLicense(root) {
  writeTestFile(root, VISION_PACKAGE_BURN_LICENSE, 'AGPL-3.0-only\n');
}

function makeVisionRuntimeFixture(entries = [
  'onnxruntime.dll',
  ...OCR_MODEL_ENTRIES,
  'meridian-vision-burn.exe',
]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-runtime-'));
  for (const relative of entries) {
    writeTestFile(dir, relative, `content:${relative}\n`);
  }
  return dir;
}

test('vision package helper whitelist matches repository files', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const workerDir = path.join(repoRoot, 'tools', 'vision', 'worker');
  const workerFiles = fs.readdirSync(workerDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.py'))
    .map(entry => entry.name)
    .sort();
  assert.deepEqual(workerFiles, [...VISION_PACKAGE_WORKER_FILES].sort());
  for (const relative of [
    VISION_PACKAGE_EXPORT_ONNX,
    VISION_PACKAGE_BURN_LICENSE,
    'tools/vision/requirements.txt',
    'tools/vision/requirements-onnx.txt',
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, ...relative.split('/'))), relative);
  }
});

test('low integrity SDDL recognition handles AI flags, inheritance, and SID forms', () => {
  assert.equal(sddlHasLowIntegrity('S:AI(ML;OICI;NW;;;LW)'), true);
  assert.equal(sddlHasLowIntegrity('S:AI(ML;OICIID;NW;;;LW)'), true);
  assert.equal(sddlHasLowIntegrity('S:(ML;;NW;;;S-1-16-4096)'), true);
  assert.equal(sddlHasLowIntegrity('S:AI(ML;OICI;NW;;;ME)'), false);
  assert.equal(sddlHasLowIntegrity('S:AI(ML;OICI;NW;;;HI)'), false);
  assert.equal(sddlHasLowIntegrity(''), false);
});

test('Windows default output falls back outside a low-integrity project and fails if still low', () => {
  const root = path.resolve(os.tmpdir(), 'meridian-release-root');
  const local = path.join(root, 'release', 'app');
  const version = '9.8.7';
  const fallback = path.resolve(root, '..', 'releases', 'meridian', 'current', 'app');

  assert.equal(
    resolveWindowsReleaseOutput({
      root, version, platform: 'win32', isPathLow: () => false, pathExists: () => true,
    }),
    local,
  );
  assert.equal(
    resolveWindowsReleaseOutput({
      root,
      version,
      platform: 'win32',
      isPathLow: target => target === root,
      pathExists: target => target === root || target === fallback,
    }),
    fallback,
  );
  assert.throws(
    () => resolveWindowsReleaseOutput({
      root,
      version,
      platform: 'win32',
      isPathLow: () => true,
      pathExists: () => true,
    }),
    /备用发布目录/,
  );
});

test('explicit output directory must also be normal integrity', () => {
  const root = path.resolve(os.tmpdir(), 'meridian-release-root');
  assert.throws(
    () => resolveWindowsReleaseOutput({
      root,
      version: '1.0.0',
      explicitOutputDir: 'low-dir',
      platform: 'win32',
      isPathLow: () => true,
      pathExists: () => true,
    }),
    /指定输出目录.*低完整性/,
  );
});

test('release channels are stable and only a successful default Windows publish may prune', () => {
  const root = path.resolve(os.tmpdir(), 'meridian');
  const opts = { root, version: '1.2.3', platform: 'win32', channel: 'vision',
    isPathLow: () => false, pathExists: () => true };
  const managed = path.resolve(root, 'release', 'vision');
  assert.equal(resolveWindowsReleaseOutput(opts), managed);
  assert.equal(resolveWindowsReleaseOutput({ ...opts, version: '2.0.0' }), managed);
  assert.equal(resolveWindowsReleaseOutput({ ...opts, isPathLow: p => p === managed }),
    path.resolve(root, '..', 'releases', 'meridian', 'current', 'vision'));
  assert.throws(() => resolveWindowsReleaseOutput({ ...opts, version: '..' }), /无效的版本号/);
  assert.equal(resolveWindowsReleaseOutput({ ...opts, explicitOutputDir: 'manual' }), path.join(root, 'manual'));
  assert.equal(resolveWindowsReleaseOutput({ ...opts, platform: 'darwin' }), managed);
  assert.equal(releaseChannel(releaseOptions([])), 'app');
  assert.equal(releaseChannel(releaseOptions(['--features', 'full,vision'])), 'variants');
  assert.equal(releaseChannel(releaseOptions(['--targets', 'portable'])), 'variants');
  for (const selection of ['vision', 'vision-runtime', 'vision-full']) {
    const args = ['--features', selection];
    assert.equal(releaseChannel(releaseOptions(args)), 'vision');
    assert.equal(managedRelease(releaseOptions(args), 'win32'), true);
    assert.equal(managedRelease(releaseOptions(args), 'darwin'), false);
    assert.equal(managedRelease(releaseOptions([...args, '--dry-run']), 'win32'), false);
    assert.equal(managedRelease(releaseOptions([...args, '--output-dir', 'manual']), 'win32'), false);
  }
  assert.equal(managedRelease(releaseOptions([]), 'win32'), true);
});

// The release guards require a physical root. macOS /var and Windows 8.3
// aliases in TEMP must not introduce another link into the fixture.
function releaseFixture(t, prefix) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  return temp;
}

test('a project junction is idempotent, never replaces a directory, and cannot alias a build', t => {
  const temp = releaseFixture(t, 'meridian-link-');
  const root = path.join(temp, 'project');
  const output = path.join(temp, 'releases', 'meridian', 'current', 'app');
  const alias = path.join(root, 'release');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(alias, { recursive: true });
  assert.throws(() => ensureProjectReleaseEntry(root, output), /已被其他目录占用/);
  fs.rmdirSync(alias);
  ensureProjectReleaseEntry(root, output);
  ensureProjectReleaseEntry(root, output);
  assert.equal(fs.realpathSync.native(path.join(alias, 'app')), fs.realpathSync.native(output));
  assert.throws(() => assertSeparateOutput(root, path.join(alias, 'vision', 'target'), output), /重叠/);
  assert.throws(() => assertSeparateOutput(root, path.join(root, 'build'), path.join(root, '.dev', 'data')), /重叠/);
  assert.doesNotThrow(() => assertSeparateOutput(root, path.join(root, '.scratch', 'package-target'), output));
});

test('Vision history matches only a lower stable version of the exact architecture and variant', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-history-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const home = () => path.join(temp, 'release', 'vision');
  const variant = 'windows-x64-vision-runtime-server-portable';
  function add(version, tag = variant) {
    const dir = path.join(home(version), 'Meridian-' + version + '-' + tag);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const current = add('0.10.1');
  const older = add('0.9.11');
  add('0.10.2');
  add('0.10.0-preview');
  add('0.9.11', 'windows-arm64-vision-runtime-server-portable');
  add('0.9.11', 'windows-x64-vision-full-server-portable');
  add('0.9.11', 'windows-x64-vision-runtime-portable');
  add('0.9.11', 'windows-x64-files-vision-runtime-server-portable');
  fs.mkdirSync(path.join(home('0.9.11'), 'demo-full', 'vision-v1'), { recursive: true });
  const find = name => previousOutputs(path.dirname(current), name);
  assert.deepEqual(find(path.basename(current)), [older]);
  assert.deepEqual(find('../' + path.basename(current)), []);
  assert.deepEqual(previousOutputs(home(), 'Meridian-0.10.0-preview-' + variant), []);
  const app = path.join(temp, 'release', 'app');
  const oldApp = path.join(app, 'Meridian-0.1.9-windows-x64');
  fs.mkdirSync(oldApp, { recursive: true });
  assert.deepEqual(previousOutputs(app, 'Meridian-0.2.0-windows-x64'), [oldApp]);
});

test('Vision cleanup protects local data, damaged archives, and the previous release on failure',
  { skip: process.platform !== 'win32' }, t => {
    const temp = releaseFixture(t, 'meridian-history-');
    function fixture(version) {
      const name = 'Meridian-' + version + '-windows-x64-vision-runtime-portable';
      const dir = path.join(temp, 'release', 'vision', name);
      const marker = JSON.stringify({ name, visionProfile: 'runtime', features: ['vision'],
        targets: ['portable'], signing: 'unsigned' });
      writeTestFile(dir, 'release.json', marker);
      writeTestFile(dir, 'meridian-desktop.exe', 'fixture');
      const sha = content => createHash('sha256').update(content).digest('hex');
      writeTestFile(dir, 'SHA256SUMS.txt',
        sha(marker) + '  release.json\n' + sha('fixture') + '  meridian-desktop.exe\n');
      const zip = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
        '[IO.Compression.ZipFile]::CreateFromDirectory($env:STAGE, $env:STAGE + ".zip", "Optimal", $true)'],
      { windowsHide: true, env: { ...process.env, STAGE: dir }, encoding: 'utf8' });
      assert.equal(zip.status, 0, zip.stderr);
      return dir;
    }
    const current = fixture('1.2.0');
    const older = fixture('1.1.0');
    const home = path.dirname(current);
    const preserved = writeTestFile(path.dirname(older), 'demo/vision-v1/user.txt');
    const warnings = [];
    const prune = () => pruneReleaseHistory(home, path.basename(current), {
      warn: msg => warnings.push(msg), log() {},
    });
    const badFile = writeTestFile(current, 'meridian-desktop.exe', 'changed');
    assert.throws(prune, /无法确认/);
    assert.ok(fs.existsSync(older));
    fs.writeFileSync(badFile, 'fixture');
    const extra = writeTestFile(older, 'user-model.pt');
    prune();
    assert.ok(fs.existsSync(extra));
    assert.equal(warnings.length, 1);
    fs.unlinkSync(extra);
    const archive = fs.readFileSync(older + '.zip');
    fs.writeFileSync(older + '.zip', 'not a zip');
    assert.throws(() => verifyDistribution(older), /无法确认/);
    fs.writeFileSync(older + '.zip', archive);
    prune();
    assert.equal(fs.existsSync(older), false);
    assert.equal(fs.existsSync(older + '.zip'), false);
    for (const p of [current, current + '.zip', preserved]) assert.ok(fs.existsSync(p));
  });

test('path integrity chain starts at the nearest existing parent', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-integrity-chain-'));
  try {
    const missing = path.join(temp, 'missing', 'child');
    const chain = pathIntegrityChain(missing);
    assert.equal(chain[0], temp);
    assert.equal(chain.at(-1), path.parse(temp).root);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('signing is disabled by default and explicit mode requires env thumbprint', () => {
  assert.deepEqual(resolveWindowsSigningOptions(false, {}), {
    enabled: false,
    status: 'unsigned',
  });
  assert.throws(() => resolveWindowsSigningOptions(true, {}), /MERIDIAN_WINDOWS_CERT_THUMBPRINT/);
  const options = resolveWindowsSigningOptions(true, {
    MERIDIAN_WINDOWS_CERT_THUMBPRINT: 'aa '.repeat(20),
  });
  assert.equal(options.enabled, true);
  assert.equal(options.status, 'authenticode-sha256-timestamp');
  assert.equal(options.certificateThumbprint, 'AA'.repeat(20));
  assert.equal(options.timestampUrl, 'http://timestamp.digicert.com');
  assert.throws(
    () => resolveWindowsSigningOptions(true, {
      MERIDIAN_WINDOWS_CERT_THUMBPRINT: 'AA'.repeat(20),
      MERIDIAN_WINDOWS_TIMESTAMP_URL: 'file:///tmp/timestamp',
    }),
    /HTTP\(S\)/,
  );
});

test('Authenticode arguments use SHA256, timestamp, and reject injected values', () => {
  const thumbprint = 'AB'.repeat(20);
  const args = windowsAuthenticodeSignArgs(
    thumbprint, 'https://timestamp.example.test', 'C:\\release\\meridian-server.exe',
  );
  assert.deepEqual(args.slice(0, 8), [
    'sign', '/fd', 'SHA256', '/sha1', thumbprint, '/tr', 'https://timestamp.example.test', '/td',
  ]);
  assert.deepEqual(args.slice(8), ['SHA256', '/v', 'C:\\release\\meridian-server.exe']);
  assert.throws(() => windowsAuthenticodeSignArgs('bad;calc', 'https://example.test', 'file.exe'));
  assert.throws(() => windowsAuthenticodeSignArgs(thumbprint, 'file:///tmp/x', 'file.exe'));
});

test('publishing refuses arbitrary existing directories and mismatched metadata', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-release-output-'));
  const name = 'Meridian-1.0.0-windows-x64';
  try {
    const output = path.join(temp, name);
    fs.mkdirSync(output);
    fs.writeFileSync(path.join(output, 'keep.txt'), 'not a release');
    assert.throws(() => assertReplaceableReleaseOutput(temp, name), /拒绝覆盖非发布目录/);

    fs.writeFileSync(path.join(output, 'SHA256SUMS.txt'), '');
    fs.writeFileSync(path.join(output, 'release.json'), JSON.stringify({ name: 'other' }));
    assert.throws(() => assertReplaceableReleaseOutput(temp, name), /拒绝覆盖其他发布目录/);

    fs.writeFileSync(path.join(output, 'release.json'), JSON.stringify({ name }));
    assert.doesNotThrow(() => assertReplaceableReleaseOutput(temp, name));
    fs.rmSync(output, { recursive: true, force: true });
    fs.writeFileSync(output + '.zip', 'non-release zip');
    assert.throws(() => assertReplaceableReleaseOutput(temp, name), /拒绝覆盖非发布压缩包/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('release replacement keeps the previous variant when old ZIP backup fails', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-publish-backup-'));
  try {
    const paths = {
      output: path.join(temp, 'output'),
      outputArchive: path.join(temp, 'output.zip'),
      stage: path.join(temp, 'stage'),
      stageArchive: path.join(temp, 'stage.zip'),
      previous: path.join(temp, 'previous'),
      previousArchive: path.join(temp, 'previous.zip'),
    };
    for (const directory of [paths.output, paths.stage]) fs.mkdirSync(directory);
    fs.writeFileSync(path.join(paths.output, 'marker'), 'old');
    fs.writeFileSync(path.join(paths.stage, 'marker'), 'new');
    fs.writeFileSync(paths.outputArchive, 'old-zip');
    fs.writeFileSync(paths.stageArchive, 'new-zip');
    const fileSystem = {
      existsSync: fs.existsSync,
      rmSync: fs.rmSync,
      renameSync(source, target) {
        if (source === paths.outputArchive) throw new Error('old zip locked');
        fs.renameSync(source, target);
      },
    };
    assert.throws(
      () => publishReleaseVariant({ ...paths, fileSystem, warn() {} }),
      /old zip locked/,
    );
    assert.equal(fs.readFileSync(path.join(paths.output, 'marker'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(paths.outputArchive, 'utf8'), 'old-zip');
    assert.equal(fs.readFileSync(path.join(paths.stage, 'marker'), 'utf8'), 'new');
    assert.equal(fs.existsSync(paths.previous), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('release replacement restores the old variant or withdraws a half-published one', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-publish-rollback-'));
  try {
    const runCase = (prefix, withPrevious) => {
      const paths = {
        output: path.join(temp, `${prefix}-output`),
        outputArchive: path.join(temp, `${prefix}-output.zip`),
        stage: path.join(temp, `${prefix}-stage`),
        stageArchive: path.join(temp, `${prefix}-stage.zip`),
        previous: path.join(temp, `${prefix}-previous`),
        previousArchive: path.join(temp, `${prefix}-previous.zip`),
      };
      for (const directory of [paths.stage]) fs.mkdirSync(directory);
      fs.writeFileSync(path.join(paths.stage, 'marker'), 'new');
      fs.writeFileSync(paths.stageArchive, 'new-zip');
      if (withPrevious) {
        fs.mkdirSync(paths.output);
        fs.writeFileSync(path.join(paths.output, 'marker'), 'old');
        fs.writeFileSync(paths.outputArchive, 'old-zip');
      }
      const fileSystem = {
        existsSync: fs.existsSync,
        rmSync: fs.rmSync,
        renameSync(source, target) {
          if (source === paths.stageArchive) throw new Error('new zip locked');
          fs.renameSync(source, target);
        },
      };
      assert.throws(
        () => publishReleaseVariant({ ...paths, fileSystem, warn() {} }),
        /new zip locked/,
      );
      assert.equal(fs.readFileSync(path.join(paths.stage, 'marker'), 'utf8'), 'new');
      assert.equal(fs.existsSync(paths.output), withPrevious);
      assert.equal(fs.existsSync(paths.outputArchive), withPrevious);
      if (withPrevious) {
        assert.equal(fs.readFileSync(path.join(paths.output, 'marker'), 'utf8'), 'old');
        assert.equal(fs.readFileSync(paths.outputArchive, 'utf8'), 'old-zip');
      }
    };
    runCase('old', true);
    runCase('fresh', false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Windows artifact launch environment is isolated and disables side effects', () => {
  const env = buildIsolatedLaunchEnv({
    PATH: 'C:\\Windows\\System32',
    MERIDIAN_TOKEN: 'real-secret',
    MERIDIAN_LEGACY_DB: 'C:\\Users\\private\\legacy.sqlite',
    MERIDIAN_YTDLP: 'C:\\Users\\private\\yt-dlp.exe',
    MERIDIAN_VISION_PYTHON: 'C:\\Users\\private\\python.exe',
    MERIDIAN_VISION_WEIGHTS: 'C:\\Users\\private\\yolo.pt',
    MERIDIAN_VISION_DATA_DIR: 'C:\\Users\\private\\vision-data',
    MERIDIAN_OPENCODE_API_KEY: 'meridian-secret',
    OPENCODE_API_KEY: 'opencode-secret',
    OPENAI_API_KEY: 'provider-secret',
    GITHUB_TOKEN: 'github-secret',
    WEBVIEW2_USER_DATA_FOLDER: 'C:\\Users\\private\\default-profile',
  }, {
    dataDir: 'C:\\temp\\data',
    rootDir: 'C:\\temp\\share',
    profileDir: 'C:\\temp\\webview2',
    startupLog: 'C:\\temp\\startup.log',
  });
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.MERIDIAN_TOKEN, '');
  assert.equal(env.MERIDIAN_LEGACY_DB, undefined);
  assert.equal(env.MERIDIAN_YTDLP, undefined);
  assert.equal(env.MERIDIAN_VISION_PYTHON, undefined);
  assert.equal(env.MERIDIAN_VISION_WEIGHTS, undefined);
  assert.equal(env.MERIDIAN_VISION_DATA_DIR, undefined);
  assert.equal(env.MERIDIAN_OPENCODE_API_KEY, undefined);
  assert.equal(env.OPENCODE_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.WEBVIEW2_USER_DATA_FOLDER, 'C:\\temp\\webview2');
  assert.equal(env.MERIDIAN_DATA_DIR, 'C:\\temp\\data');
  assert.equal(env.MERIDIAN_ROOT, 'C:\\temp\\share');
  assert.equal(env.MERIDIAN_DISABLE_CLIPBOARD, '1');
  assert.equal(env.MERIDIAN_DISABLE_NETWORK_SHARE, '1');
  assert.equal(env.MERIDIAN_DISABLE_LEGACY_IMPORT, '1');
  assert.equal(env.MERIDIAN_NO_DIALOG, '1');
  assert.equal(env.MERIDIAN_STARTUP_LOG, 'C:\\temp\\startup.log');
});

test('standalone Windows launch uses MERIDIAN_VISION_DATA_DIR without ordinary root/data config', () => {
  const env = buildIsolatedLaunchEnv({
    PATH: 'C:\\Windows\\System32',
    MERIDIAN_DATA_DIR: 'C:\\Users\\private\\ordinary-data',
    MERIDIAN_ROOT: 'C:\\Users\\private\\ordinary-share',
    MERIDIAN_TOKEN: 'secret',
    OPENCODE_API_KEY: 'secret',
    MERIDIAN_VISION_PYTHON: 'C:\\Users\\private\\python.exe',
  }, {
    dataDir: 'C:\\temp\\vision-data',
    rootDir: 'C:\\temp\\unused-share',
    profileDir: 'C:\\temp\\webview2',
    startupLog: 'C:\\temp\\startup.log',
    standalone: true,
  });
  assert.equal(env.MERIDIAN_VISION_DATA_DIR, 'C:\\temp\\vision-data');
  assert.equal(env.MERIDIAN_DATA_DIR, undefined);
  assert.equal(env.MERIDIAN_ROOT, undefined);
  assert.equal(env.MERIDIAN_TOKEN, '');
  assert.equal(env.MERIDIAN_VISION_PYTHON, undefined);
  assert.equal(env.OPENCODE_API_KEY, undefined);
  assert.equal(env.WEBVIEW2_USER_DATA_FOLDER, 'C:\\temp\\webview2');
});

test('standalone server check is exact-profile, sanitizes env, and omits --root', () => {
  assert.equal(isVisionStandalonePlan({ features: ['vision'] }), true);
  assert.equal(isVisionStandalonePlan({ features: ['files', 'vision'] }), false);
  assert.equal(isVisionStandalonePlan({ features: ['vision', 'vision'] }), false);
  assert.equal(isVisionStandalonePlan({ features: [] }), false);
  assert.equal(isVisionStandalonePlan({}), false);

  const env = buildIsolatedServerEnv({
    PATH: 'C:\\Windows\\System32',
    MERIDIAN_TOKEN: 'secret',
    MERIDIAN_ROOT: 'C:\\private\\share',
    MERIDIAN_VISION_DATA_DIR: 'C:\\private\\vision',
    MERIDIAN_VISION_PYTHON: 'C:\\private\\python.exe',
    MERIDIAN_VISION_WEIGHTS: 'C:\\private\\yolo.pt',
    MERIDIAN_OPENCODE_API_KEY: 'secret',
    OPENCODE_API_KEY: 'secret',
    OPENAI_API_KEY: 'secret',
    AWS_SECRET_ACCESS_KEY: 'secret',
    GITHUB_TOKEN: 'secret',
  });
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.MERIDIAN_DISABLE_LEGACY_IMPORT, '1');
  for (const key of [
    'MERIDIAN_TOKEN', 'MERIDIAN_ROOT', 'MERIDIAN_VISION_DATA_DIR',
    'MERIDIAN_VISION_PYTHON', 'MERIDIAN_VISION_WEIGHTS',
    'MERIDIAN_OPENCODE_API_KEY', 'OPENCODE_API_KEY', 'OPENAI_API_KEY',
    'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN',
  ]) {
    assert.equal(env[key], undefined, key);
  }
  assert.deepEqual(
    sanitizedBaseEnvironment({ PATH: 'bin', OPENAI_API_KEY: 'x', SAFE_VALUE: 'ok' }),
    { PATH: 'bin', SAFE_VALUE: 'ok' },
  );

  const standaloneArgs = serverLaunchArgs(true);
  assert.equal(standaloneArgs.includes('--root'), false);
  assert.deepEqual(standaloneArgs, [
    '--data-dir', 'data', '--host', '127.0.0.1', '--port', '0',
  ]);
  assert.deepEqual(serverLaunchArgs(false), [
    '--root', 'share', '--data-dir', 'data', '--host', '127.0.0.1', '--port', '0',
  ]);
});

test('standalone package files require matching docs, vision scripts, and Windows launchers', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-package-'));
  const write = (relative, content) => {
    const target = path.join(temp, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  try {
    write('LICENSE', 'license\n');
    write('docs/VISION.md', '# Meridian Vision\r\n\r\n离线视觉标注。\r\n');
    write('README.md', '\uFEFF# Meridian Vision\n\n离线视觉标注。\n');
    write('docs/VISION_ACTIONS.md', '# 动作\n');
    writeVisionPythonTools(temp, { requirementsOnnx: false });
    write('使用说明.txt', '\uFEFFMeridian Vision 本地视觉标注。\r\n');
    write('scripts/vision/common.ps1', 'Write-Host common\r\n');
    write('scripts/vision/setup-env.ps1', 'Write-Host setup\r\n');
    write('scripts/vision/start-meridian.ps1', 'Write-Host ok\r\n');
    assert.doesNotThrow(() => verifyStandalonePackageFiles(temp));
    assert.throws(
      () => verifyStandalonePackageFiles(temp, { windows: true }),
      /launch-vision\.cmd/,
    );

    write('scripts/vision/launch-vision.cmd', '@echo off\r\n');
    assert.doesNotThrow(() =>
      verifyStandalonePackageFiles(temp, { windows: true, requireLauncher: false }),
    );
    assert.throws(
      () => verifyStandalonePackageFiles(temp, { windows: true }),
      /启动视觉训练/,
    );
    write('启动视觉训练.cmd', '@echo off\r\n');
    assert.doesNotThrow(() => verifyStandalonePackageFiles(temp, { windows: true }));

    write('README.md', '# wrong\r\n');
    assert.throws(() => verifyStandalonePackageFiles(temp), /README\.md/);
    write('README.md', '# Meridian Vision\n\n离线视觉标注。\n');
    write('使用说明.txt', 'Meridian Vision 运行 --root ./share 并开放局域网访问。\r\n');
    assert.throws(() => verifyStandalonePackageFiles(temp), /普通版/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('profile package files enforce Python helper and requirement boundaries', () => {
  const create = profile => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-profile-'));
    writeTestFile(dir, 'LICENSE', 'license\n');
    writeTestFile(dir, 'docs/VISION.md', '# Meridian Vision\n\n视觉标注。\n');
    writeTestFile(dir, 'README.md', '# Meridian Vision\n\n视觉标注。\n');
    writeTestFile(dir, 'docs/VISION_ACTIONS.md', '# 动作\n');
    writeTestFile(dir, '使用说明.txt', 'Meridian Vision 视觉标注。\n');
    writeTestFile(
      dir,
      'scripts/vision/launch-vision.cmd',
      fs.readFileSync(new URL('./vision/launch-vision.cmd', import.meta.url)),
    );
    writeTestFile(dir, '启动视觉训练.cmd', '@echo off\r\n');
    if (profile === 'train-rust' || profile === 'full') {
      writeVisionBurnLicense(dir);
    }
    return dir;
  };
  const tempDirs = [];
  try {
    for (const profile of ['label', 'inference', 'train-rust', 'runtime']) {
      const dir = create(profile);
      tempDirs.push(dir);
      assert.doesNotThrow(() => verifyStandalonePackageFiles(dir, {
        windows: true,
        requireLauncher: true,
        visionProfile: profile,
      }));
      writeTestFile(dir, 'tools/vision/requirements.txt', 'Pillow\n');
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /不应携带 Python/,
      );
      fs.rmSync(path.join(dir, 'tools'), { recursive: true, force: true });
      writeTestFile(dir, 'scripts/vision/setup-env.ps1', 'Write-Host forbidden\r\n');
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /不应携带 Python/,
      );
    }

    for (const profile of ['train-python', 'full']) {
      const dir = create(profile);
      tempDirs.push(dir);
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /common\.ps1/,
      );
      writeTestFile(dir, 'scripts/vision/common.ps1', 'Write-Host common\r\n');
      writeTestFile(dir, 'scripts/vision/setup-env.ps1', 'Write-Host setup\r\n');
      writeTestFile(dir, 'scripts/vision/start-meridian.ps1', 'Write-Host start\r\n');
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /requirements\.txt/,
      );
      writeTestFile(dir, 'tools/vision/requirements.txt', 'torch==2.9.1\n');
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /requirements-onnx\.txt/,
      );
      writeTestFile(dir, 'tools/vision/requirements-onnx.txt', 'Pillow==13.0.0\n');
      assert.throws(
        () => verifyStandalonePackageFiles(dir, {
          windows: true,
          visionProfile: profile,
        }),
        /export_onnx\.py/,
      );
      writeVisionPythonTools(dir);
      assert.doesNotThrow(() => verifyStandalonePackageFiles(dir, {
        windows: true,
        requireLauncher: true,
        visionProfile: profile,
      }));
    }

    const legacy = create(null);
    tempDirs.push(legacy);
    writeTestFile(legacy, 'scripts/vision/common.ps1', 'Write-Host common\r\n');
    writeTestFile(legacy, 'scripts/vision/setup-env.ps1', 'Write-Host setup\r\n');
    writeTestFile(legacy, 'scripts/vision/start-meridian.ps1', 'Write-Host start\r\n');
    writeVisionPythonTools(legacy, { requirementsOnnx: false });
    assert.doesNotThrow(() => verifyStandalonePackageFiles(legacy, {
      windows: true,
      requireLauncher: true,
    }));
    writeTestFile(legacy, 'tools/vision/requirements-onnx.txt', 'Pillow==13.0.0\n');
    assert.doesNotThrow(() => verifyStandalonePackageFiles(legacy, {
      windows: true,
      requireLauncher: true,
    }));
    writeTestFile(legacy, 'tools/vision/requirements-onnx.txt', '');
    assert.throws(() => verifyStandalonePackageFiles(legacy, {
      windows: true,
      requireLauncher: true,
    }), /视觉辅助文件为空/);

    const missingBurnLicense = create('train-rust');
    tempDirs.push(missingBurnLicense);
    fs.rmSync(path.join(missingBurnLicense, 'tools'), { recursive: true, force: true });
    assert.throws(() => verifyStandalonePackageFiles(missingBurnLicense, {
      windows: true,
      visionProfile: 'train-rust',
    }), /burn\/LICENSE/);

    const fullMissingLicense = create('full');
    tempDirs.push(fullMissingLicense);
    for (const name of ['common.ps1', 'setup-env.ps1', 'start-meridian.ps1']) {
      writeTestFile(fullMissingLicense, `scripts/vision/${name}`, 'Write-Host helper\r\n');
    }
    writeVisionPythonTools(fullMissingLicense);
    fs.rmSync(path.join(fullMissingLicense, ...VISION_PACKAGE_BURN_LICENSE.split('/')));
    assert.throws(() => verifyStandalonePackageFiles(fullMissingLicense, {
      windows: true,
      visionProfile: 'full',
    }), /burn\/LICENSE/);

    const extraWorker = create('train-python');
    tempDirs.push(extraWorker);
    for (const name of ['common.ps1', 'setup-env.ps1', 'start-meridian.ps1']) {
      writeTestFile(extraWorker, `scripts/vision/${name}`, 'Write-Host helper\r\n');
    }
    writeVisionPythonTools(extraWorker);
    writeTestFile(extraWorker, 'tools/vision/worker/extra.py', '# extra\n');
    assert.throws(() => verifyStandalonePackageFiles(extraWorker, {
      windows: true,
      visionProfile: 'train-python',
    }), /白名单外文件/);

    const legacyOld = create(null);
    tempDirs.push(legacyOld);
    for (const name of ['common.ps1', 'setup-env.ps1', 'start-meridian.ps1']) {
      writeTestFile(legacyOld, `scripts/vision/${name}`, 'Write-Host helper\r\n');
    }
    writeTestFile(legacyOld, 'tools/vision/requirements.txt', 'torch==2.9.1\n');
    assert.throws(() => verifyStandalonePackageFiles(legacyOld, {
      windows: true,
    }), /export_onnx\.py/);
    assert.doesNotThrow(() => verifyStandalonePackageFiles(legacyOld, {
      windows: true,
      legacyCompatibility: true,
    }));
  } finally {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vision runtime directory resolves only profile whitelist files', () => {
  const runtimeDir = makeVisionRuntimeFixture([
    'onnxruntime.dll',
    ...OPTIONAL_PROVIDER_DLLS,
    ...OCR_MODEL_ENTRIES,
    'ocr/ppocr_keys_v1.txt',
    'ocr/notes.txt',
    'ocr/readme.txt',
    'ocr/notes.bin',
    'ocr/unlisted.onnx',
    'meridian-vision-burn.exe',
    'README.md',
  ]);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-stage-'));
  try {
    const full = resolveVisionRuntimeFiles('full', runtimeDir);
    assert.deepEqual(full.map(file => file.relative), [
      'vision-runtime/onnxruntime.dll',
      ...OPTIONAL_PROVIDER_DLLS.map(name => `vision-runtime/${name}`),
      ...OCR_MODEL_RELATIVES,
      'vision-runtime/ocr/ppocr_keys_v1.txt',
      'vision-runtime/meridian-vision-burn.exe',
    ]);
    assert.equal(
      full.some(file => /README|notes\.bin|notes\.txt|readme\.txt|unlisted\.onnx/.test(file.relative)),
      false,
    );

    const inference = resolveVisionRuntimeFiles('inference', runtimeDir);
    assert.deepEqual(inference.map(file => file.relative), [
      'vision-runtime/onnxruntime.dll',
      ...OPTIONAL_PROVIDER_DLLS.map(name => `vision-runtime/${name}`),
      ...OCR_MODEL_RELATIVES,
      'vision-runtime/ocr/ppocr_keys_v1.txt',
    ]);
    assert.deepEqual(
      resolveVisionRuntimeFiles('runtime', runtimeDir).map(file => file.relative),
      inference.map(file => file.relative),
    );
    assert.deepEqual(
      resolveVisionRuntimeFiles('train-rust', runtimeDir).map(file => file.relative),
      ['vision-runtime/meridian-vision-burn.exe'],
    );
    for (const profile of ['label', 'train-python', null]) {
      assert.throws(
        () => resolveVisionRuntimeFiles(profile, runtimeDir),
        /不使用外置原生运行库/,
      );
    }

    const subsetDir = makeVisionRuntimeFixture([
      'onnxruntime.dll',
      'DirectML.dll',
      ...OCR_MODEL_ENTRIES,
      'ocr/one.txt',
      'ocr/two.txt',
    ]);
    try {
      const subset = resolveVisionRuntimeFiles('inference', subsetDir);
      assert.deepEqual(subset.map(file => file.relative), [
        'vision-runtime/onnxruntime.dll',
        'vision-runtime/DirectML.dll',
        ...OCR_MODEL_RELATIVES,
      ]);
    } finally {
      fs.rmSync(subsetDir, { recursive: true, force: true });
    }

    copyVisionRuntimeFiles(full, stage);
    for (const file of full) {
      const copied = path.join(stage, ...file.relative.split('/'));
      assert.deepEqual(fs.readFileSync(copied), fs.readFileSync(file.source));
    }
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
});

test('vision runtime directory rejects missing, extra, linked, and sensitive entries', () => {
  const tempDirs = [];
  const fixture = entries => {
    const dir = makeVisionRuntimeFixture(entries);
    tempDirs.push(dir);
    return dir;
  };
  try {
    assert.throws(
      () => resolveVisionRuntimeFiles('full', fixture([
        ...OCR_MODEL_ENTRIES, 'meridian-vision-burn.exe',
      ])),
      /onnxruntime\.dll/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll',
      ])),
      /vision-runtime\/ocr/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll', ...OCR_MODEL_ENTRIES.slice(0, 2),
      ])),
      /ch_PP-OCRv4_rec_infer\.onnx/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll', 'ocr/a.onnx', 'ocr/b.onnx', 'ocr/c.onnx',
      ])),
      /ch_PP-OCRv4_det_infer\.onnx/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll', ...OCR_MODEL_ENTRIES,
        'ocr/ppocr_keys_v1.txt', 'ocr/keys.txt',
      ])),
      /最多允许 1 个受控字典/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('train-rust', fixture([
        'onnxruntime.dll', ...OCR_MODEL_ENTRIES,
      ])),
      /meridian-vision-burn\.exe/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll', ...OCR_MODEL_ENTRIES, '.env',
      ])),
      /敏感配置/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', fixture([
        'onnxruntime.dll', ...OCR_MODEL_ENTRIES, 'ocr/config.json',
      ])),
      /敏感配置/,
    );
    const empty = fixture(['onnxruntime.dll', ...OCR_MODEL_ENTRIES]);
    fs.writeFileSync(path.join(empty, 'onnxruntime.dll'), '');
    assert.throws(() => resolveVisionRuntimeFiles('inference', empty), /文件为空/);
    const emptyProvider = fixture([
      'onnxruntime.dll', 'DirectML.dll', ...OCR_MODEL_ENTRIES,
    ]);
    fs.writeFileSync(path.join(emptyProvider, 'DirectML.dll'), '');
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', emptyProvider),
      /DirectML\.dll.*文件为空|文件为空.*DirectML\.dll/,
    );
    assert.throws(
      () => resolveVisionRuntimeFiles('inference', path.join(os.tmpdir(), 'missing-vision-runtime-dir')),
      /不存在/,
    );

    const hardlinked = fixture(['onnxruntime.dll', ...OCR_MODEL_ENTRIES]);
    fs.linkSync(path.join(hardlinked, 'onnxruntime.dll'), path.join(hardlinked, 'hard-copy.bin'));
    assert.throws(() => resolveVisionRuntimeFiles('inference', hardlinked), /硬链接/);

    const linked = fixture(['onnxruntime.dll', ...OCR_MODEL_ENTRIES]);
    const linkTarget = fixture(['placeholder.txt']);
    fs.symlinkSync(
      linkTarget,
      path.join(linked, 'linked-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    assert.throws(() => resolveVisionRuntimeFiles('inference', linked), /符号链接|重解析点/);
  } finally {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime package metadata enforces bundled whitelist and external mode', () => {
  const runtimeDir = makeVisionRuntimeFixture();
  const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-runtime-package-'));
  try {
    const files = resolveVisionRuntimeFiles('full', runtimeDir);
    const relative = files.map(file => file.relative);
    const bundled = { mode: 'bundled', files: relative };
    copyVisionRuntimeFiles(files, packageRoot);
    assert.doesNotThrow(() => verifyVisionRuntimePackage(
      packageRoot,
      'full',
      bundled,
      { targets: ['portable'] },
    ));

    fs.rmSync(path.join(
      packageRoot,
      'vision-runtime',
      'ocr',
      'ch_PP-OCRv4_det_infer.onnx',
    ));
    assert.throws(() => verifyVisionRuntimePackage(
      packageRoot,
      'full',
      bundled,
      { targets: ['portable'] },
    ), /缺少视觉运行库文件/);
    fs.rmSync(path.join(packageRoot, 'vision-runtime'), { recursive: true, force: true });
    copyVisionRuntimeFiles(files, packageRoot);
    writeTestFile(packageRoot, 'vision-runtime/extra.dll', 'extra');
    assert.throws(() => verifyVisionRuntimePackage(
      packageRoot,
      'full',
      bundled,
      { targets: ['portable'] },
    ), /清单外文件/);

    fs.rmSync(path.join(packageRoot, 'vision-runtime'), { recursive: true, force: true });
    assert.throws(() => verifyVisionRuntimePackage(
      packageRoot,
      'inference',
      { mode: 'bundled', files: [] },
      { targets: ['portable'] },
    ), /缺少必需文件/);
    assert.doesNotThrow(() => verifyVisionRuntimePackage(
      packageRoot,
      'full',
      { mode: 'external', files: [] },
      { targets: ['portable'] },
    ));
    assert.doesNotThrow(() => verifyVisionRuntimePackage(packageRoot, 'label', null));
    assert.throws(
      () => verifyVisionRuntimePackage(packageRoot, 'label', { mode: 'external', files: [] }),
      /不应声明 visionRuntime/,
    );
    assert.throws(() => verifyVisionRuntimePackage(
      packageRoot,
      'train-rust',
      {
        mode: 'bundled',
        files: ['vision-runtime/DirectML.dll', 'vision-runtime/meridian-vision-burn.exe'],
      },
      { targets: ['portable'] },
    ), /不应包含 ONNX 运行库文件/);
    assert.throws(
      () => verifyVisionRuntimePackage(packageRoot, 'inference', undefined),
      /缺少 .*visionRuntime/,
    );

    assert.throws(() => verifyVisionPackageRuntime(packageRoot, {
      features: ['files'],
      visionProfile: 'inference',
      visionRuntime: { mode: 'external', files: [] },
      targets: ['portable'],
    }), /不一致/);
    assert.doesNotThrow(() => verifyVisionPackageRuntime(packageRoot, {
      features: ['vision'],
      visionProfile: 'inference',
      visionRuntime: { mode: 'external', files: [] },
      targets: ['portable'],
    }));
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('integrated vision profiles verify whitelisted tools and legacy compatibility', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-tools-'));
  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-legacy-tools-'));
  try {
    const labelMetadata = {
      features: ['files', 'vision'],
      visionProfile: 'label',
      visionRuntime: null,
      targets: ['server'],
    };
    assert.doesNotThrow(() => verifyVisionPackageRuntime(root, labelMetadata, { windows: true }));
    writeTestFile(root, VISION_PACKAGE_EXPORT_ONNX, '# export\n');
    assert.throws(
      () => verifyVisionPackageRuntime(root, labelMetadata, { windows: true }),
      /不应携带 Python/,
    );
    fs.rmSync(path.join(root, 'tools'), { recursive: true, force: true });

    writeVisionPythonTools(root);
    writeVisionBurnLicense(root);
    const fullMetadata = {
      features: ['files', 'vision'],
      visionProfile: 'full',
      visionRuntime: { mode: 'external', files: [] },
      targets: ['server'],
    };
    assert.doesNotThrow(() => verifyVisionPackageRuntime(root, fullMetadata, { windows: true }));
    fs.rmSync(path.join(root, ...VISION_PACKAGE_BURN_LICENSE.split('/')));
    assert.throws(
      () => verifyVisionPackageRuntime(root, fullMetadata, { windows: true }),
      /burn\/LICENSE/,
    );

    assert.doesNotThrow(() => verifyVisionPackageRuntime(legacyRoot, {
      features: ['files', 'vision'],
      targets: ['server'],
    }, { windows: true }));

    const legacyCompatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-tool-compat-'));
    try {
      writeVisionPythonTools(legacyCompatRoot);
      assert.throws(
        () => verifyVisionToolPackage(legacyCompatRoot, 'label'),
        /不应携带 Python/,
      );
      assert.doesNotThrow(() => verifyVisionToolPackage(legacyCompatRoot, null, {
        legacyCompatibility: true,
      }));
    } finally {
      fs.rmSync(legacyCompatRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  }
});

test('profile package target directory is isolated and explicit overrides are validated', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-package-targets-'));
  try {
    assert.equal(
      resolvePackageTargetDir({ root: temp, visionProfile: 'inference' }),
      path.join(temp, '.scratch', 'package-target-vision'),
    );
    assert.equal(
      resolvePackageTargetDir({
        root: temp,
        visionProfile: 'full',
        signingEnabled: true,
      }),
      path.join(temp, '.scratch', 'package-target-vision-signed'),
    );
    assert.equal(
      resolvePackageTargetDir({ root: temp, visionProfile: null }),
      path.join(temp, '.scratch', 'package-target'),
    );
    assert.equal(
      resolvePackageTargetDir({ root: temp, visionProfile: null, signingEnabled: true }),
      path.join(temp, '.scratch', 'package-target-signed'),
    );
    assert.equal(
      resolvePackageTargetDir({ root: temp, visionProfile: 'inference', explicitDir: 'custom-target' }),
      path.join(temp, 'custom-target'),
    );
    assert.equal(fs.existsSync(path.join(temp, '.scratch')), false);

    assert.throws(
      () => resolvePackageTargetDir({ root: temp, explicitDir: '' }),
      /不能为空/,
    );
    assert.throws(
      () => resolvePackageTargetDir({ root: temp, explicitDir: 'bad\0dir' }),
      /无效字符/,
    );
    assert.throws(
      () => resolvePackageTargetDir({ root: temp, explicitDir: temp }),
      /项目根目录/,
    );
    const file = writeTestFile(temp, 'not-a-dir', 'x');
    assert.throws(
      () => resolvePackageTargetDir({ root: temp, explicitDir: file }),
      /不是文件夹/,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('profile build environment passes MERIDIAN_VISION_PROFILE and clears stale values', () => {
  const fullPlan = releaseOptions(['--features', 'vision-full']);
  const env = createBuildEnvironment({
    baseEnv: {
      PATH: 'C:\\Windows\\System32',
      MERIDIAN_VISION_PROFILE: 'stale',
      KEEP_ME: '1',
    },
    targetDir: 'target-dir',
    plan: fullPlan,
    signtool: 'signtool.exe',
  });
  assert.equal(env.CARGO_TARGET_DIR, 'target-dir');
  assert.equal(env.MERIDIAN_PACKAGE_FEATURES, 'vision');
  assert.equal(env.MERIDIAN_VISION_PROFILE, 'full');
  assert.equal(env.KEEP_ME, '1');
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.TAURI_WINDOWS_SIGNTOOL_PATH, 'signtool.exe');

  const legacyPlan = releaseOptions(['--features', 'vision']);
  const legacyEnv = createBuildEnvironment({
    baseEnv: { MERIDIAN_VISION_PROFILE: 'stale' },
    targetDir: 'target-dir',
    plan: legacyPlan,
  });
  assert.equal(legacyEnv.MERIDIAN_VISION_PROFILE, undefined);
  assert.equal(legacyEnv.MERIDIAN_PACKAGE_FEATURES, 'vision');
  assert.equal(legacyEnv.CARGO_TARGET_DIR, 'target-dir');
});

test('launcher disables Python discovery for native profiles and preserves legacy behavior', {
  skip: process.platform !== 'win32',
}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-launcher-'));
  const localAppData = path.join(temp, 'local-app-data');
  const defaultRuntime = path.join(localAppData, 'MeridianVision', 'runtime');
  const defaultPython = writeTestFile(defaultRuntime, 'Scripts/python.exe', 'fake');
  writeTestFile(defaultRuntime, '.meridian-vision-env.json', '{}\n');
  const launcherSource = fs.readFileSync(
    new URL('./vision/launch-vision.cmd', import.meta.url),
  );
  const runCheck = kind => {
    const packageRoot = path.join(temp, kind);
    writeTestFile(packageRoot, 'meridian-desktop.exe', 'not executed');
    writeTestFile(packageRoot, 'scripts/vision/launch-vision.cmd', launcherSource);
    if (kind === 'legacy') {
      for (const name of ['common.ps1', 'setup-env.ps1', 'start-meridian.ps1']) {
        writeTestFile(packageRoot, `scripts/vision/${name}`, 'Write-Host helper\r\n');
      }
    }
    const launcher = path.join(packageRoot, 'scripts', 'vision', 'launch-vision.cmd');
    return spawnSync('cmd.exe', ['/d', '/c', launcher, '--check'], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        LOCALAPPDATA: localAppData,
        MERIDIAN_VISION_PYTHON: defaultPython,
      },
    });
  };
  try {
    const nativeResult = runCheck('native');
    assert.equal(
      nativeResult.status,
      0,
      `${nativeResult.stdout}\n${nativeResult.stderr}`,
    );
    assert.match(nativeResult.stdout, /Python runtime: not included by this package/);
    assert.match(nativeResult.stdout, /native runtime \(no Python discovery\)/);
    assert.doesNotMatch(nativeResult.stdout, /runtime-enabled|python\.exe/i);

    const legacyResult = runCheck('legacy');
    assert.equal(
      legacyResult.status,
      0,
      `${legacyResult.stdout}\n${legacyResult.stderr}`,
    );
    assert.match(legacyResult.stdout, /python\.exe/i);
    assert.match(legacyResult.stdout, /runtime-enabled/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('standalone runtime data requires vision-v1 and never creates meridian.sqlite', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-vision-data-'));
  const dataDir = path.join(temp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    assert.throws(() => assertStandaloneDataIsolation(temp, dataDir), /vision-v1/);
    fs.mkdirSync(path.join(dataDir, 'vision-v1'), { recursive: true });
    assert.doesNotThrow(() => assertStandaloneDataIsolation(temp, dataDir));
    fs.writeFileSync(path.join(dataDir, 'meridian.sqlite'), 'not allowed');
    assert.throws(() => assertStandaloneDataIsolation(temp, dataDir), /主程序 SQLite/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('artifact checker prints only allowlisted startup diagnostics', () => {
  const lines = safeDiagnosticLines([
    'token=secret C:\\Users\\private',
    '[meridian-desktop] meridian-desktop 0.2.0 startup-failure category=webview-init code=0x800700AA',
    'random panic with token=abc',
  ].join('\n'));
  assert.deepEqual(lines, [
    '[meridian-desktop] meridian-desktop 0.2.0 startup-failure category=webview-init code=0x800700AA',
  ]);
});
