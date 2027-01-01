import type {
  InferBackend,
  Job,
  JobBackend,
  Observation,
  Runtime,
  VisionBackendChoice,
  VisionBackends,
  WarmupInput,
} from './types';
import { parseVisionProfile, type VisionProfile } from './profile.ts';

export const LEGACY_BACKENDS: VisionBackends = {
  python: false,
  onnx: false,
  ocr: false,
  burn: false,
  burnPretrained: false,
  profile: 'legacy',
};

export interface BackendsFallback {
  pythonConfigured?: boolean;
  profile?: unknown;
}

function bool(value: unknown): boolean {
  return value === true;
}

export function normalizeBackends(
  raw: Partial<VisionBackends> | null | undefined,
  fallback: BackendsFallback = {},
): VisionBackends {
  const profile =
    typeof raw?.profile === 'string' && raw.profile.trim()
      ? raw.profile.trim()
      : parseVisionProfile(fallback.profile);
  return {
    python:
      typeof raw?.python === 'boolean' ? raw.python : Boolean(fallback.pythonConfigured),
    onnx: bool(raw?.onnx),
    ocr: bool(raw?.ocr),
    burn: bool(raw?.burn),
    burnPretrained: bool(raw?.burnPretrained),
    profile,
  };
}

export function sameBackends(left: VisionBackends, right: VisionBackends): boolean {
  return (
    left.python === right.python &&
    left.onnx === right.onnx &&
    left.ocr === right.ocr &&
    left.burn === right.burn &&
    left.burnPretrained === right.burnPretrained &&
    left.profile === right.profile
  );
}

export function mergeRuntimeBackends(
  projectBackends: VisionBackends,
  runtime: Runtime | null | undefined,
): VisionBackends {
  if (!runtime?.backends) return projectBackends;
  return normalizeBackends(runtime.backends, {
    pythonConfigured: projectBackends.python,
    profile: projectBackends.profile,
  });
}

export function hasAnyInferenceBackend(backends: VisionBackends): boolean {
  return backends.python || backends.onnx || backends.burn || backends.ocr;
}

export function hasAnyConfiguredBackend(backends: VisionBackends): boolean {
  return hasAnyInferenceBackend(backends);
}

export function hasAnyTrainingBackend(backends: VisionBackends): boolean {
  return backends.python || backends.burn;
}

export function normalizeJobBackend(value: unknown): JobBackend {
  return value === 'burn' ? 'burn' : 'python';
}

export function jobBackend(job: Pick<Job, 'backend'> | null | undefined): JobBackend {
  return normalizeJobBackend(job?.backend);
}

export function normalizeInferBackend(value: unknown): InferBackend {
  return value === 'onnx' || value === 'python' || value === 'burn' || value === 'auto'
    ? value
    : 'auto';
}

export function jobBackendLabel(value: unknown): string {
  return normalizeJobBackend(value) === 'burn' ? 'Burn' : 'Python';
}

export function observationBackendLabel(value: Observation['backend']): string {
  if (value === 'onnx') return 'ONNX';
  if (value === 'python') return 'Python';
  if (value === 'burn') return 'Burn';
  return '未报告';
}

export function inferBackendLabel(value: InferBackend): string {
  if (value === 'onnx') return 'ONNX';
  if (value === 'python') return 'Python';
  if (value === 'burn') return 'Burn';
  return '自动';
}

export function nativeModelFilename(jobId: string, backend: JobBackend): string {
  return `best-${jobId}.${backend === 'burn' ? 'bpk' : 'pt'}`;
}

export function modelDownloadFilename(
  jobId: string,
  backend: JobBackend,
  format: 'model' | 'onnx' = 'model',
): string {
  return format === 'onnx' ? `best-${jobId}.onnx` : nativeModelFilename(jobId, backend);
}

export function jobHasUsableModel(job: Job): boolean {
  return job.status === 'succeeded' && (job.hasModel === true || job.hasOnnx === true);
}

export function jobModelSummary(job: Job): string {
  const backend = jobBackend(job);
  if (!job.hasModel) {
    return job.hasOnnx ? '仅 ONNX' : '无模型';
  }
  const native = backend === 'burn' ? 'Burn .bpk' : 'Python .pt';
  return job.hasOnnx ? `${native} + ONNX` : native;
}

export function jobSupportsRuntimeExport(job: Job): boolean {
  return (
    job.status === 'succeeded' &&
    (job.hasOnnx === true || (jobBackend(job) === 'burn' && job.hasModel === true))
  );
}

export function trainingBackendsForProfile(profile: VisionProfile): JobBackend[] {
  if (profile === 'train-rust') return ['burn'];
  if (profile === 'train-python') return ['python'];
  if (profile === 'label' || profile === 'inference' || profile === 'runtime') return [];
  return ['python', 'burn'];
}

export function inferenceBackendsForProfile(profile: VisionProfile): InferBackend[] {
  if (profile === 'train-rust') return ['auto', 'burn'];
  if (profile === 'train-python') return ['auto', 'python'];
  if (profile === 'inference' || profile === 'runtime') return ['auto', 'onnx'];
  if (profile === 'label') return [];
  return ['auto', 'onnx', 'python', 'burn'];
}

export function trainingBackendChoices(
  backends: VisionBackends,
  profile: VisionProfile,
): VisionBackendChoice<JobBackend>[] {
  const specs: Record<JobBackend, Omit<VisionBackendChoice<JobBackend>, 'available'>> = {
    python: {
      value: 'python',
      label: 'Python',
      detail: 'Ultralytics + PyTorch；兼容旧 .pt，可用 CPU/CUDA',
    },
    burn: {
      value: 'burn',
      label: 'Burn（实验）',
      detail: '仅自动 WGPU；产出 .bpk，可继续用于 Burn 训练与推理',
    },
  };
  return trainingBackendsForProfile(profile).map((value) => ({
    ...specs[value],
    available: value === 'burn' ? backends.burn : backends.python,
  }));
}

export function preferredTrainingBackend(
  backends: VisionBackends,
  profile: VisionProfile,
): JobBackend {
  const allowed = trainingBackendsForProfile(profile);
  if (allowed.includes('python') && backends.python) return 'python';
  if (allowed.includes('burn') && backends.burn) return 'burn';
  return allowed[0] ?? 'python';
}

export function trainingBackendGuidance(
  backend: JobBackend,
  backends: VisionBackends,
): string {
  if (backend === 'python' && !backends.python) {
    return '未配置 Python 训练后端。请设置 MERIDIAN_VISION_PYTHON 并重新检查，或改用已配置的 Burn。';
  }
  if (backend === 'burn' && !backends.burn) {
    return '未配置 Burn 训练后端。请启用带 Burn 组件的本机环境，或改用 Python 后端。';
  }
  return '';
}

export function inferenceBackendChoices(
  backends: VisionBackends,
  profile: VisionProfile,
): VisionBackendChoice<InferBackend>[] {
  const specs: Record<InferBackend, Omit<VisionBackendChoice<InferBackend>, 'available'>> = {
    auto: {
      value: 'auto',
      label: '自动',
      detail: '服务端优先 BPK / ONNX，再按配置回退 Python',
    },
    onnx: {
      value: 'onnx',
      label: 'ONNX',
      detail: 'Rust ONNX Runtime；无模型时仅支持纯 Rust OCR',
    },
    python: {
      value: 'python',
      label: 'Python',
      detail: '兼容原 .pt 推理；显式选择失败时不回退',
    },
    burn: {
      value: 'burn',
      label: 'Burn',
      detail: '只使用 .bpk；组合 OCR 需要已配置 Rust OCR',
    },
  };
  return inferenceBackendsForProfile(profile).map((value) => ({
    ...specs[value],
    available:
      value === 'auto'
        ? true
        : value === 'onnx'
          ? backends.onnx
          : value === 'python'
            ? backends.python
            : backends.burn,
  }));
}

export interface InferenceBackendInput {
  backend?: InferBackend;
  modelId: string;
  ocr: boolean;
}

export function validateInferenceBackends(
  input: InferenceBackendInput,
  modelJobs: readonly Job[],
  rawBackends: VisionBackends,
  profile?: VisionProfile,
): string[] {
  const backends = normalizeBackends(rawBackends);
  const selectedBackend = normalizeInferBackend(input.backend);
  const modelId = input.modelId.trim();
  const selected = modelId ? modelJobs.find((job) => job.id === modelId) : undefined;
  const native = selected?.hasModel === true;
  const exported = selected?.hasOnnx === true;
  const kind = selected ? jobBackend(selected) : null;
  const errors: string[] = [];
  const add = (message: string) => {
    if (!errors.includes(message)) errors.push(message);
  };
  const allowedBackends = profile
    ? inferenceBackendsForProfile(parseVisionProfile(profile))
    : null;
  const allowsBackend = (backend: Exclude<InferBackend, 'auto'>) =>
    !allowedBackends || allowedBackends.includes(backend);
  const onnxConfigured = allowsBackend('onnx') && backends.onnx;
  const burnConfigured = allowsBackend('burn') && backends.burn;
  const pythonConfigured = allowsBackend('python') && backends.python;

  if (allowedBackends && !allowedBackends.includes(selectedBackend)) {
    add(`当前配置档不支持显式 ${inferBackendLabel(selectedBackend)} 后端。`);
  }

  if (!hasAnyInferenceBackend(backends)) {
    add(
      '未配置可用的识别后端。请配置 Rust OCR、ONNX、Burn 或 MERIDIAN_VISION_PYTHON 后重试。',
    );
    return errors;
  }

  if (selectedBackend === 'python') {
    if (!pythonConfigured) {
      add('显式 Python 后端未配置，不会自动回退。请配置 MERIDIAN_VISION_PYTHON 或改选自动。');
    }
    if (selected && (!native || kind !== 'python')) {
      add('所选版本不是 Python 原生 .pt 模型，不能显式使用 Python 后端。');
    }
  }

  if (selectedBackend === 'onnx') {
    if (!onnxConfigured) {
      add('显式 ONNX 后端未配置，不会自动回退。请启用 Rust ONNX 运行时或改选自动。');
    }
    if (modelId) {
      if (selected && !exported) {
        add('所选版本尚未导出 ONNX，不能显式使用 ONNX 后端。');
      }
      if (input.ocr && !backends.ocr) {
        add('ONNX 组合 OCR 需要已配置的 Rust OCR；请关闭 OCR 或配置 Rust OCR。');
      }
    } else if (input.ocr && !backends.ocr) {
      add('ONNX 未选模型时只能执行纯 Rust OCR；本机尚未配置 Rust OCR。');
    }
  }

  if (selectedBackend === 'burn') {
    if (!burnConfigured) {
      add('显式 Burn 后端未配置，不会自动回退。请启用 Burn 组件或改选自动。');
    }
    if (!modelId) {
      add('Burn 后端需要选择 Burn .bpk 模型；无模型时请使用 ONNX 纯 Rust OCR。');
    } else if (selected && (!native || kind !== 'burn')) {
      add('所选版本不是 Burn 原生 .bpk 模型，不能显式使用 Burn 后端。');
    }
    if (input.ocr && !backends.ocr) {
      add('Burn 组合 OCR 需要已配置的 Rust OCR；请关闭 OCR 或配置 Rust OCR。');
    }
  }

  if (selectedBackend === 'auto') {
    if (!modelId) {
      if (input.ocr && !backends.ocr && !pythonConfigured) {
        add('未配置 Rust OCR 或 Python 后端，纯 OCR 不可用。请先配置 Rust OCR。');
      }
    } else if (selected) {
      const onnxAvailable =
        onnxConfigured && exported && (!input.ocr || backends.ocr);
      const burnAvailable =
        burnConfigured && native && kind === 'burn' && (!input.ocr || backends.ocr);
      const pythonAvailable = pythonConfigured && native && kind === 'python';
      if (!onnxAvailable && !burnAvailable && !pythonAvailable) {
        add(
          '自动选择没有可用后端：该版本需要已配置的 Burn（.bpk）、已导出 ONNX + ONNX 运行时，或 Python + .pt 后端；开启 OCR 还需已配置的 Rust OCR。',
        );
      }
    }
  }

  return errors;
}

export interface WarmupPlan {
  eligible: boolean;
  mode: 'model' | 'ocr' | 'burn' | null;
  input: WarmupInput | null;
  hint: string;
}

export function planRecognitionWarmup(params: {
  backend?: InferBackend;
  modelId: string;
  ocr: boolean;
  modelJobs: readonly Job[];
  backends: VisionBackends;
}): WarmupPlan {
  const modelId = params.modelId.trim();
  if (params.backend === 'python') {
    return { eligible: false, mode: null, input: null, hint: 'Python 将在首次识别时加载模型。' };
  }
  if (params.ocr && !params.backends.ocr) {
    return {
      eligible: false,
      mode: null,
      input: null,
      hint: '本机缺少 Rust OCR 模型。关闭 OCR 后可单独预热检测模型。',
    };
  }
  if (modelId) {
    const selected = params.modelJobs.find((job) => job.id === modelId);
    if (!selected) {
      return {
        eligible: false,
        mode: null,
        input: null,
        hint: '所选模型不在当前项目的可用成功版本中，无法预热。',
      };
    }
    if (jobBackend(selected) === 'burn') {
      const allowed = params.backend !== 'onnx' && params.backends.burn && selected.hasModel;
      return {
        eligible: allowed,
        mode: 'burn',
        input: allowed ? { modelId, ocr: params.ocr } : null,
        hint: allowed
          ? '首次使用 Burn 需要编译 GPU 着色器，建议在捕获前预热。'
          : '请选择可用的 Burn 后端和 BPK 模型。',
      };
    }
    if (!selected.hasOnnx || params.backend === 'burn') {
      return {
        eligible: false,
        mode: null,
        input: null,
        hint: '该版本或所选后端不支持 ONNX 预热。',
      };
    }
    if (!params.backends.onnx) {
      return {
        eligible: false,
        mode: null,
        input: null,
        hint: '仅已导出 ONNX 的模型或纯 Rust OCR 可预热；本机尚未配置 ONNX 运行时。',
      };
    }
    return {
      eligible: true,
      mode: 'model',
      input: { modelId, ocr: params.ocr },
      hint: params.ocr ? '预热检测和文字识别模型。' : '预热所选检测模型。',
    };
  }
  if (params.ocr && params.backend !== 'burn') {
    return {
      eligible: true,
      mode: 'ocr',
      input: { ocr: true },
      hint: '预热纯 Rust OCR；不发送图片或动作。',
    };
  }
  return {
    eligible: false,
    mode: null,
    input: null,
    hint: '请选择原生模型或开启 Rust OCR。',
  };
}
