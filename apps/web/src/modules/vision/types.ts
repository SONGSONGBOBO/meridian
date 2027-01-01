export interface Project {
  id: string;
  name: string;
  revision: number;
  classes: string[];
  images: Sample[];
}

export interface Summary {
  id: string;
  name: string;
  revision: number;
  count: number;
  reviewed: number;
}

export interface Sample {
  id: string;
  name: string;
  group: string;
  width: number;
  height: number;
  reviewed: boolean;
  boxes: Box[];
}

export interface Box {
  classId: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Detection extends Box {
  confidence: number;
}

export interface OcrText {
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type JobBackend = 'python' | 'burn';
export type InferBackend = 'auto' | 'onnx' | 'python' | 'burn';
export type ObservationBackend = Exclude<InferBackend, 'auto'>;
export type TrainBackend = JobBackend;
export type TrainDevice = 'auto' | 'cpu' | '0';
export type TrainBase = 'scratch' | 'pretrained' | 'previous';

export interface VisionBackends {
  python: boolean;
  onnx: boolean;
  ocr: boolean;
  burn: boolean;
  burnPretrained: boolean;
  profile: string;
}

export interface VisionBackendChoice<T extends string> {
  value: T;
  label: string;
  detail: string;
  available: boolean;
}

export interface Job {
  id: string;
  projectId: string;
  revision: number;
  status: JobStatus;
  backend?: JobBackend;
  hasOnnx?: boolean;
  epoch: number;
  epochs: number;
  trainCount: number;
  valCount: number;
  createdAt: number;
  message: string;
  metrics: Record<string, number>;
  hasModel: boolean;
}

export interface Observation {
  /** Set locally by the profile matcher on this exact detection list. */
  selfIndex?: number;
  /** Local wall clock at acquisition, before capture, upload and model loading. */
  capturedAt?: number;
  detections: Detection[];
  texts: OcrText[];
  latencyMs: number;
  blocked: boolean;
  reason?: string;
  backend?: ObservationBackend;
  provider?: string;
  ocrProvider?: string;
  fallbackReason?: string;
}

export interface Runtime {
  ready: boolean;
  python: string;
  ultralytics: string;
  torch: string;
  cuda: boolean;
  device: string;
  ocr: boolean;
  pretrained: boolean;
  message: string;
  backends?: VisionBackends;
}

export interface VisionPanelProps {
  project: Project;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onProject: (project: Project) => void;
  pythonConfigured: boolean;
  backends: VisionBackends;
  jevConfigured: boolean;
  onAnnotate: (id: string) => void;
  onBackendsChange?: (backends: VisionBackends) => void;
}

export interface ProjectsResponse {
  projects: Summary[];
  binaryFrames?: boolean;
  backends?: VisionBackends;
  pythonConfigured: boolean;
  jevConfigured: boolean;
}

export interface AddImageResponse {
  revision: number;
  image: Sample;
}

export interface SaveImageResponse {
  revision: number;
  image: Sample;
}

export interface TrainParameters {
  backend: TrainBackend;
  epochs: number;
  imgsz: number;
  batch: number;
  device: TrainDevice;
  base: TrainBase;
}

export interface TrainOptions extends TrainParameters {
  revision: number;
}

export interface InferInput {
  backend?: InferBackend;
  modelId?: string;
  imageId?: string;
  frame?: string;
  ocr: boolean;
  confidence: number;
  roi?: { x: number; y: number; w: number; h: number };
}

export interface WarmupInput {
  modelId?: string;
  ocr: boolean;
}

export interface WarmupResult {
  backend: 'onnx' | 'burn';
  provider: string;
  ocrProvider?: string;
  latencyMs: number;
}

export interface JevInput {
  facts: string[];
  candidates: { id: string; label: string }[];
  consent: true;
}

export interface JevDecision {
  choice: string;
  confidence: number;
}

export const DEFAULT_VISION_CLASSES = [
  'player',
  'enemy',
  'skill_ready',
  'skill_cooldown',
  'scene',
  'text',
  'verification_required',
] as const;
