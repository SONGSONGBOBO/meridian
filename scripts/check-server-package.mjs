#!/usr/bin/env node
// Smoke-test the actual release, including the embedded frontend (no Vite server).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  isPythonVisionProfile,
  normalizeVisionProfile,
  visionProfileRequiresRuntime,
  visionRequirementsFor,
  verifyVisionRuntimePackage,
  verifyVisionToolPackage,
} from './vision-profiles.mjs';

const EXTERNAL_ENV_PREFIXES = ['MERIDIAN_', 'OPENCODE_', 'LANF_', 'WEBVIEW2_', 'TAURI_WINDOWS_'];
const CREDENTIAL_ENV_PATTERN =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET(?:_KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)(?:_|$)/i;

const STANDALONE_BLOCKED_API_ROUTES = [
  '/api/capabilities',
  '/api/events',
  '/api/overview',
  '/api/settings',
  '/api/system/dirs',
  '/api/share-groups',
  '/api/share-groups/launch',
  '/api/share-groups/enroll',
  '/api/share-groups/verify',
  '/api/share-groups/depart',
  '/api/files',
  '/api/files/search?q=meridian&limit=5',
  '/api/files/raw?path=missing',
  '/api/search/index',
  '/api/search/index/cover-cache',
  '/api/media/sources',
  '/api/media/videos',
  '/api/live/catalog',
  '/api/music/library',
  '/api/media/folder?path=',
  '/api/downloads',
  '/api/downloads/policy',
  '/api/parse-items',
  '/api/history/parse',
  '/api/history/downloads',
  '/api/library/scan',
  '/api/clipboard',
  '/api/clipboard/settings',
  '/api/books',
  '/api/tools/detect',
  '/api/videos/1/thumb',
];

export function isVisionStandalonePlan(plan) {
  return (
    Array.isArray(plan?.features) &&
    plan.features.length === 1 &&
    plan.features[0] === 'vision'
  );
}

export function sanitizedBaseEnvironment(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (EXTERNAL_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    if (CREDENTIAL_ENV_PATTERN.test(upper)) continue;
    env[key] = value;
  }
  return env;
}

export function buildIsolatedServerEnv(baseEnv = process.env) {
  return {
    ...sanitizedBaseEnvironment(baseEnv),
    MERIDIAN_DISABLE_LEGACY_IMPORT: '1',
  };
}

export function serverLaunchArgs(standalone) {
  return standalone
    ? ['--data-dir', 'data', '--host', '127.0.0.1', '--port', '0']
    : ['--root', 'share', '--data-dir', 'data', '--host', '127.0.0.1', '--port', '0'];
}

function normalizeDocument(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trimEnd();
}

function resolveInside(root, relative) {
  const target = path.resolve(root, ...relative.split('/'));
  const prefix = path.resolve(root) + path.sep;
  assert.ok(target.startsWith(prefix), `发布包路径越界：${relative}`);
  return target;
}

function readRequiredPackageFile(root, relative) {
  const target = resolveInside(root, relative);
  assert.ok(
    fs.existsSync(target) && fs.statSync(target).isFile(),
    `独立版缺少必需文件：${relative}`,
  );
  const text = fs.readFileSync(target, 'utf8');
  assert.ok(text.trim().length > 0, `独立版文件为空：${relative}`);
  return text;
}

function directoryHasFile(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory() && directoryHasFile(file)) return true;
  }
  return false;
}

export function verifyStandalonePackageFiles(
  root,
  {
    windows = false,
    requireLauncher = windows,
    visionProfile = null,
    legacyCompatibility = false,
  } = {},
) {
  const packageRoot = path.resolve(root);
  const profile = normalizeVisionProfile(visionProfile);
  readRequiredPackageFile(packageRoot, 'LICENSE');
  const visionDoc = readRequiredPackageFile(packageRoot, 'docs/VISION.md');
  const readme = readRequiredPackageFile(packageRoot, 'README.md');
  assert.equal(
    normalizeDocument(readme),
    normalizeDocument(visionDoc),
    '独立版 README.md 应使用 docs/VISION.md 的内容',
  );
  readRequiredPackageFile(packageRoot, 'docs/VISION_ACTIONS.md');

  const usage = readRequiredPackageFile(packageRoot, '使用说明.txt');
  assert.match(usage, /(?:vision|视觉|标注|识别)/i, '独立版使用说明缺少视觉用途说明');
  assert.doesNotMatch(
    usage,
    /本机可浏览本机文件|远程设备只可访问共享目录|共享目录之外|局域网访问请指定|--root\b/,
    '独立版使用说明不应包含普通版文件共享或远程访问说明',
  );

  const scriptsDir = resolveInside(packageRoot, 'scripts/vision');
  assert.ok(
    fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory(),
    '独立版缺少 scripts/vision 目录',
  );
  assert.ok(directoryHasFile(scriptsDir), '独立版 scripts/vision 目录为空');
  const pythonHelperScripts = ['common.ps1', 'setup-env.ps1', 'start-meridian.ps1'];
  const requirements = visionRequirementsFor(profile);
  if (isPythonVisionProfile(profile)) {
    for (const file of pythonHelperScripts) {
      readRequiredPackageFile(packageRoot, `scripts/vision/${file}`);
    }
    for (const file of requirements.required) {
      readRequiredPackageFile(packageRoot, `tools/vision/${file}`);
    }
  } else {
    for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === 'launch-vision.cmd') continue;
      assert.fail(
        `视觉 profile ${profile} 不应携带 Python 辅助脚本或其他文件：scripts/vision/${entry.name}`,
      );
    }
  }
  verifyVisionToolPackage(packageRoot, profile, { legacyCompatibility });
  if (windows) {
    readRequiredPackageFile(packageRoot, 'scripts/vision/launch-vision.cmd');
    if (requireLauncher) {
      readRequiredPackageFile(packageRoot, '启动视觉训练.cmd');
    }
  }
}

export function verifyVisionPackageRuntime(root, metadata, { windows = false } = {}) {
  const profile = normalizeVisionProfile(metadata.visionProfile ?? null);
  const hasVision = Array.isArray(metadata.features)
    && metadata.features.includes('vision');
  if (profile && !hasVision) {
    throw new Error('release.json 的 visionProfile 与 features 不一致');
  }
  if (!hasVision && metadata.visionRuntime !== undefined && metadata.visionRuntime !== null) {
    throw new Error('未启用 vision 的发布包不应声明 visionRuntime');
  }
  verifyVisionRuntimePackage(root, profile, metadata.visionRuntime, {
    windows,
    targets: metadata.targets ?? [],
  });
  if (hasVision) {
    verifyVisionToolPackage(root, profile, {
      legacyCompatibility:
        metadata.visionProfile === undefined && metadata.visionRuntime === undefined,
    });
  }
  return profile;
}

function findNamedFile(directory, namePattern) {
  if (!fs.existsSync(directory)) return null;
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isFile() && namePattern.test(entry.name)) return target;
      if (entry.isDirectory()) pending.push(target);
    }
  }
  return null;
}

export function assertStandaloneDataIsolation(searchRoot, dataDir) {
  const marker = path.join(dataDir, 'vision-v1');
  assert.ok(
    fs.existsSync(marker) && fs.statSync(marker).isDirectory(),
    `独立版未在隔离目录初始化视觉数据标记：${marker}`,
  );
  const database = findNamedFile(
    searchRoot,
    /^meridian\.sqlite(?:-wal|-shm)?$/i,
  );
  assert.equal(
    database,
    null,
    `独立版不应创建或访问主程序 SQLite 数据库：${database}`,
  );
}

async function checkServerPackage(directory) {
  const dir = path.resolve(directory);
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));
  assert.ok(Array.isArray(plan.features), 'release.json 缺少 features');
  assert.ok(Array.isArray(plan.targets), 'release.json 缺少 targets');
  assert.ok(plan.targets.includes('server'));
  const has = feature => plan.features.includes(feature);
  const standalone = isVisionStandalonePlan(plan);
  const legacyCompatibility =
    plan.visionProfile === undefined && plan.visionRuntime === undefined;
  const visionProfile = verifyVisionPackageRuntime(dir, plan, {
    windows: process.platform === 'win32',
  });
  assert.equal(plan.everything === true, has('everything'), 'release.json everything mismatch');
  const ext = process.platform === 'win32' ? '.exe' : '';
  assert.ok(
    fs.existsSync(path.join(dir, 'meridian-server' + ext)),
    '发布包缺少 meridian-server 可执行文件',
  );
  assert.equal(
    fs.existsSync(path.join(dir, 'resources/bin/yt-dlp' + ext)),
    plan.bundledYtDlp,
  );
  const checksumLines = fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(checksumLines.length > 0, 'SHA256SUMS.txt 为空');
  const packagePrefix = path.resolve(dir) + path.sep;
  for (const line of checksumLines) {
    assert.match(line, /^[0-9a-f]{64}  .+$/, 'SHA256SUMS.txt 格式无效');
    const relative = line.slice(66);
    assert.ok(!path.isAbsolute(relative), '校验路径不得为绝对路径');
    const target = path.resolve(dir, relative.replaceAll('/', path.sep));
    assert.ok(target.startsWith(packagePrefix), `校验路径越出发布目录：${relative}`);
    assert.ok(fs.existsSync(target) && fs.statSync(target).isFile(), `校验文件缺失：${relative}`);
    const hash = createHash('sha256')
      .update(fs.readFileSync(target))
      .digest('hex');
    assert.equal(hash, line.slice(0, 64), line);
  }
  if (standalone) {
    assert.equal(plan.bundledYtDlp, false, '独立版不应附带 yt-dlp');
    verifyStandalonePackageFiles(dir, {
      windows: process.platform === 'win32',
      visionProfile,
      legacyCompatibility,
    });
  }
  if (
    visionProfile
    && visionProfileRequiresRuntime(visionProfile)
    && plan.visionRuntime?.mode === 'external'
    && !fs.existsSync(path.join(dir, 'vision-runtime'))
  ) {
    console.log(
      plan.name + ' 结构/哈希 OK；原生视觉运行库按约定外置且未随包提供，跳过服务启动检查',
    );
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-package-'));
  const env = buildIsolatedServerEnv(process.env);
  const child = spawn(
    path.join(dir, 'meridian-server' + ext),
    serverLaunchArgs(standalone),
    {
      cwd: tmp,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  let spawnError = null;
  const closed = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', error => {
      spawnError = error;
      resolve();
    });
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  try {
    for (
      let i = 0;
      i < 200 && !spawnError && !output.includes('http://127.0.0.1:') && child.exitCode === null;
      i++
    ) {
      await delay(50);
    }
    if (spawnError) throw spawnError;
    const base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(base, output);
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const dataDir = path.join(tmp, 'data');
    if (standalone) {
      for (let i = 0; i < 40 && !fs.existsSync(path.join(dataDir, 'vision-v1')); i++) {
        await delay(50);
      }
      assertStandaloneDataIsolation(tmp, dataDir);
    }

    const get = uri => fetch(base + uri, { signal: AbortSignal.timeout(10000) });
    const indexRes = await get('/');
    assert.equal(indexRes.status, 200, '静态入口 /');
    const index = await indexRes.text();
    const entry = index.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(entry, 'missing embedded entry point');
    assert.equal((await get(entry)).status, 200);
    assert.equal((await get('/favicon.svg')).status, 200);
    assert.equal((await get('/demo/covers/cover-01.jpg')).status, 404);
    assert.equal(
      (await get('/pdf-assets/cmaps/78-H.bcmap')).status,
      has('books') ? 200 : 404,
    );
    const system = await (await get('/api/system')).json();
    assert.equal(system.visionEnabled, has('vision'), 'system visionEnabled');

    if (standalone) {
      assert.equal(system.visionStandalone, true, 'system visionStandalone');
      assert.equal(system.localAccess, true, 'system localAccess');
      assert.ok(
        typeof system.workspaceId === 'string' && system.workspaceId.length > 0,
        'system workspaceId',
      );
      assert.ok(system.version, 'system version');
      assert.ok(system.platform, 'system platform');
      if (system.server) {
        assert.equal(system.server.host, '127.0.0.1', 'system server.host');
      }
      const visionPage = await get('/vision');
      assert.equal(visionPage.status, 200, '静态入口 /vision');
      assert.ok((await visionPage.text()).includes(entry), '/vision 应返回嵌入入口');
      assert.equal((await get('/api/health')).status, 200, 'health');

      const projectsRes = await get('/api/vision/projects');
      assert.equal(projectsRes.status, 200, 'vision/projects');
      const projects = await projectsRes.json();
      assert.ok(Array.isArray(projects.projects), 'vision/projects.projects');
      assert.equal(projects.projects.length, 0, '隔离数据目录应为空项目');
      assert.equal(projects.pythonConfigured, false, '不应继承 MERIDIAN_VISION_PYTHON');
      assert.equal(projects.jevConfigured, false, '不应继承外部模型密钥');

      for (const route of STANDALONE_BLOCKED_API_ROUTES) {
        const response = await get(route);
        assert.ok(
          response.status === 404 || response.status === 405,
          `${route} 在独立版不应可用（实际 ${response.status}）`,
        );
        const body = await response.text();
        assert.ok(
          !/text\/html/i.test(response.headers.get('content-type') ?? '') &&
            !/<html|<!doctype/i.test(body.slice(0, 512)),
          `${route} 不得回退到静态入口`,
        );
      }
      assertStandaloneDataIsolation(tmp, dataDir);
    } else {
      const mediaSources = await get('/api/media/sources');
      const capabilities = await (await get('/api/capabilities')).json();
      assert.equal(capabilities.liveTv, has('videos'), 'liveTv capability');
      const tv = await get('/api/live/catalog');
      assert.equal(tv.status, has('videos') ? 200 : 404, 'live/catalog');
      if (tv.ok) {
        const catalog = await tv.json();
        assert.equal(catalog.workspaceId, system.workspaceId);
        assert.deepEqual(catalog.channels, [], 'fresh workspaces must have no preset channels');
        assert.equal(catalog.settings.software, false, 'CPU video encoding requires opt-in');
      }
      assert.equal(mediaSources.status, has('library') || has('videos') ? 200 : 404, 'media/sources');
      if (mediaSources.status === 200) {
        const sources = await mediaSources.json();
        assert.equal(sources.scan?.runId, 0, '新库默认 scan.runId 应为 0');
      }
      const fileIndex = await get('/api/search/index');
      assert.equal(fileIndex.status, 200, 'search/index');
      const fileIndexStatus = await fileIndex.json();
      assert.equal(
        fileIndexStatus.everythingCompiled,
        has('everything') && process.platform === 'win32',
        'search/index everythingCompiled',
      );
      assert.equal(
        fileIndexStatus.everythingAvailable,
        false,
        'search/index 未显式提供 MERIDIAN_EVERYTHING_DLL 时不得自动加载 Everything',
      );
      const everythingSearch = await get('/api/files/search?q=meridian&engine=everything&limit=5');
      assert.equal(everythingSearch.status, 200, 'files/search engine=everything');
      const everythingResult = await everythingSearch.json();
      assert.equal(everythingResult.engine, 'none', 'Everything 不可用时不得回退目录扫描');
      assert.deepEqual(everythingResult.items, [], 'Everything 不可用时应返回空结果');
      assert.equal(everythingResult.total, 0);
      assert.equal(everythingResult.truncated, false);
      assert.ok(everythingResult.notice, 'Everything 不可用时应给出替代提示');
      for (const [route, feature] of Object.entries({
        files: 'files',
        'media/videos': 'videos',
        'music/library': 'music',
        'media/folder?path=': 'videos',
        downloads: 'downloads',
        'parse-items': 'downloads',
        'library/scan': 'library',
        clipboard: 'clipboard',
        books: 'books',
        'vision/projects': 'vision',
      })) {
        assert.equal((await get('/api/' + route)).status, has(feature) ? 200 : 404, route);
      }
    }
    console.log(plan.name + ' OK');
  } finally {
    child.kill();
    await closed;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  assert.ok(process.argv[2], '用法 node scripts/check-server-package.mjs "<解压出的包目录>"');
  await checkServerPackage(process.argv[2]);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch(error => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
