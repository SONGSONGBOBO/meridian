import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const integrityScript = fileURLToPath(new URL('./windows-integrity.ps1', import.meta.url));
const signatureScript = fileURLToPath(new URL('./verify-windows-signature.ps1', import.meta.url));

export const DEFAULT_WINDOWS_TIMESTAMP_URL = 'http://timestamp.digicert.com';

export function sddlHasLowIntegrity(sddl) {
  if (typeof sddl !== 'string') return false;
  return /S:[A-Z]*\(ML;[^)]*;(?:LW|S-1-16-4096)\)/i.test(sddl);
}

export function pathIntegrityChain(target, pathExists = fs.existsSync) {
  let current = path.resolve(target);
  while (!pathExists(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const chain = [];
  while (true) {
    if (pathExists(current)) chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

export function resolveWindowsReleaseOutput({
  root,
  version,
  explicitOutputDir,
  channel = 'app',
  platform = process.platform,
  isPathLow,
  pathExists = fs.existsSync,
}) {
  if (!['app', 'variants', 'vision'].includes(channel)) throw new Error('无效的发布分类');
  const local = path.resolve(root, 'release', channel);
  if (platform !== 'win32') return explicitOutputDir ? path.resolve(root, explicitOutputDir) : local;
  if (!/^[0-9A-Za-z._+-]+$/.test(version) || version === '.' || version === '..') {
    throw new Error('无效的版本号，无法选择 Windows 发布目录');
  }

  const low = target => {
    const paths = pathIntegrityChain(target, pathExists);
    return isPathLow ? paths.some(isPathLow) : inspectWindowsPathsLow(paths).some(Boolean);
  };
  const checkNormal = (target, label) => {
    if (low(target)) {
      throw new Error(`${label}位于低完整性（Low Integrity）目录：${target}。请选择普通用户可写文件夹，或重新解压可信发布包。`);
    }
  };

  if (explicitOutputDir) {
    const explicit = path.resolve(root, explicitOutputDir);
    checkNormal(explicit, '指定输出目录');
    return explicit;
  }

  // A junction is a convenience for people browsing the project. Publication
  // and cleanup use the independently derived, checked physical path only.
  const entry = path.resolve(root, 'release');
  if (!fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() && !low(local)) return local;
  const fallback = path.resolve(root, '..', 'releases', 'meridian', 'current', channel);
  checkNormal(fallback, '备用发布目录');
  return fallback;
}

export function ensureProjectReleaseEntry(root, outputBase) {
  const physical = path.dirname(outputBase);
  const entry = path.resolve(root, 'release');
  if (entry === physical) return;
  if (physical !== path.resolve(root, '..', 'releases', 'meridian', 'current')) {
    throw new Error('拒绝链接到非托管发布目录');
  }
  const existing = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!existing) fs.symlinkSync(physical, entry, 'junction');
  if (!fs.lstatSync(entry).isSymbolicLink()
    || fs.realpathSync.native(entry).toLowerCase() !== physical.toLowerCase()) {
    throw new Error('项目 release 入口已被其他目录占用，已保留原目录：' + entry);
  }
}

export function inspectWindowsIntegrity(paths, {
  runner = spawnSync,
  script = integrityScript,
  batchSize = 32,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  if (process.platform !== 'win32') {
    throw new Error('Windows 完整性检查仅支持 Windows');
  }
  const unique = [...new Set(paths.map(item => path.resolve(item)))];
  const rows = [];
  for (let index = 0; index < unique.length; index += batchSize) {
    const batch = unique.slice(index, index + batchSize);
    const encoded = Buffer.from(JSON.stringify(batch), 'utf8').toString('base64');
    const result = runner(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
        '-File', script, '-EncodedPathsB64', encoded,
      ],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().slice(0, 500);
      throw new Error('无法检查 Windows 文件完整性标签' + (detail ? `：${detail}` : ''));
    }
    const parsed = JSON.parse(result.stdout || '[]');
    rows.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  if (rows.length !== unique.length) {
    throw new Error('Windows 文件完整性检查返回结果不完整');
  }
  return unique.map((file, index) => ({
    path: file,
    low: sddlHasLowIntegrity(rows[index]?.sddl),
  }));
}

export function inspectWindowsPathsLow(paths, options) {
  return inspectWindowsIntegrity(paths, options).map(item => item.low);
}

export function assertWindowsPathsNormal(paths, label) {
  const checked = inspectWindowsIntegrity(paths);
  const low = checked.find(item => item.low);
  if (low) {
    throw new Error(`${label}检测到低完整性文件：${low.path}。拒绝继续；请使用普通文件夹重新构建或解压。`);
  }
}

export function assertWindowsExecutableUnsigned(file, env = process.env) {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command',
      "$sig = Get-AuthenticodeSignature -LiteralPath $env:MERIDIAN_VERIFY_FILE; " +
      "if ($sig.SignerCertificate -or $sig.TimeStamperCertificate -or " +
      "$sig.SignatureType -ne [System.Management.Automation.SignatureType]::None -or " +
      "$sig.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) { exit 22 }",
    ],
    {
      env: { ...env, MERIDIAN_VERIFY_FILE: file },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `未签名发布校验失败：${path.basename(file)} 实际带有签名，与 release.json 未签名模式不一致。构建已中断。`,
    );
  }
}

export function resolveWindowsSigningOptions(enabled, env = process.env) {
  if (!enabled) return { enabled: false, status: 'unsigned' };
  const thumbprint = String(env.MERIDIAN_WINDOWS_CERT_THUMBPRINT ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(thumbprint)) {
    throw new Error(
      '显式启用 Windows 签名时必须通过 MERIDIAN_WINDOWS_CERT_THUMBPRINT 提供 40 位 SHA1 证书指纹。',
    );
  }
  const timestampUrl = String(
    env.MERIDIAN_WINDOWS_TIMESTAMP_URL ?? DEFAULT_WINDOWS_TIMESTAMP_URL,
  ).trim();
  let parsed;
  try {
    parsed = new URL(timestampUrl);
  } catch {
    throw new Error('MERIDIAN_WINDOWS_TIMESTAMP_URL 不是有效的 HTTP(S) 地址');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('MERIDIAN_WINDOWS_TIMESTAMP_URL 仅支持 HTTP(S) 地址');
  }
  return {
    enabled: true,
    status: 'authenticode-sha256-timestamp',
    certificateThumbprint: thumbprint,
    timestampUrl,
  };
}

export function findWindowsSigntool(env = process.env) {
  const explicit = String(env.TAURI_WINDOWS_SIGNTOOL_PATH ?? '').trim();
  if (explicit) {
    if (fs.existsSync(explicit)) return path.resolve(explicit);
    throw new Error('TAURI_WINDOWS_SIGNTOOL_PATH 指向的 signtool.exe 不存在');
  }

  const arch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'ia32' ? 'x86' : 'x64');
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles].filter(Boolean);
  for (const root of roots) {
    const bin = path.join(root, 'Windows Kits', '10', 'bin');
    if (!fs.existsSync(bin)) continue;
    const versions = fs.readdirSync(bin).sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
    for (const version of versions) {
      const candidate = path.join(bin, version, arch, 'signtool.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const where = spawnSync('where.exe', ['signtool.exe'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (where.status === 0) {
    const candidate = String(where.stdout || '').split(/\r?\n/).map(line => line.trim()).find(Boolean);
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error('显式启用 Windows 签名时未找到 signtool.exe（需要 Windows SDK）。');
}

export function assertExistingWindowsCertificate(thumbprint, env = process.env) {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command',
      "$thumb = ([string]$env:MERIDIAN_WINDOWS_CERT_THUMBPRINT).Trim(); " +
      "$cert = Get-Item -LiteralPath ('Cert:\\CurrentUser\\My\\' + $thumb) -ErrorAction SilentlyContinue; " +
      "if (-not $cert -or -not $cert.HasPrivateKey) { exit 3 }",
    ],
    {
      env: { ...env, MERIDIAN_WINDOWS_CERT_THUMBPRINT: thumbprint },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (result.status !== 0) {
    throw new Error('显式签名失败：CurrentUser\\My 中未找到带私钥的指定证书。不会自动申请或安装证书。');
  }
}

export function windowsAuthenticodeSignArgs(thumbprint, timestampUrl, file) {
  if (!/^[0-9A-F]{40}$/.test(thumbprint)) {
    throw new Error('无效的 Windows 签名证书指纹');
  }
  let parsed;
  try {
    parsed = new URL(timestampUrl);
  } catch {
    throw new Error('无效的 Windows 签名时间戳地址');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Windows 签名时间戳地址仅支持 HTTP(S)');
  }
  return [
    'sign', '/fd', 'SHA256', '/sha1', thumbprint,
    '/tr', timestampUrl, '/td', 'SHA256', '/v', file,
  ];
}

export function signWindowsExecutable(file, signing, env = process.env) {
  const signtool = findWindowsSigntool(env);
  if (inspectWindowsAuthenticode(file, signing.certificateThumbprint, env, signtool).valid) {
    return;
  }
  const result = spawnSync(
    signtool,
    windowsAuthenticodeSignArgs(signing.certificateThumbprint, signing.timestampUrl, file),
    { encoding: 'utf8', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Windows Authenticode 签名失败：${path.basename(file)}`);
  }
  verifyWindowsAuthenticode(file, signing.certificateThumbprint, env, signtool);
}

function inspectWindowsAuthenticode(file, expectedThumbprint, env = process.env, signtool = findWindowsSigntool(env)) {
  const verify = spawnSync(signtool, ['verify', '/pa', '/v', file], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (verify.error) throw verify.error;
  if (verify.status !== 0) {
    return { valid: false, stage: 'signtool' };
  }
  const inspection = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
      '-File', signatureScript,
    ],
    {
      env: {
        ...env,
        MERIDIAN_VERIFY_FILE: file,
        MERIDIAN_WINDOWS_CERT_THUMBPRINT: expectedThumbprint,
      },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (inspection.error) throw inspection.error;
  let details;
  try {
    details = JSON.parse(inspection.stdout || '{}');
  } catch {
    details = {};
  }
  if (inspection.status !== 0 || details.valid !== true
    || details.digest !== 'SHA256' || details.timestampDigest !== 'SHA256') {
    return { valid: false, stage: 'identity' };
  }
  return { valid: true };
}

export function isWindowsAuthenticodeValid(file, expectedThumbprint, env = process.env) {
  return inspectWindowsAuthenticode(file, expectedThumbprint, env).valid;
}

export function verifyWindowsAuthenticode(file, expectedThumbprint, env = process.env, signtool = findWindowsSigntool(env)) {
  const result = inspectWindowsAuthenticode(file, expectedThumbprint, env, signtool);
  if (!result.valid) {
    if (result.stage === 'signtool') {
      throw new Error(`Windows Authenticode 校验失败：${path.basename(file)}。构建已中断。`);
    }
    throw new Error(`Windows 签名证书或时间戳校验失败：${path.basename(file)}。构建已中断。`);
  }
}

export function assertReplaceableReleaseOutput(baseDir, name) {
  const output = path.join(baseDir, name);
  const archive = output + '.zip';
  if (fs.existsSync(output)) {
    if (!fs.statSync(output).isDirectory()) {
      throw new Error(`拒绝覆盖非发布目录 ${output}`);
    }
    const marker = path.join(output, 'release.json');
    const hashes = path.join(output, 'SHA256SUMS.txt');
    if (!fs.existsSync(marker) || !fs.statSync(marker).isFile()
      || !fs.existsSync(hashes) || !fs.statSync(hashes).isFile()) {
      throw new Error(`拒绝覆盖非发布目录 ${output}`);
    }
    let metadata;
    try {
      metadata = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      throw new Error(`拒绝覆盖非发布目录 ${output}：release.json 无效`);
    }
    if (metadata.name !== name) {
      throw new Error(`拒绝覆盖其他发布目录 ${output}`);
    }
  } else if (fs.existsSync(archive)) {
    throw new Error(`拒绝覆盖非发布压缩包 ${archive}`);
  }
  if (fs.existsSync(archive) && !fs.statSync(archive).isFile()) {
    throw new Error(`拒绝覆盖非发布压缩包 ${archive}`);
  }
}

export function prepareReleaseOutputBase(baseDir, label = '发布输出目录') {
  if (process.platform === 'win32') {
    for (let p = baseDir; ; p = path.dirname(p)) {
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('发布写入路径不能经过链接：' + p);
      }
      if (path.dirname(p) === p) break;
    }
  }
  fs.mkdirSync(baseDir, { recursive: true });
  if (!fs.statSync(baseDir).isDirectory()) {
    throw new Error(`${label}不是文件夹：${baseDir}`);
  }
  if (process.platform === 'win32') {
    assertWindowsPathsNormal(pathIntegrityChain(baseDir), label);
  }
}

export function publishReleaseVariant({
  output,
  outputArchive,
  stage,
  stageArchive,
  previous,
  previousArchive = previous + '.zip',
  fileSystem = fs,
  warn = console.warn,
}) {
  const hadOutput = fileSystem.existsSync(output);
  const hadArchive = fileSystem.existsSync(outputArchive);
  let backedUpOutput = false;
  let backedUpArchive = false;
  let movedStage = false;
  try {
    if (hadOutput) {
      fileSystem.renameSync(output, previous);
      backedUpOutput = true;
    }
    if (hadArchive) {
      fileSystem.renameSync(outputArchive, previousArchive);
      backedUpArchive = true;
    }
    fileSystem.renameSync(stage, output);
    movedStage = true;
    fileSystem.renameSync(stageArchive, outputArchive);
    return { published: true };
  } catch (error) {
    if (movedStage && fileSystem.existsSync(output) && !fileSystem.existsSync(stage)) {
      try {
        fileSystem.renameSync(output, stage);
      } catch {
        try {
          fileSystem.rmSync(output, { recursive: true, force: true, maxRetries: 2 });
        } catch {
          warn('无法收回半发布目录 ' + output + '，请手动检查');
        }
      }
    }
    if (backedUpOutput && fileSystem.existsSync(previous) && !fileSystem.existsSync(output)) {
      try {
        fileSystem.renameSync(previous, output);
      } catch {
        warn('恢复上一版发布目录失败，备份保留在 ' + previous);
      }
    }
    if (backedUpArchive && fileSystem.existsSync(previousArchive) && !fileSystem.existsSync(outputArchive)) {
      try {
        fileSystem.renameSync(previousArchive, outputArchive);
      } catch {
        warn('恢复上一版发布压缩包失败，备份保留在 ' + previousArchive);
      }
    }
    throw error;
  }
}
