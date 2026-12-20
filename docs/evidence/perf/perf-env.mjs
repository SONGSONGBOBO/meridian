// Sanitized hardware/software metadata for the performance report.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CWD, SCRATCH, isoNow, writeRaw } from './perf-common.mjs';

function sha256(rel) {
  const file = path.join(CWD, rel);
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch { return null; }
}

function ps(cmd) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${cmd}`], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    }).trim();
  } catch (e) { return `ERROR: ${String(e.message).slice(0, 200)}`; }
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: CWD, encoding: 'utf8', timeout: 10000 }).trim();
  } catch { return null; }
}

const cpus = os.cpus();
const hardwareRaw = ps([
  "$p = Get-CimInstance Win32_Processor | Select-Object -First 1;",
  "$cs = Get-CimInstance Win32_ComputerSystem;",
  "$os = Get-CimInstance Win32_OperatingSystem;",
  "[pscustomobject]@{cpuName=$p.Name; cores=$p.NumberOfCores; logical=$p.NumberOfLogicalProcessors;",
  "maxClockMHz=$p.MaxClockSpeed; ramTotalBytes=[int64]$cs.TotalPhysicalMemory;",
  "osCaption=$os.Caption; osVersion=$os.Version; osBuild=$os.BuildNumber; osArch=$os.OSArchitecture} | ConvertTo-Json -Compress",
].join(' '));

let cim = null;
try { cim = JSON.parse(hardwareRaw); } catch {}

let disk = null;
try {
  const st = fs.statfsSync(CWD);
  disk = { totalGB: Math.round((st.blocks * st.bsize) / 1e9 * 10) / 10, availableGB: Math.round((st.bavail * st.bsize) / 1e9 * 10) / 10 };
} catch {}

let serverVersion = null;
let serverSystem = null;
try {
  const ws = fs.readFileSync(path.join(CWD, 'Cargo.toml'), 'utf8');
  const m = ws.match(/\[workspace\.package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m);
  serverVersion = m ? m[1] : null;
} catch {}
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(CWD, 'package.json'), 'utf8'));
  serverSystem = { name: pkg.name, version: pkg.version, packageManager: pkg.packageManager || null };
} catch {}

function fileStat(rel) {
  const st = fs.statSync(path.join(CWD, rel));
  return { path: rel, bytes: st.size, mtime: st.mtime.toISOString(), sha256: sha256(rel) };
}

const result = {
  collectedAt: isoNow(),
  hardware: {
    cpuModel: cim?.cpuName?.trim() || cpus[0]?.model || null,
    physicalCores: cim?.cores ?? null,
    logicalProcessors: cim?.logical ?? cpus.length,
    maxClockMHz: cim?.maxClockMHz ?? null,
    ramTotalBytes: cim?.ramTotalBytes ?? os.totalmem(),
    ramTotalGiB: Math.round(((cim?.ramTotalBytes ?? os.totalmem()) / 2 ** 30) * 10) / 10,
    osCaption: cim?.osCaption ?? null,
    osVersion: cim?.osVersion ?? null,
    osBuild: cim?.osBuild ?? null,
    osArch: cim?.osArch ?? os.arch(),
    osRelease: os.release(),
    workspaceDriveFree: disk,
  },
  software: {
    node: process.version,
    v8: process.versions.v8,
    sqliteNodeBuiltin: process.versions.sqlite || null,
    powershell: ps("$PSVersionTable.PSVersion.ToString()"),
    rustc: ps("rustc --version"),
    cargo: ps("cargo --version"),
    pnpm: ps("pnpm --version"),
    gitHead: git(['rev-parse', 'HEAD']),
    gitBranch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    workspacePackage: serverSystem,
    serverCargoVersion: serverVersion,
  },
  binaries: {
    server: fileStat('target/release/meridian-server.exe'),
    fakeYtdlp: fileStat('target/debug/meridian-fake-ytdlp.exe'),
  },
  frontendBuild: {
    indexHtml: fileStat('apps/web/dist/index.html'),
    assetCount: fs.readdirSync(path.join(CWD, 'apps/web/dist/assets')).length,
  },
  notes: [
    'Only hardware/software facts; tokens and absolute user paths are intentionally omitted.',
    'gitHead is the checkout state at benchmark time; the release binary was built earlier (see mtime/sha256).',
  ],
};
writeRaw('perf-raw-env.json', result);
console.log(JSON.stringify(result, null, 2));
