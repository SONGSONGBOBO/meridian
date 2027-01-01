import type { Box, Sample } from '../types';
import {
  MAX_LABELS_PER_FILE,
  type ParsedYoloLabel,
  type YoloFileInput,
  type YoloPreflightItem,
  type YoloPreflightResult,
} from './assist-types.ts';

const SENSITIVE_PATTERN =
  /(?:verification|captcha|challenge|login|log[_ -]?in|sign[_ -]?in|authenticat|otp|2fa|mfa|人机验证|验证码|安全挑战|登录|登入|验证)/i;
const STRICT_INTEGER = /^\d+$/;
const STRICT_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|bmp|gif|tiff?)$/i;

export interface YoloPreflightContext {
  classes: string[];
  imageGroups: Map<string, Sample[]>;
  fileIdentityCounts: Map<string, number>;
  labelKeyCounts: Map<string, number>;
}

export interface YoloPreflightDecision {
  base: YoloPreflightItem;
  finalItem: YoloPreflightItem | null;
}

function basename(name: string): string {
  const parts = name.trim().split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

export function isSensitiveText(...values: Array<string | null | undefined>): boolean {
  return values.some((value) => typeof value === 'string' && SENSITIVE_PATTERN.test(value));
}

export function isSensitiveSample(sample: Sample, classes: string[]): boolean {
  if (isSensitiveText(sample.name, sample.group)) return true;
  return sample.boxes.some((box) => isSensitiveText(classes[box.classId]));
}

export function validateBoxes(boxes: Box[], classCount: number): string[] {
  const errors: string[] = [];
  if (!Array.isArray(boxes)) return ['框列表不是数组'];
  boxes.forEach((box, index) => {
    const prefix = `第 ${index + 1} 个框`;
    if (!Number.isInteger(box.classId) || box.classId < 0 || box.classId >= classCount) {
      errors.push(`${prefix}的类编号必须是 0..${classCount - 1} 的整数`);
    }
    for (const key of ['x', 'y', 'w', 'h'] as const) {
      if (typeof box[key] !== 'number' || !Number.isFinite(box[key])) {
        errors.push(`${prefix}的 ${key} 不是有限数值`);
      }
    }
    if (errors.length > 0 && errors[errors.length - 1].startsWith(prefix)) return;
    if (box.x < 0 || box.x > 1 || box.y < 0 || box.y > 1) {
      errors.push(`${prefix}的中心坐标必须位于 0..1`);
    }
    if (box.w <= 0 || box.h <= 0 || box.w > 1 || box.h > 1) {
      errors.push(`${prefix}的宽高必须大于 0 且不超过 1`);
    }
    if (box.x - box.w / 2 < 0 || box.x + box.w / 2 > 1 || box.y - box.h / 2 < 0 || box.y + box.h / 2 > 1) {
      errors.push(`${prefix}超出图像边界`);
    }
  });
  return errors;
}

export function parseYoloLabel(
  text: string,
  classCount: number,
  maxLabels = MAX_LABELS_PER_FILE,
): ParsedYoloLabel {
  const boxes: Box[] = [];
  const classIds: number[] = [];
  const errors: string[] = [];
  let extraErrors = 0;
  const pushError = (message: string) => {
    if (errors.length < 12) errors.push(message);
    else extraErrors += 1;
  };

  if (!Number.isInteger(classCount) || classCount <= 0) {
    return { boxes: [], classIds: [], errors: ['项目没有可用类别'] };
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim();
    if (!raw) continue;
    const lineNo = index + 1;
    if (boxes.length >= maxLabels) {
      pushError(`超过单文件 ${maxLabels} 个框的限制`);
      break;
    }
    const fields = raw.split(/\s+/);
    if (fields.length !== 5) {
      pushError(`第 ${lineNo} 行应为 5 列（classId cx cy w h）`);
      continue;
    }
    if (!STRICT_INTEGER.test(fields[0])) {
      pushError(`第 ${lineNo} 行类编号必须是整数`);
      continue;
    }
    const classId = Number(fields[0]);
    if (!Number.isSafeInteger(classId) || classId < 0 || classId >= classCount) {
      pushError(`第 ${lineNo} 行类编号 ${fields[0]} 超出项目类别范围 0..${classCount - 1}`);
      continue;
    }
    if (fields.slice(1).some((field) => !STRICT_NUMBER.test(field))) {
      pushError(`第 ${lineNo} 行坐标必须是普通十进制数`);
      continue;
    }
    const [x, y, w, h] = fields.slice(1).map(Number);
    if (![x, y, w, h].every(Number.isFinite)) {
      pushError(`第 ${lineNo} 行坐标不是有限数值`);
      continue;
    }
    if (x < 0 || x > 1 || y < 0 || y > 1 || w <= 0 || h <= 0 || w > 1 || h > 1) {
      pushError(`第 ${lineNo} 行坐标必须归一化到 0..1，且宽高大于 0`);
      continue;
    }
    if (x - w / 2 < 0 || x + w / 2 > 1 || y - h / 2 < 0 || y + h / 2 > 1) {
      pushError(`第 ${lineNo} 行框超出图像边界`);
      continue;
    }
    boxes.push({ classId, x, y, w, h });
    classIds.push(classId);
  }

  if (extraErrors > 0) errors.push(`另有 ${extraErrors} 行错误未展开`);
  if (errors.length === 0 && boxes.length === 0) errors.push('标签文件为空');
  if (errors.length > 0) return { boxes: [], classIds: [], errors };
  return { boxes, classIds, errors };
}

export function imageNameKey(name: string): string {
  return basename(name)
    .normalize('NFC')
    .replace(IMAGE_EXTENSION, '')
    .toLocaleLowerCase('en-US');
}

export function labelFileKey(name: string): string {
  return imageNameKey(basename(name).replace(/\.txt$/i, ''));
}

export function yoloFileIdentity(name: string): string {
  return basename(name).normalize('NFC').toLocaleLowerCase('en-US');
}

export function createYoloPreflightContext(
  fileNames: string[],
  images: Sample[],
  classes: string[],
): YoloPreflightContext {
  const imageGroups = new Map<string, Sample[]>();
  for (const image of images) {
    const key = imageNameKey(image.name);
    if (!key) continue;
    const group = imageGroups.get(key) ?? [];
    group.push(image);
    imageGroups.set(key, group);
  }
  const fileIdentityCounts = new Map<string, number>();
  const labelKeyCounts = new Map<string, number>();
  for (const fileName of fileNames) {
    const identity = yoloFileIdentity(fileName);
    fileIdentityCounts.set(identity, (fileIdentityCounts.get(identity) ?? 0) + 1);
    const key = labelFileKey(fileName);
    labelKeyCounts.set(key, (labelKeyCounts.get(key) ?? 0) + 1);
  }
  return { classes, imageGroups, fileIdentityCounts, labelKeyCounts };
}

export function classifyYoloPreflightFile(
  context: YoloPreflightContext,
  name: string,
  index: number,
): YoloPreflightDecision {
  const fileName = basename(name);
  const identity = yoloFileIdentity(name);
  const key = labelFileKey(name);
  const base: YoloPreflightItem = {
    key: `${index}:${fileName}`,
    fileName,
    sampleId: null,
    sampleName: null,
    status: 'skip',
    reasons: [],
    boxes: [],
    classIds: [],
  };
  const finish = (reason: string): YoloPreflightDecision => {
    base.reasons.push(reason);
    return { base, finalItem: base };
  };

  if (identity === 'classes.txt') {
    return finish('classes.txt 是类别说明，不参与检测框导入');
  }
  if (isSensitiveText(fileName)) {
    return finish('验证/验证码/登录类标签不处理，交由人工');
  }
  if (
    (context.fileIdentityCounts.get(identity) ?? 0) > 1 ||
    (context.labelKeyCounts.get(key) ?? 0) > 1
  ) {
    return finish('所选标签存在重名文件，已跳过以避免歧义');
  }
  const matches = context.imageGroups.get(key) ?? [];
  if (matches.length === 0) {
    return finish(`未找到同名图像（${key || '空文件名'}）`);
  }
  if (matches.length > 1) {
    return finish(`项目中有 ${matches.length} 张同名图像，无法确定目标`);
  }

  const sample = matches[0];
  base.sampleId = sample.id;
  base.sampleName = sample.name;
  if (isSensitiveSample(sample, context.classes)) {
    return finish('验证/验证码/登录类样本不处理，交由人工');
  }
  if (sample.reviewed) {
    return finish('样本已审核，不导入待审框');
  }
  if (sample.boxes.length > 0) {
    return finish('样本已有标注或待审框，不覆写');
  }
  return { base, finalItem: null };
}

export function completeYoloPreflightItem(
  context: YoloPreflightContext,
  base: YoloPreflightItem,
  options: { readError?: string; text?: string; parsed?: ParsedYoloLabel },
): YoloPreflightItem {
  if (options.readError) {
    return { ...base, status: 'error', reasons: [options.readError] };
  }
  const parsed =
    options.parsed ?? parseYoloLabel(options.text ?? '', context.classes.length);
  if (parsed.errors.length > 0) {
    return { ...base, status: 'error', reasons: [...parsed.errors] };
  }
  if (parsed.boxes.some((box) => isSensitiveText(context.classes[box.classId]))) {
    return {
      ...base,
      status: 'skip',
      reasons: ['文件包含验证/验证码/登录类，整份样本不处理'],
    };
  }
  return {
    ...base,
    status: 'ready',
    reasons: [],
    boxes: parsed.boxes,
    classIds: parsed.classIds,
  };
}

export function summarizeYoloPreflight(items: YoloPreflightItem[]): YoloPreflightResult {
  const readyItems = items.filter((item) => item.status === 'ready');
  const usedClassIds = [
    ...new Set(readyItems.flatMap((item) => item.classIds)),
  ].sort((first, second) => first - second);
  return {
    items,
    readyItems,
    readySampleCount: readyItems.length,
    readyBoxCount: readyItems.reduce((total, item) => total + item.boxes.length, 0),
    skippedCount: items.filter((item) => item.status === 'skip').length,
    errorCount: items.filter((item) => item.status === 'error').length,
    usedClassIds,
  };
}

export function preflightYoloImports(
  files: YoloFileInput[],
  images: Sample[],
  classes: string[],
): YoloPreflightResult {
  const context = createYoloPreflightContext(
    files.map((file) => file.name),
    images,
    classes,
  );
  const items: YoloPreflightItem[] = [];
  files.forEach((file, index) => {
    const decision = classifyYoloPreflightFile(context, file.name, index);
    if (decision.finalItem) {
      items.push(decision.finalItem);
      return;
    }
    items.push(
      completeYoloPreflightItem(context, decision.base, {
        readError: file.readError,
        text: file.text,
      }),
    );
  });
  return summarizeYoloPreflight(items);
}
