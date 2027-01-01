export const VISION_PROFILES = [
  'legacy',
  'label',
  'inference',
  'train-rust',
  'train-python',
  'full',
  'runtime',
] as const;

export type VisionProfile = (typeof VISION_PROFILES)[number];
export type VisionPanel = 'annotate' | 'train' | 'recognize';

export const VISION_PANELS_BY_PROFILE: Record<VisionProfile, readonly VisionPanel[]> = {
  legacy: ['annotate', 'train', 'recognize'],
  label: ['annotate'],
  inference: ['annotate', 'recognize'],
  'train-rust': ['annotate', 'train', 'recognize'],
  'train-python': ['annotate', 'train', 'recognize'],
  full: ['annotate', 'train', 'recognize'],
  runtime: ['recognize'],
};

export const VISION_PROFILE_LABELS: Record<VisionProfile, string> = {
  legacy: '旧版兼容',
  label: '仅标注',
  inference: '标注 + 识别',
  'train-rust': 'Burn 训练',
  'train-python': 'Python 训练',
  full: '全部功能',
  runtime: '仅识别',
};

export function normalizeProfileValue(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isVisionProfile(value: unknown): value is VisionProfile {
  const normalized = normalizeProfileValue(value);
  return (VISION_PROFILES as readonly string[]).includes(normalized);
}

export function parseVisionProfile(value: unknown): VisionProfile {
  const normalized = normalizeProfileValue(value);
  return isVisionProfile(normalized) ? normalized : 'legacy';
}

export function visionPanelsFor(value: unknown): readonly VisionPanel[] {
  return VISION_PANELS_BY_PROFILE[parseVisionProfile(value)];
}

export function visionProfileLabel(value: unknown): string {
  return VISION_PROFILE_LABELS[parseVisionProfile(value)];
}
