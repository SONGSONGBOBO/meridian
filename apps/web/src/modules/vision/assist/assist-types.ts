import type { Box } from '../types';

export const MAX_MATCH_BATCH = 24;
export const MAX_MATCH_OFFSET = 8;
export const DEFAULT_MATCH_OFFSET = 4;
export const DEFAULT_MATCH_THRESHOLD = 0.92;
export const MIN_MATCH_THRESHOLD = 0.75;
export const MAX_MATCH_THRESHOLD = 0.99;
export const MAX_TEMPLATE_SIDE = 48;
export const LOW_INFO_STD = 8;
export const LOW_INFO_GRADIENT = 4;
export const MAX_YOLO_FILES = 200;
export const MAX_LABEL_FILE_BYTES = 256 * 1024;
export const MAX_LABELS_PER_FILE = 500;
export const THUMBNAIL_WIDTH = 168;
export const THUMBNAIL_HEIGHT = 96;
export const CANDIDATE_PAGE_SIZE = 60;
export const MAX_VISIBLE_REASONS = 6;

export type AssistMode = 'hud' | 'yolo';

export interface YoloFileInput {
  name: string;
  text: string;
  readError?: string;
}

export interface ParsedYoloLabel {
  boxes: Box[];
  classIds: number[];
  errors: string[];
}

export type YoloPreflightStatus = 'ready' | 'skip' | 'error';

export interface YoloPreflightItem {
  key: string;
  fileName: string;
  sampleId: string | null;
  sampleName: string | null;
  status: YoloPreflightStatus;
  reasons: string[];
  boxes: Box[];
  classIds: number[];
}

export interface YoloPreflightResult {
  items: YoloPreflightItem[];
  readyItems: YoloPreflightItem[];
  readySampleCount: number;
  readyBoxCount: number;
  skippedCount: number;
  errorCount: number;
  usedClassIds: number[];
}

export interface RgbPatch {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface TextureStats {
  meanLuma: number;
  stdDev: number;
  gradient: number;
}

export interface PatchGeometry {
  templateWidth: number;
  templateHeight: number;
  padX: number;
  padY: number;
  searchWidth: number;
  searchHeight: number;
  scale: number;
}

export interface TemplateMatch {
  score: number;
  pixelScore: number;
  correlation: number;
  offsetX: number;
  offsetY: number;
  lowInfo: boolean;
  matched: boolean;
  texture: TextureStats;
}

export interface MatchEvaluation {
  sampleId: string;
  sampleName: string;
  score: number;
  pixelScore: number;
  correlation: number;
  offsetX: number;
  offsetY: number;
  predictedBox: Box | null;
  lowInfo: boolean;
  error: string | null;
  thumbnailUrl: string | null;
}

export interface PendingSaveItem {
  key: string;
  sampleId: string;
  boxes: Box[];
}

export interface SaveSummary {
  savedKeys: string[];
  saved: number;
  skipped: number;
  cancelled: boolean;
  stopReason: string;
  stale: boolean;
}

export interface ScanProgress {
  total: number;
  processed: number;
  current: string;
  lowInfo: number;
  errors: number;
}

export interface CountProgress {
  done: number;
  total: number;
}
