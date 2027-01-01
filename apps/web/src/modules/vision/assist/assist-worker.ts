import { matchRgbTemplate } from './assist-pixels.ts';
import { parseYoloLabel } from './assist-yolo.ts';
import type {
  AssistWorkerRequest,
  AssistWorkerResponse,
} from './assist-worker-protocol.ts';

interface WorkerScope {
  onmessage: ((event: MessageEvent<AssistWorkerRequest>) => void) | null;
  postMessage: (message: AssistWorkerResponse) => void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event) => {
  const request = event.data;
  try {
    if (request.kind === 'match') {
      scope.postMessage({
        id: request.id,
        kind: 'match',
        ok: true,
        result: matchRgbTemplate(
          request.template,
          request.search,
          request.padX,
          request.padY,
          request.threshold,
        ),
      });
      return;
    }
    scope.postMessage({
      id: request.id,
      kind: 'parse',
      ok: true,
      result: parseYoloLabel(request.text, request.classCount),
    });
  } catch (error) {
    scope.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : '本地 Worker 处理失败',
    });
  }
};
