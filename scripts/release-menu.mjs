import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  availableFeatures, featuresFor, localVisionRuntime, parseReleaseFlags, releaseOptions, releasePresets,
} from './release-options.mjs';
import { visionProfileRequiresRuntime } from './vision-profiles.mjs';

const modules = {
  files: '文件管理', downloads: '下载', library: '资料库', clipboard: '剪贴板',
  mail: '邮箱（仅桌面端）', books: '书架', videos: '视频播放', music: '音乐', vision: '视觉', everything: 'Everything 适配',
};
const profiles = {
  full: '全部（标注、训练、识别）', runtime: '仅识别', label: '仅标注',
  inference: '标注与识别', 'train-rust': 'Burn 训练', 'train-python': 'Python 训练',
};
const targets = { portable: '便携桌面', installer: '安装包', server: '独立服务端', full: '以上全部' };

function describeFeatures(features, profile) {
  return features.map(key => key === 'vision'
    ? '视觉 · ' + (profiles[profile] ?? '兼容 Python') : modules[key]).join('、');
}

export function menuSummary(plan) {
  return '功能  ' + describeFeatures(plan.features, plan.visionProfile)
    + '\n产物  ' + plan.targets.map(key => targets[key]).join('、');
}

export function presetList(platform = process.platform) {
  return releasePresets(platform).map(({ id, label, features, profile }, index) => {
    return '  ' + (index + 1) + '. ' + label + '  [' + id + ']\n     '
      + describeFeatures(featuresFor(features), profile);
  }).join('\n');
}

export function useMenu(args, { tty = process.stdin.isTTY && process.stdout.isTTY, ci = process.env.CI } = {}) {
  return args.includes('--interactive') || (args.length === 0 && Boolean(tty) && !ci);
}

function selections(line, ids) {
  const words = line.toLowerCase().split(/[,，、+\s]+/).filter(Boolean);
  const keys = words.map(word => /^\d+$/.test(word) ? ids[Number(word) - 1] : word);
  return keys.length && keys.every(key => ids.includes(key)) ? [...new Set(keys)] : [];
}

function choices(labels) {
  return Object.entries(labels).map(([id, label], i) => '  ' + (i + 1) + '. ' + label + ' [' + id + ']').join('\n');
}

// The printed command is for reuse in a terminal. Never execute text entered at a prompt.
function commandLine(args) {
  const quote = value => /^[\w.:/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "''") + "'";
  return ['pnpm', 'package:release', ...args.filter(arg => arg !== '--dry-run')].map(quote).join(' ');
}

export async function promptRelease(flags, {
  input = process.stdin, output = process.stdout, platform = process.platform,
  runtimeDir = localVisionRuntime, preview = plan => plan,
} = {}) {
  const allowed = ['dry-run', 'skip-install', 'run-tests', 'sign-windows', 'output-dir', 'package-target-dir'];
  const unsupported = Object.keys(parseReleaseFlags(flags)).find(flag => !allowed.includes(flag));
  if (unsupported) throw new Error('交互选择时不能使用 --' + unsupported + '。指定组合时请去掉 --interactive。');
  const terminal = Boolean(input.isTTY && output.isTTY);
  const rl = createInterface({ input, output, terminal, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const cancelled = Symbol('cancel');
  rl.on('SIGINT', () => rl.close());
  const print = text => output.write(text + '\n');
  async function ask(label, fallback = '') {
    const prompt = label + (fallback ? ' [' + fallback + ']' : '') + ' > ';
    if (terminal && !rl.closed) {
      rl.setPrompt(prompt);
      rl.prompt();
    } else {
      // Piped answers may already be buffered after readline has seen EOF.
      output.write(prompt);
    }
    const { value, done } = await lines.next();
    if (!terminal) print('');
    if (done || /^(0|q|quit)$/i.test(value.trim())) throw cancelled;
    return value.trim() || fallback;
  }
  async function select(label, ids, fallback, multiple = false) {
    for (;;) {
      const result = selections(await ask(label, fallback), ids);
      if (result.length && (multiple || result.length === 1)) return result;
      print('请按上面的编号或英文名称选择，输入 0 退出。');
    }
  }

  try {
    const recipes = releasePresets(platform);
    const ids = [...recipes.map(item => item.id), 'custom'];
    // Keep the existing numbered shortcuts for Vision and Everything.
    const featureIds = [...availableFeatures(platform).filter(key => key !== 'mail' && key !== 'music'), 'mail', 'music'];
    const local = platform === 'win32' && existsSync(runtimeDir);
    for (;;) {
      print('\nMeridian 发布打包    任一步输入 0 退出\n\n' + presetList(platform));
      print('  ' + ids.length + '. 自定义组合  [custom]');
      const [id] = await select('选择方案', ids, '1');
      const args = [];
      if (id === 'custom') {
        print('\n' + choices(Object.fromEntries(featureIds.map(key => [key, modules[key]]))));
        print('多选用空格或逗号分隔。只选视觉生成独立版，其他组合自动包含文件管理。');
        const features = await select('选择功能', featureIds, '', true);
        args.push('--features', features.join(','));
        if (features.includes('vision')) {
          print('\n' + choices(profiles));
          const [profile] = await select('视觉功能', Object.keys(profiles), '1');
          args.push('--vision-profile', profile);
          if (visionProfileRequiresRuntime(profile)) {
            print('  1. 随包提供视觉运行库    2. 外置运行库');
            const [mode] = await select('运行库', ['bundle', 'external'], local ? '1' : '2');
            if (mode === 'external') args.push('--external-runtime');
            else {
              let dir = local ? runtimeDir : '';
              do {
                dir = (await ask('运行库目录', dir)).replace(/^"(.*)"$/, '$1');
                if (!dir) print('请填写包含视觉运行库的目录。');
              } while (!dir);
              args.push('--vision-runtime-dir', dir);
            }
          }
        }
        if (features.includes('downloads')) {
          const [bundle] = await select('随包提供 yt-dlp？ 1. 是  2. 否', ['yes', 'no'], '1');
          if (bundle === 'no') args.push('--no-ytdlp');
        }
      } else {
        args.push('--preset', id);
      }
      print('\n' + choices(targets));
      const selected = await select('选择产物，可多选', Object.keys(targets), '1', true);
      args.push('--targets', selected.includes('full') ? 'full' : selected.join(','), ...flags);
      const plan = releaseOptions(args, { platform, runtimeDir });
      print('\n下次可直接打包（PowerShell / macOS）\n  ' + commandLine(args) + '\n');
      let result;
      try {
        result = preview(plan);
      } catch (error) {
        if (plan.dryRun) throw error;
        print('无法使用此配置。' + error.message);
        continue;
      }
      if (plan.dryRun) return result;
      const [action] = await select('1. 开始打包    2. 重新选择    0. 退出', ['build', 'back'], '1');
      if (action === 'build') return result;
    }
  } catch (error) {
    if (error !== cancelled) throw error;
    print('\n已取消打包。');
    return null;
  } finally {
    rl.close();
  }
}
