import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isVisionStandalone } from './release-options.mjs';

const verifier = fileURLToPath(new URL('./verify-release.ps1', import.meta.url));
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function releaseChannel(plan) {
  if (isVisionStandalone(plan.features)) return 'vision';
  if (plan.suffix === '-all' || plan.suffix.startsWith('-all-')) return 'app';
  return plan.suffix ? 'variants' : 'app';
}

export function managedRelease(plan, platform = process.platform) {
  return platform === 'win32' && !plan.outputDir && !plan.dryRun;
}

export function verifyDistribution(directory) {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
    '-File', verifier, '-Package', directory,
  ], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/)[0];
    throw new Error(`无法确认发布包完整且未占用：${directory} ${detail}`);
  }
  const prefix = fs.realpathSync.native(directory).toLowerCase() + path.sep;
  for (const file of JSON.parse(result.stdout)) {
    if (fs.existsSync(file) && fs.realpathSync.native(file).toLowerCase().startsWith(prefix)) {
      throw new Error('发布包正在运行，保持原样：' + directory);
    }
  }
}

function earlierVersion(left, right) {
  if (!stableVersion.test(left) || !stableVersion.test(right)) return false;
  const a = left.split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  const index = a.findIndex((part, i) => part !== b[i]);
  return index >= 0 && a[index] < b[index];
}

function plainDirectory(dir) {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  return info?.isDirectory() && !info.isSymbolicLink();
}

// Inspect direct children only. No recursive search through runtime or user data.
export function previousOutputs(base, name) {
  const pattern = /^Meridian-(\d+\.\d+\.\d+)-(windows-(?:x64|x86|arm64)(?:-[a-z0-9]+)*)$/;
  const current = pattern.exec(name);
  if (!current || !path.isAbsolute(base) || !['app', 'vision', 'variants'].includes(path.basename(base))
      || !plainDirectory(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).flatMap(entry => {
    const prior = pattern.exec(entry.name);
    return entry.isDirectory() && !entry.isSymbolicLink() && prior && prior[2] === current[2]
      && earlierVersion(prior[1], current[1]) ? [path.join(base, entry.name)] : [];
  });
}

function metadata(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, 'release.json'), 'utf8'));
}

function sameVariant(previous, current) {
  return Array.isArray(previous.features) && JSON.stringify(previous.features) === JSON.stringify(current.features)
    && previous.bundledYtDlp === current.bundledYtDlp
    && previous.visionRuntime?.mode === current.visionRuntime?.mode
    && (previous.visionProfile ?? null) === (current.visionProfile ?? null)
    && Array.isArray(previous.targets) && JSON.stringify(previous.targets) === JSON.stringify(current.targets)
    && previous.signing === current.signing;
}

// Move the pair out of the way together. If the second rename is blocked,
// restore the directory instead of leaving half of a release at the old path.
function retire(directory) {
  const base = path.dirname(directory);
  if (fs.realpathSync.native(directory).toLowerCase() !== directory.toLowerCase()) {
    throw new Error('发布路径已变更');
  }
  const temp = fs.mkdtempSync(path.join(base, '.retire-'));
  const saved = path.join(temp, path.basename(directory));
  try {
    fs.renameSync(directory, saved);
    try {
      fs.renameSync(directory + '.zip', saved + '.zip');
    } catch (error) {
      fs.renameSync(saved, directory);
      throw error;
    }
  } catch (error) {
    if (!fs.existsSync(saved)) fs.rmdirSync(temp);
    throw error;
  }
  if (path.dirname(fs.realpathSync.native(temp)).toLowerCase() !== base.toLowerCase()) {
    throw new Error('清理暂存目录已变更');
  }
  fs.rmSync(temp, { recursive: true, maxRetries: 2 });
}

export function pruneReleaseHistory(base, name, { warn = console.warn, log = console.log } = {}) {
  const candidates = previousOutputs(base, name);
  if (!candidates.length) return;
  const output = path.join(base, name);
  verifyDistribution(output);
  const current = metadata(output);
  if (current.name !== name) return;
  for (const directory of candidates) {
    try {
      verifyDistribution(directory);
      if (!sameVariant(metadata(directory), current)) continue;
      retire(directory);
      log('已清理旧发布包及 ZIP：' + directory);
    } catch (error) {
      warn('跳过旧发布包 ' + directory + '。' + error.message);
    }
  }
}
