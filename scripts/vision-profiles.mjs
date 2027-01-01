import fs from 'node:fs';
import path from 'node:path';

export const VISION_PROFILE_NAMES = Object.freeze([
  'label',
  'inference',
  'train-rust',
  'train-python',
  'full',
  'runtime',
]);

export const VISION_PROFILE_ALIASES = Object.freeze({
  'vision-label': 'label',
  'vision-inference': 'inference',
  'vision-train-rust': 'train-rust',
  'vision-train-python': 'train-python',
  'vision-full': 'full',
  'vision-runtime': 'runtime',
});

export const VISION_RUNTIME_PREFIX = 'vision-runtime';
export const VISION_RUNTIME_ONNX_DLL = `${VISION_RUNTIME_PREFIX}/onnxruntime.dll`;
export const VISION_RUNTIME_OCR_DIR = `${VISION_RUNTIME_PREFIX}/ocr`;
export const VISION_RUNTIME_BURN_EXE = `${VISION_RUNTIME_PREFIX}/meridian-vision-burn.exe`;
export const VISION_RUNTIME_OCR_MODELS = Object.freeze([
  'ch_PP-OCRv4_det_infer.onnx',
  'ch_ppocr_mobile_v2.0_cls_infer.onnx',
  'ch_PP-OCRv4_rec_infer.onnx',
]);
export const VISION_RUNTIME_OPTIONAL_ONNX_DLLS = Object.freeze([
  'DirectML.dll',
  'onnxruntime_providers_shared.dll',
  'onnxruntime_providers_cuda.dll',
]);
export const VISION_RUNTIME_OCR_DICTIONARIES = Object.freeze([
  'ppocr_keys_v1.txt',
  'ppocr_keys.txt',
  'keys.txt',
  'dict.txt',
]);
export const VISION_PACKAGE_EXPORT_ONNX = 'tools/vision/export_onnx.py';
export const VISION_PACKAGE_BURN_LICENSE = 'tools/vision/burn/LICENSE';
export const VISION_PACKAGE_WORKER_DIR = 'tools/vision/worker';
export const VISION_PACKAGE_WORKER_FILES = Object.freeze([
  'main.py',
  'cli.py',
  'contracts.py',
  'dataset.py',
  'engine.py',
  'image_io.py',
  'offline.py',
  'onnx_export.py',
  'runtime.py',
  'training.py',
  'vision_common.py',
  'vision_safety.py',
  'vision_training_contracts.py',
]);

const LEGACY_SPEC = Object.freeze({
  pythonHelpers: true,
  requirements: Object.freeze(['requirements.txt']),
  optionalRequirements: Object.freeze(['requirements-onnx.txt']),
  cargoFeatures: Object.freeze([]),
  runtime: Object.freeze({ onnx: false, burn: false }),
});

const PROFILE_SPECS = Object.freeze({
  label: Object.freeze({
    pythonHelpers: false,
    requirements: Object.freeze([]),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze([]),
    runtime: Object.freeze({ onnx: false, burn: false }),
  }),
  inference: Object.freeze({
    pythonHelpers: false,
    requirements: Object.freeze([]),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze(['vision-onnx']),
    runtime: Object.freeze({ onnx: true, burn: false }),
  }),
  runtime: Object.freeze({
    pythonHelpers: false,
    requirements: Object.freeze([]),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze(['vision-onnx']),
    runtime: Object.freeze({ onnx: true, burn: false }),
  }),
  'train-rust': Object.freeze({
    pythonHelpers: false,
    requirements: Object.freeze([]),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze(['vision-burn']),
    runtime: Object.freeze({ onnx: false, burn: true }),
  }),
  'train-python': Object.freeze({
    pythonHelpers: true,
    requirements: Object.freeze(['requirements.txt', 'requirements-onnx.txt']),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze([]),
    runtime: Object.freeze({ onnx: false, burn: false }),
  }),
  full: Object.freeze({
    pythonHelpers: true,
    requirements: Object.freeze(['requirements.txt', 'requirements-onnx.txt']),
    optionalRequirements: Object.freeze([]),
    cargoFeatures: Object.freeze(['vision-onnx', 'vision-burn']),
    runtime: Object.freeze({ onnx: true, burn: true }),
  }),
});

const SAFE_RUNTIME_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SENSITIVE_RUNTIME_BASENAME =
  /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|known_hosts|authorized_keys)$/i;
const SENSITIVE_RUNTIME_EXTENSION =
  /\.(?:env|json|ya?ml|toml|ini|cfg|conf|config|properties|pem|key|p12|pfx|crt|cer|der|secret|secrets|kdbx|log|bak)$/i;
const SENSITIVE_RUNTIME_TOKEN =
  /(?:^|[._-])(?:credentials?|passwords?|passwds?|secrets?|tokens?|api[_-]?keys?|configs?|configures?)(?:[._-]|$)/i;

export function normalizeVisionProfile(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !VISION_PROFILE_NAMES.includes(value)) {
    throw new Error(
      `未知视觉 profile「${value}」，可选 ${VISION_PROFILE_NAMES.join(', ')}`,
    );
  }
  return value;
}

export function visionProfileSpec(profile) {
  const normalized = normalizeVisionProfile(profile);
  return normalized === null ? LEGACY_SPEC : PROFILE_SPECS[normalized];
}

export function visionCargoFeatureNames(profile) {
  return [...visionProfileSpec(profile).cargoFeatures];
}

export function isPythonVisionProfile(profile) {
  return visionProfileSpec(profile).pythonHelpers;
}

export function visionProfileRequiresRuntime(profile) {
  const runtime = visionProfileSpec(profile).runtime;
  return runtime.onnx || runtime.burn;
}

export function visionProfileRequiresOnnx(profile) {
  return visionProfileSpec(profile).runtime.onnx;
}

export function visionProfileRequiresBurn(profile) {
  return visionProfileSpec(profile).runtime.burn;
}

export function visionRequirementsFor(profile) {
  const spec = visionProfileSpec(profile);
  return {
    required: [...spec.requirements],
    optional: [...spec.optionalRequirements],
  };
}

export function isSensitiveVisionRuntimeFile(name) {
  if (typeof name !== 'string' || !name) return true;
  return SENSITIVE_RUNTIME_BASENAME.test(name)
    || SENSITIVE_RUNTIME_EXTENSION.test(name)
    || SENSITIVE_RUNTIME_TOKEN.test(name);
}

function isSafeRuntimeBasename(name) {
  return typeof name === 'string'
    && SAFE_RUNTIME_BASENAME.test(name)
    && !name.endsWith('.')
    && !name.endsWith(' ')
    && !isSensitiveVisionRuntimeFile(name);
}

export function isAllowedVisionRuntimeRelative(relative) {
  if (relative === VISION_RUNTIME_ONNX_DLL || relative === VISION_RUNTIME_BURN_EXE) {
    return true;
  }
  if (VISION_RUNTIME_OPTIONAL_ONNX_DLLS.some(name =>
    relative === `${VISION_RUNTIME_PREFIX}/${name}`)) {
    return true;
  }
  if (!relative.startsWith(`${VISION_RUNTIME_OCR_DIR}/`)) return false;
  const name = relative.slice(VISION_RUNTIME_OCR_DIR.length + 1);
  if (!name || name.includes('/') || name.includes('\\')) return false;
  if (!isSafeRuntimeBasename(name)) return false;
  return VISION_RUNTIME_OCR_MODELS.includes(name)
    || VISION_RUNTIME_OCR_DICTIONARIES.includes(name);
}

function assertNoLinksOrSensitiveFiles(runtimeDir) {
  const stack = [runtimeDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(runtimeDir, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`视觉运行库目录拒绝符号链接/重解析点：${relative}`);
      }
      if (stat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`视觉运行库目录包含不受支持的文件类型：${relative}`);
      }
      if (isSensitiveVisionRuntimeFile(entry.name)) {
        throw new Error(`视觉运行库目录拒绝敏感配置或凭据文件：${relative}`);
      }
      if (stat.nlink > 1) {
        throw new Error(`视觉运行库目录拒绝硬链接文件：${relative}`);
      }
    }
  }
}

function runtimeFile(sourceDir, relativeSource, relativePackage) {
  const source = path.join(sourceDir, ...relativeSource.split('/'));
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    throw new Error(`视觉运行库文件拒绝符号链接/重解析点：${relativeSource}`);
  }
  if (!stat.isFile()) {
    throw new Error(`视觉运行库路径不是普通文件：${relativeSource}`);
  }
  if (stat.nlink > 1) {
    throw new Error(`视觉运行库文件拒绝硬链接：${relativeSource}`);
  }
  if (stat.size === 0) {
    throw new Error(`视觉运行库文件为空：${relativeSource}`);
  }
  return { source, relative: relativePackage };
}

function requireRuntimeFile(sourceDir, name, relativePackage) {
  const source = path.join(sourceDir, name);
  if (!fs.existsSync(source)) {
    throw new Error(
      `视觉运行库缺少必需文件：${relativePackage}（期望源文件：${source}）`,
    );
  }
  return runtimeFile(sourceDir, name, relativePackage);
}

export function resolveVisionRuntimeFiles(profile, runtimeDir) {
  const normalized = normalizeVisionProfile(profile);
  if (!normalized || !visionProfileRequiresRuntime(normalized)) {
    throw new Error('选定的视觉 profile 不使用外置原生运行库，不能指定 --vision-runtime-dir');
  }
  if (typeof runtimeDir !== 'string' || !runtimeDir.trim()) {
    throw new Error('--vision-runtime-dir 不能为空');
  }
  if (runtimeDir.includes('\0')) {
    throw new Error('--vision-runtime-dir 包含无效字符');
  }
  const sourceDir = path.resolve(runtimeDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(sourceDir);
  } catch {
    throw new Error(`视觉运行库目录不存在：${sourceDir}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`视觉运行库目录拒绝符号链接/重解析点：${sourceDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`视觉运行库路径不是目录：${sourceDir}`);
  }
  assertNoLinksOrSensitiveFiles(sourceDir);

  const spec = visionProfileSpec(normalized);
  const files = [];
  if (spec.runtime.onnx) {
    files.push(requireRuntimeFile(
      sourceDir,
      'onnxruntime.dll',
      VISION_RUNTIME_ONNX_DLL,
    ));
    for (const name of VISION_RUNTIME_OPTIONAL_ONNX_DLLS) {
      if (!fs.existsSync(path.join(sourceDir, name))) continue;
      files.push(requireRuntimeFile(
        sourceDir,
        name,
        `${VISION_RUNTIME_PREFIX}/${name}`,
      ));
    }
    const ocrDir = path.join(sourceDir, 'ocr');
    let ocrStat;
    try {
      ocrStat = fs.lstatSync(ocrDir);
    } catch {
      throw new Error(`视觉运行库缺少必需目录：${VISION_RUNTIME_OCR_DIR}（期望源目录：${ocrDir}）`);
    }
    if (ocrStat.isSymbolicLink()) {
      throw new Error(`视觉运行库目录拒绝符号链接/重解析点：${VISION_RUNTIME_OCR_DIR}`);
    }
    if (!ocrStat.isDirectory()) {
      throw new Error(`视觉运行库路径不是目录：${ocrDir}`);
    }
    for (const model of VISION_RUNTIME_OCR_MODELS) {
      files.push(requireRuntimeFile(
        sourceDir,
        `ocr/${model}`,
        `${VISION_RUNTIME_OCR_DIR}/${model}`,
      ));
    }
    const dictionaryByLower = new Map(
      VISION_RUNTIME_OCR_DICTIONARIES.map(name => [name.toLowerCase(), name]),
    );
    const dictionaries = [];
    for (const entry of fs.readdirSync(ocrDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const canonical = dictionaryByLower.get(entry.name.toLowerCase());
      if (!canonical) continue;
      dictionaries.push({ entryName: entry.name, canonical });
    }
    dictionaries.sort((left, right) => left.canonical.localeCompare(right.canonical));
    if (dictionaries.length > 1) {
      throw new Error(
        `vision-runtime/ocr 最多允许 1 个受控字典文件（${VISION_RUNTIME_OCR_DICTIONARIES.join('、')}），实际为 ${dictionaries.length} 个`,
      );
    }
    if (dictionaries.length === 1) {
      const { entryName, canonical } = dictionaries[0];
      files.push(runtimeFile(
        sourceDir,
        `ocr/${entryName}`,
        `${VISION_RUNTIME_OCR_DIR}/${canonical}`,
      ));
    }
  }
  if (spec.runtime.burn) {
    files.push(requireRuntimeFile(
      sourceDir,
      'meridian-vision-burn.exe',
      VISION_RUNTIME_BURN_EXE,
    ));
  }
  validateVisionRuntimeFileList(normalized, files.map(file => file.relative));
  return files;
}

export function validateVisionRuntimeFileList(profile, relativeFiles) {
  const normalized = normalizeVisionProfile(profile);
  if (!normalized || !visionProfileRequiresRuntime(normalized)) {
    throw new Error('当前视觉 profile 不使用原生运行库');
  }
  if (!Array.isArray(relativeFiles)) {
    throw new Error('visionRuntime.files 必须是数组');
  }
  const spec = visionProfileSpec(normalized);
  const unique = new Set();
  for (const relative of relativeFiles) {
    if (typeof relative !== 'string' || !isAllowedVisionRuntimeRelative(relative)) {
      throw new Error(`视觉运行库文件不在白名单中：${String(relative)}`);
    }
    if (unique.has(relative)) {
      throw new Error(`视觉运行库文件重复：${relative}`);
    }
    unique.add(relative);
  }
  if (spec.runtime.onnx) {
    if (!unique.has(VISION_RUNTIME_ONNX_DLL)) {
      throw new Error(`视觉运行库清单缺少必需文件：${VISION_RUNTIME_ONNX_DLL}`);
    }
    for (const relative of unique) {
      if (VISION_RUNTIME_OPTIONAL_ONNX_DLLS.some(name =>
        relative === `${VISION_RUNTIME_PREFIX}/${name}`)) continue;
      if (relative === VISION_RUNTIME_BURN_EXE) continue;
      if (relative === VISION_RUNTIME_ONNX_DLL) continue;
      if (!relative.startsWith(`${VISION_RUNTIME_OCR_DIR}/`)) {
        throw new Error(`视觉运行库清单包含不受支持的顶层文件：${relative}`);
      }
    }
    const ocrFiles = [...unique].filter(relative =>
      relative.startsWith(`${VISION_RUNTIME_OCR_DIR}/`));
    const requiredModels = VISION_RUNTIME_OCR_MODELS.map(model =>
      `${VISION_RUNTIME_OCR_DIR}/${model}`);
    const allowedDictionaries = VISION_RUNTIME_OCR_DICTIONARIES.map(name =>
      `${VISION_RUNTIME_OCR_DIR}/${name}`);
    const missingModels = requiredModels.filter(relative => !unique.has(relative));
    if (missingModels.length > 0) {
      throw new Error(`视觉运行库清单缺少必需文件：${missingModels.join(', ')}`);
    }
    const onnx = ocrFiles.filter(relative =>
      requiredModels.includes(relative));
    const dictionaries = ocrFiles.filter(relative =>
      allowedDictionaries.includes(relative));
    if (onnx.length !== VISION_RUNTIME_OCR_MODELS.length) {
      throw new Error('视觉运行库清单的 OCR 模型不完整');
    }
    if (dictionaries.length > 1) {
      throw new Error('视觉运行库清单的 vision-runtime/ocr 最多允许 1 个字典文件');
    }
    if (ocrFiles.length !== onnx.length + dictionaries.length) {
      throw new Error('视觉运行库清单包含不受支持的 OCR 文件');
    }
  } else if ([...unique].some(relative =>
    relative === VISION_RUNTIME_ONNX_DLL
    || VISION_RUNTIME_OPTIONAL_ONNX_DLLS.some(name =>
      relative === `${VISION_RUNTIME_PREFIX}/${name}`)
    || relative.startsWith(`${VISION_RUNTIME_OCR_DIR}/`))) {
    throw new Error('当前视觉 profile 不应包含 ONNX 运行库文件');
  }
  if (spec.runtime.burn) {
    if (!unique.has(VISION_RUNTIME_BURN_EXE)) {
      throw new Error(`视觉运行库清单缺少必需文件：${VISION_RUNTIME_BURN_EXE}`);
    }
  } else if (unique.has(VISION_RUNTIME_BURN_EXE)) {
    throw new Error('当前视觉 profile 不应包含 meridian-vision-burn.exe');
  }
  return relativeFiles;
}

export function visionRuntimeManifest(profile, files = []) {
  const normalized = normalizeVisionProfile(profile);
  if (!normalized || !visionProfileRequiresRuntime(normalized)) return null;
  const relativeFiles = (files ?? []).map(file =>
    typeof file === 'string' ? file : file?.relative);
  if (relativeFiles.length === 0) {
    return { mode: 'external', files: [] };
  }
  validateVisionRuntimeFileList(normalized, relativeFiles);
  return { mode: 'bundled', files: relativeFiles };
}

export function copyVisionRuntimeFiles(files, destinationRoot) {
  const root = path.resolve(destinationRoot);
  for (const file of files ?? []) {
    if (!isAllowedVisionRuntimeRelative(file.relative)) {
      throw new Error(`视觉运行库文件不在白名单中：${String(file.relative)}`);
    }
    const stat = fs.lstatSync(file.source);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      throw new Error(`拒绝复制链接或非普通视觉运行库文件：${file.relative}`);
    }
    const target = path.join(root, ...file.relative.split('/'));
    if (!target.startsWith(root + path.sep)) {
      throw new Error(`视觉运行库目标路径越界：${file.relative}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file.source, target, fs.constants.COPYFILE_EXCL);
  }
}

export function visionPackageToolOptions(profile) {
  const normalized = normalizeVisionProfile(profile);
  const python = isPythonVisionProfile(normalized);
  const burn = normalized !== null && visionProfileRequiresBurn(normalized);
  const required = [];
  const optional = [];
  if (python) {
    required.push(VISION_PACKAGE_EXPORT_ONNX);
    for (const name of VISION_PACKAGE_WORKER_FILES) {
      required.push(`${VISION_PACKAGE_WORKER_DIR}/${name}`);
    }
    const requirements = visionRequirementsFor(normalized);
    for (const name of requirements.required) {
      required.push(`tools/vision/${name}`);
    }
    for (const name of requirements.optional) {
      optional.push(`tools/vision/${name}`);
    }
  }
  if (burn) required.push(VISION_PACKAGE_BURN_LICENSE);
  return { python, burn, required, optional };
}

export function verifyVisionToolPackage(
  packageRoot,
  profile,
  { legacyCompatibility = false } = {},
) {
  const normalized = normalizeVisionProfile(profile);
  const options = visionPackageToolOptions(normalized);
  const allowed = new Set([...options.required, ...options.optional]);
  const required = legacyCompatibility ? [] : options.required;
  const root = path.resolve(packageRoot);
  const toolsDir = path.join(root, 'tools', 'vision');
  for (const ancestor of [path.join(root, 'tools'), toolsDir]) {
    if (!fs.existsSync(ancestor)) continue;
    const stat = fs.lstatSync(ancestor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('发布包 tools/vision 路径无效或为链接');
    }
  }
  const found = new Map();
  if (fs.existsSync(toolsDir)) {
    const stack = [toolsDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) {
          throw new Error(`发布包 tools/vision 拒绝符号链接/重解析点：${path.relative(root, full).split(path.sep).join('/')}`);
        }
        if (stat.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!stat.isFile()) {
          throw new Error(`发布包 tools/vision 包含不受支持的文件类型：${path.relative(root, full).split(path.sep).join('/')}`);
        }
        const relative = path.relative(root, full).split(path.sep).join('/');
        found.set(relative, { size: stat.size });
      }
    }
  }
  if (!options.python && !options.burn && fs.existsSync(toolsDir)) {
    throw new Error(`视觉 profile ${normalized} 不应携带 Python 辅助文件或 tools/vision 目录`);
  }
  for (const [relative, info] of found) {
    if (!allowed.has(relative)) {
      if (!options.python && (/\.py$/i.test(relative) || /^tools\/vision\/requirements/i.test(relative))) {
        throw new Error(`视觉 profile ${normalized} 不应携带 Python 辅助文件：${relative}`);
      }
      throw new Error(`发布包 tools/vision 包含白名单外文件：${relative}`);
    }
    if (info.size === 0) {
      throw new Error(`发布包视觉辅助文件为空：${relative}`);
    }
  }
  for (const relative of required) {
    if (!found.has(relative)) {
      throw new Error(`发布包缺少视觉辅助文件：${relative}`);
    }
  }
}

function assertLooseRuntimeTree(packageRoot, expectedFiles) {
  const runtimeRoot = path.join(packageRoot, VISION_RUNTIME_PREFIX);
  const expected = new Set(expectedFiles);
  const stack = [runtimeRoot];
  const found = new Set();
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(packageRoot, full).split(path.sep).join('/');
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`发布包视觉运行库拒绝符号链接/重解析点：${relative}`);
      }
      if (stat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`发布包视觉运行库包含不受支持的文件类型：${relative}`);
      }
      if (stat.size === 0) {
        throw new Error(`发布包视觉运行库文件为空：${relative}`);
      }
      if (!expected.has(relative)) {
        throw new Error(`发布包视觉运行库包含清单外文件：${relative}`);
      }
      found.add(relative);
    }
  }
  for (const relative of expected) {
    if (!found.has(relative)) {
      throw new Error(`发布包缺少视觉运行库文件：${relative}`);
    }
  }
}

export function verifyVisionRuntimePackage(
  packageRoot,
  profile,
  runtimeMetadata,
  { targets = [] } = {},
) {
  const normalized = normalizeVisionProfile(profile);
  if (!normalized || !visionProfileRequiresRuntime(normalized)) {
    if (runtimeMetadata !== undefined && runtimeMetadata !== null) {
      throw new Error('当前视觉 profile 不应声明 visionRuntime');
    }
    return;
  }
  if (!runtimeMetadata || typeof runtimeMetadata !== 'object') {
    throw new Error(`release.json 缺少 ${normalized} profile 的 visionRuntime 元数据`);
  }
  if (runtimeMetadata.mode === 'external') {
    if (!Array.isArray(runtimeMetadata.files) || runtimeMetadata.files.length !== 0) {
      throw new Error('外置视觉运行库的 visionRuntime.files 必须为空数组');
    }
    return;
  }
  if (runtimeMetadata.mode !== 'bundled') {
    throw new Error('visionRuntime.mode 必须是 external 或 bundled');
  }
  const files = validateVisionRuntimeFileList(normalized, runtimeMetadata.files);
  const hasLooseTarget = targets.includes('server') || targets.includes('portable');
  if (!hasLooseTarget) return;
  const root = path.resolve(packageRoot);
  for (const relative of files) {
    const target = path.join(root, ...relative.split('/'));
    if (!target.startsWith(root + path.sep)) {
      throw new Error(`视觉运行库路径越界：${relative}`);
    }
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      throw new Error(`发布包缺少视觉运行库文件：${relative}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`发布包视觉运行库不是普通文件：${relative}`);
    }
    if (stat.size === 0) {
      throw new Error(`发布包视觉运行库文件为空：${relative}`);
    }
  }
  const runtimeRoot = path.join(root, VISION_RUNTIME_PREFIX);
  if (!fs.existsSync(runtimeRoot) || !fs.lstatSync(runtimeRoot).isDirectory()) {
    throw new Error('发布包缺少 vision-runtime 目录');
  }
  assertLooseRuntimeTree(root, files);
}
