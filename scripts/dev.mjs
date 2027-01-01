#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cargoFeatures } from './release-options.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export function developmentEnvironment(component, project = root, inherited = process.env) {
  if (!['server', 'desktop', 'vision', 'web', 'demo'].includes(component)) {
    throw new Error('未知的开发目标 ' + component);
  }
  const home = path.resolve(project, '.dev', component);
  const env = { ...inherited };
  // Never inherit an installed instance's state, network address or signing settings.
  for (const key of Object.keys(env)) {
    if (/^(MERIDIAN_|WEBVIEW2_|TAURI_CONFIG$|VITE_API_BASE$|CARGO_TARGET_DIR$|CARGO_BUILD_TARGET_DIR$)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    CARGO_TARGET_DIR: path.resolve(project, 'target'),
    MERIDIAN_ROOT: path.join(home, 'share'),
    MERIDIAN_DATA_DIR: path.join(home, 'data'),
    MERIDIAN_VISION_DATA_DIR: path.join(home, 'data'),
    MERIDIAN_STARTUP_LOG: path.join(home, 'meridian-startup.log'),
    MERIDIAN_DISABLE_NETWORK_SHARE: '1',
    MERIDIAN_DISABLE_CLIPBOARD: '1',
    MERIDIAN_DISABLE_LEGACY_IMPORT: '1',
    MERIDIAN_HOST: '127.0.0.1',
    MERIDIAN_PORT: component === 'demo' ? '19002' : '19001',
    WEBVIEW2_USER_DATA_FOLDER: path.join(home, 'webview'),
    VITE_API_BASE: '',
  });
  if (component === 'vision') {
    env.MERIDIAN_DEV_VISION = '1';
    env.MERIDIAN_VISION_PROFILE = 'full';
    const runtime = path.join(home, 'vision-runtime');
    const defaults = {
      BURN: path.join(runtime, 'meridian-vision-burn.exe'),
      ORT_DLL: path.join(runtime, 'onnxruntime.dll'),
      OCR_DIR: path.join(runtime, 'ocr'),
    };
    for (const [key, file] of Object.entries(defaults)) {
      if (fs.existsSync(file)) env['MERIDIAN_VISION_' + key] = file;
    }
    for (const key of ['PYTHON', 'BURN', 'ORT_DLL', 'OCR_DIR', 'ONNX_DEPS', 'EP', 'OCR_EP', 'BURN_WEIGHTS', 'WEIGHTS']) {
      const value = inherited['MERIDIAN_DEV_VISION_' + key];
      if (value) env['MERIDIAN_VISION_' + key] = value;
    }
  }
  return { home, env };
}

export function developmentPlan(component, project = root, inherited = process.env) {
  if (component === 'demo') throw new Error('请使用 pnpm demo');
  const { home, env } = developmentEnvironment(component, project, inherited);
  if (component === 'server') {
    const args = ['run', '--locked', '-p', 'meridian-server', '--bin', 'meridian-server'];
    return { home, env, cwd: project, command: 'cargo', args };
  }
  const web = component === 'web';
  const cwd = path.resolve(project, 'apps', web ? 'web' : 'desktop');
  const cli = web ? 'vite/bin/vite.js' : '@tauri-apps/cli/tauri.js';
  const args = [path.resolve(cwd, 'node_modules', cli)];
  if (!web) args.push('dev');
  return { home, env, cwd, command: process.execPath, args };
}

export function prepareDevelopmentHome(home) {
  for (const dir of [path.dirname(home), home, ...['share', 'data', 'webview'].map(name => path.join(home, name))]) {
    const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
      throw new Error('开发目录不允许使用链接或普通文件：' + dir);
    }
    if (!existing) fs.mkdirSync(dir);
  }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const [component, ...extra] = process.argv.slice(2);
  if (extra[0] === '--') extra.shift();
  const { home, cwd, command, args, env } = developmentPlan(component);
  console.log('开发目录', home, '\n编译目录', env.CARGO_TARGET_DIR);
  if (!extra.includes('--dry-run')) {
    prepareDevelopmentHome(home);
    const result = spawnSync(command, developmentArguments(component, args, extra), {
      cwd, env, stdio: 'inherit', windowsHide: true,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

export function developmentArguments(component, args, extra = []) {
  if (component === 'server') return [...args, '--', ...extra];
  if (component === 'vision') return [...args, ...extra, '--', ...cargoFeatures(['vision'], 'full')];
  return [...args, ...extra];
}
