import { ApiError, apiUrl, getPinnedWorkspace, request, toQuery } from '../../lib/http';
import { frameOptions, legacyFrame } from './frameTransport';
import { getRuntime } from '../../lib/runtime';
import type {
  AddImageResponse,
  Box,
  InferInput,
  JevDecision,
  JevInput,
  Job,
  Observation,
  Project,
  ProjectsResponse,
  Runtime,
  Sample,
  SaveImageResponse,
  TrainOptions,
  JobBackend,
  WarmupInput,
  WarmupResult,
} from './types';

const root = '/api/vision';
// Negotiate once at project discovery. Never retry a frame on a different
// protocol after a timeout, workspace change or blocked result.
let binaryHost: { base: string; workspace: string | undefined } | undefined;
const projectPath = (id: string) => `${root}/projects/${encodeURIComponent(id)}`;
const imagePath = (projectId: string, imageId: string) =>
  `${projectPath(projectId)}/images/${encodeURIComponent(imageId)}`;

export function isDuplicateImageError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const code = error.code.toLowerCase();
  const message = error.message.toLowerCase();
  return (
    code.includes('duplicate') ||
    message.includes('duplicate') ||
    message.includes('重复') ||
    message.includes('相同图片')
  );
}

export function isStaleConflict(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409 || isDuplicateImageError(error)) {
    return false;
  }
  const code = error.code.toLowerCase();
  const message = error.message.toLowerCase();
  return (
    code === 'conflict' ||
    /revision|stale|version|conflict/.test(code) ||
    /版本|过期|revision|stale/.test(message)
  );
}

function notifyConflict(error: unknown) {
  if (!isStaleConflict(error) || typeof window === 'undefined') return;
  const apiError = error as ApiError;
  window.dispatchEvent(
    new CustomEvent('meridian:vision-conflict', {
      detail: { code: apiError.code, message: apiError.message },
    }),
  );
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    notifyConflict(error);
    throw error;
  }
}

async function parseErrorResponse(response: Response): Promise<never> {
  if (response.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('meridian:unauthorized'));
  }
  let payload: { code?: string; message?: string } | null = null;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null);
  } else {
    const text = await response.text().catch(() => '');
    payload = text ? { message: text } : null;
  }
  const error = new ApiError(
    payload?.message ?? `请求失败（${response.status}）`,
    response.status,
    payload?.code ?? 'http_error',
  );
  notifyConflict(error);
  throw error;
}

async function visionFetch(path: string, signal?: AbortSignal): Promise<Response> {
  const { token } = getRuntime();
  const headers = new Headers({ Accept: 'application/octet-stream' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let response: Response;
  try {
    response = await fetch(apiUrl(path), { headers, signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接 Meridian Core，请确认服务正在运行', 0, 'network_error');
  }
  if (!response.ok) await parseErrorResponse(response);
  return response;
}

async function downloadFile(path: string, filename: string): Promise<void> {
  const response = await visionFetch(path);
  const blob = await response.blob();
  if (typeof document === 'undefined') return;
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

export const visionApi = {
  projects(signal?: AbortSignal): Promise<ProjectsResponse> {
    const base = getRuntime().apiBase;
    const workspace = getPinnedWorkspace();
    return guarded(async () => {
      const response = await request<ProjectsResponse>(`${root}/projects`, { signal });
      if (!signal?.aborted && getRuntime().apiBase === base && getPinnedWorkspace() === workspace) {
        binaryHost = response.binaryFrames ? { base, workspace } : undefined;
      }
      return response;
    });
  },

  project(id: string, signal?: AbortSignal): Promise<Project> {
    return guarded(() => request<Project>(projectPath(id), { signal }));
  },

  image(projectId: string, imageId: string, signal?: AbortSignal): Promise<Blob> {
    return guarded(async () => (await visionFetch(imagePath(projectId, imageId), signal)).blob());
  },

  addImage(
    projectId: string,
    revision: number,
    file: Blob,
    name: string,
    group: string,
    signal?: AbortSignal,
  ): Promise<AddImageResponse> {
    return guarded(() =>
      request<AddImageResponse>(
        `${projectPath(projectId)}/images${toQuery({
          revision,
          name,
          group: group || undefined,
        })}`,
        { method: 'POST', rawBody: file, signal },
      ),
    );
  },

  saveImage(
    projectId: string,
    imageId: string,
    revision: number,
    boxes: Box[],
    reviewed: boolean,
    signal?: AbortSignal,
  ): Promise<SaveImageResponse> {
    return guarded(() =>
      request<SaveImageResponse>(imagePath(projectId, imageId), {
        method: 'PUT',
        body: { revision, boxes, reviewed },
        signal,
      }),
    );
  },

  jobs(projectId: string, signal?: AbortSignal): Promise<{ jobs: Job[] }> {
    return guarded(() => request<{ jobs: Job[] }>(`${projectPath(projectId)}/train`, { signal }));
  },

  train(projectId: string, options: TrainOptions, signal?: AbortSignal): Promise<Job> {
    return guarded(() =>
      request<Job>(`${projectPath(projectId)}/train`, {
        method: 'POST',
        body: options,
        signal,
      }),
    );
  },

  cancel(projectId: string, jobId: string, signal?: AbortSignal): Promise<Job> {
    return guarded(() =>
      request<Job>(
        `${projectPath(projectId)}/train/${encodeURIComponent(jobId)}/cancel`,
        { method: 'POST', body: {}, signal },
      ),
    );
  },

  downloadModel(
    projectId: string,
    jobId: string,
    options: { backend?: JobBackend; format?: 'model' | 'onnx' | 'runtime' } = {},
  ): Promise<void> {
    const format =
      options.format === 'onnx'
        ? '?format=onnx'
        : options.format === 'runtime'
          ? '?format=runtime'
          : '';
    const extension =
      options.format === 'onnx' ? 'onnx' : options.backend === 'burn' ? 'bpk' : 'pt';
    const filename =
      options.format === 'runtime'
        ? `vision-deploy-${jobId}.zip`
        : `best-${jobId}.${extension}`;
    return guarded(() =>
      downloadFile(
        `${projectPath(projectId)}/train/${encodeURIComponent(jobId)}/model${format}`,
        filename,
      ),
    );
  },

  runtime(signal?: AbortSignal): Promise<Runtime> {
    return guarded(() =>
      request<Runtime>(`${root}/runtime`, { method: 'POST', body: {}, signal }),
    );
  },

  infer(projectId: string, input: InferInput, signal?: AbortSignal): Promise<Observation> {
    return guarded(() =>
      request<Observation>(`${projectPath(projectId)}/infer`, {
        method: 'POST',
        body: input,
        signal,
      }),
    );
  },

  inferFrame(
    projectId: string,
    settings: Omit<InferInput, 'frame' | 'imageId'>,
    frame: Blob,
    signal?: AbortSignal,
  ): Promise<Observation> {
    const options = frameOptions(settings);
    const path = `${projectPath(projectId)}/infer`;
    return guarded(async () => {
      signal?.throwIfAborted();
      if (binaryHost?.base === getRuntime().apiBase && binaryHost.workspace === getPinnedWorkspace()) {
        return request<Observation>(`${path}/frame${toQuery({ options: JSON.stringify(options) })}`, {
          method: 'POST', rawBody: frame, signal,
        });
      }
      const encoded = await legacyFrame(frame, signal);
      return request<Observation>(path, { method: 'POST', body: { ...options, frame: encoded }, signal });
    });
  },

  warmup(
    projectId: string,
    input: WarmupInput,
    signal?: AbortSignal,
  ): Promise<WarmupResult> {
    return guarded(() =>
      request<WarmupResult>(`${projectPath(projectId)}/warmup`, {
        method: 'POST',
        body: input,
        signal,
      }),
    );
  },

  jev(input: JevInput, signal?: AbortSignal): Promise<JevDecision> {
    return guarded(() =>
      request<JevDecision>(`${root}/jev`, { method: 'POST', body: input, signal }),
    );
  },

  createProject(name: string, classes: string[], signal?: AbortSignal): Promise<Project> {
    return guarded(() =>
      request<Project>(`${root}/projects`, {
        method: 'POST',
        body: { name, classes },
        signal,
      }),
    );
  },

  updateProject(
    id: string,
    body: { revision: number; name: string; classes: string[] },
    signal?: AbortSignal,
  ): Promise<Project> {
    return guarded(() =>
      request<Project>(projectPath(id), { method: 'PUT', body, signal }),
    );
  },

  deleteProject(id: string, revision: number, signal?: AbortSignal): Promise<void> {
    return guarded(() =>
      request<void>(`${projectPath(id)}${toQuery({ revision })}`, {
        method: 'DELETE',
        signal,
      }),
    );
  },

  deleteImage(
    projectId: string,
    imageId: string,
    revision: number,
    signal?: AbortSignal,
  ): Promise<{ revision: number }> {
    return guarded(() =>
      request<{ revision: number }>(
        `${imagePath(projectId, imageId)}${toQuery({ revision })}`,
        { method: 'DELETE', signal },
      ),
    );
  },

  dataset(projectId: string): Promise<void> {
    return guarded(() =>
      downloadFile(`${projectPath(projectId)}/dataset`, `vision-${projectId}-dataset.zip`),
    );
  },
};

export type VisionApi = typeof visionApi;
export type { Sample };
