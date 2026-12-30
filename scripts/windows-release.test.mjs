import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertReplaceableReleaseOutput,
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
  const dist = path.join(root, 'dist');
  const version = '9.8.7';
  const fallback = path.resolve(root, '..', 'releases', 'meridian', version);

  assert.equal(
    resolveWindowsReleaseOutput({
      root, version, platform: 'win32', isPathLow: () => false, pathExists: () => true,
    }),
    dist,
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
  assert.equal(env.WEBVIEW2_USER_DATA_FOLDER, 'C:\\temp\\webview2');
  assert.equal(env.MERIDIAN_DATA_DIR, 'C:\\temp\\data');
  assert.equal(env.MERIDIAN_ROOT, 'C:\\temp\\share');
  assert.equal(env.MERIDIAN_DISABLE_CLIPBOARD, '1');
  assert.equal(env.MERIDIAN_DISABLE_NETWORK_SHARE, '1');
  assert.equal(env.MERIDIAN_DISABLE_LEGACY_IMPORT, '1');
  assert.equal(env.MERIDIAN_NO_DIALOG, '1');
  assert.equal(env.MERIDIAN_STARTUP_LOG, 'C:\\temp\\startup.log');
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
