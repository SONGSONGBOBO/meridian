import type { Box, Project, Sample } from '../types';
import { isImportableSample, mergeSavedSample } from './assist-project.ts';
import type { PendingSaveItem, SaveSummary } from './assist-types.ts';
import { isSensitiveSample, validateBoxes } from './assist-yolo.ts';

export interface SaveImageResult {
  revision: number;
  image: Sample;
}

export interface PersistRuntime {
  latestProjectRef: { current: Project };
  saveCancelRef: { current: boolean };
  mutationBusyRef: { current: boolean };
  closeAfterMutationRef: { current: boolean };
  isMounted: () => boolean;
  onProject: (next: Project) => void;
  saveImage: (
    projectId: string,
    sampleId: string,
    revision: number,
    boxes: Box[],
    reviewed: boolean,
  ) => Promise<SaveImageResult>;
  isStale: (error: unknown) => boolean;
  errorText: (error: unknown) => string;
  pause: () => Promise<void>;
  setClosePending: (pending: boolean) => void;
}

export async function persistPendingSamples(
  runtime: PersistRuntime,
  projectId: string,
  items: PendingSaveItem[],
  runId: number,
  tokenRef: { current: number },
  onProgress: (done: number, skipped: number, total: number) => void,
): Promise<SaveSummary> {
  const summary: SaveSummary = {
    savedKeys: [],
    saved: 0,
    skipped: 0,
    cancelled: false,
    stopReason: '',
    stale: false,
  };
  runtime.mutationBusyRef.current = true;
  runtime.saveCancelRef.current = false;
  runtime.closeAfterMutationRef.current = false;
  runtime.setClosePending(false);

  for (let index = 0; index < items.length; index += 1) {
    if (runtime.saveCancelRef.current || tokenRef.current !== runId) {
      summary.cancelled = true;
      break;
    }
    const item = items[index];
    const currentProject = runtime.latestProjectRef.current;
    if (currentProject.id !== projectId) {
      summary.stopReason = '项目已切换，已停止后续写入';
      break;
    }
    const sample = currentProject.images.find((image) => image.id === item.sampleId);
    if (
      !sample ||
      !isImportableSample(sample) ||
      isSensitiveSample(sample, currentProject.classes) ||
      validateBoxes(item.boxes, currentProject.classes.length).length > 0
    ) {
      summary.skipped += 1;
      if (runtime.isMounted()) {
        onProgress(summary.saved, summary.skipped, items.length);
      }
      continue;
    }
    try {
      const response = await runtime.saveImage(
        currentProject.id,
        sample.id,
        currentProject.revision,
        item.boxes.map((box) => ({ ...box })),
        false,
      );
      const nextProject = mergeSavedSample(
        currentProject,
        response.image,
        response.revision,
      );
      runtime.latestProjectRef.current = nextProject;
      if (runtime.isMounted()) runtime.onProject(nextProject);
      summary.saved += 1;
      summary.savedKeys.push(item.key);
      if (runtime.isMounted()) {
        onProgress(summary.saved, summary.skipped, items.length);
      }
      await runtime.pause();
    } catch (error) {
      summary.stale = runtime.isStale(error);
      summary.stopReason = summary.stale
        ? '项目版本已变化，已停止后续写入，避免覆盖新数据'
        : `保存「${sample.name}」失败：${runtime.errorText(error)}`;
      break;
    }
  }
  if (runtime.saveCancelRef.current && !summary.stopReason) summary.cancelled = true;
  return summary;
}
