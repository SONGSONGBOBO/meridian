import type { MutableRefObject } from 'react';
import { errorMessage } from '../../../lib/http';
import { visionApi } from '../api';
import type { Box, Project, Sample } from '../types';
import {
  buildPendingBox,
  canonicalOffsetToTemplatePixels,
  createPatchGeometry,
  isCompatibleGeometry,
  isImportableSample,
  isLowInformation,
  isSensitiveSample,
  MIN_MATCH_THRESHOLD,
  textureStats,
  type MatchEvaluation,
  type RgbPatch,
  type ScanProgress,
  type TextureStats,
} from './assist-core.ts';
import {
  createHitThumbnail,
  decodeBlob,
  extractSearchPatch,
  extractTemplatePatch,
  type DecodedFrame,
} from './assist-image';
import { isAbortError, waitForBrowserTurn } from './assist-utils.ts';
import type { AssistWorkerClient } from './assist-worker-client';

export interface ExecuteHudScanOptions {
  projectId: string;
  source: Sample;
  sourceBox: Box;
  candidates: Sample[];
  offsetPx: number;
  signal: AbortSignal;
  isSession: () => boolean;
  latestProjectRef: MutableRefObject<Project>;
  previewUrls: Set<string>;
  worker: AssistWorkerClient;
  onProgress: (progress: ScanProgress) => void;
  onEvaluation: (evaluation: MatchEvaluation) => void;
}

export interface HudScanResult {
  processed: number;
  total: number;
  lowInfo: number;
  errors: number;
  templateLowInfo: TextureStats | null;
}

function failedEvaluation(sample: Sample, error: string): MatchEvaluation {
  return {
    sampleId: sample.id,
    sampleName: sample.name,
    score: 0,
    pixelScore: 0,
    correlation: 0,
    offsetX: 0,
    offsetY: 0,
    predictedBox: null,
    lowInfo: false,
    error,
    thumbnailUrl: null,
  };
}

export async function executeHudScan(options: ExecuteHudScanOptions): Promise<HudScanResult> {
  const {
    projectId,
    source,
    sourceBox,
    candidates,
    offsetPx,
    signal,
    isSession,
    latestProjectRef,
    previewUrls,
    worker,
    onProgress,
    onEvaluation,
  } = options;
  const total = candidates.length;
  const geometry = createPatchGeometry(sourceBox, source.width, source.height, offsetPx);
  let processed = 0;
  let lowInfo = 0;
  let errors = 0;

  const report = (current: string) => {
    if (isSession()) {
      onProgress({ total, processed, current, lowInfo, errors });
    }
  };

  const templateBlob = await visionApi.image(projectId, source.id, signal);
  const decodedTemplate = await decodeBlob(templateBlob, signal);
  let template: RgbPatch;
  try {
    template = extractTemplatePatch(decodedTemplate, sourceBox, geometry);
  } finally {
    decodedTemplate.close();
  }
  const templateStats = textureStats(template);
  if (isLowInformation(templateStats)) {
    return { processed: 0, total, lowInfo: 0, errors: 0, templateLowInfo: templateStats };
  }

  for (const candidate of candidates) {
    if (signal.aborted || !isSession()) break;
    await waitForBrowserTurn(signal);
    report(candidate.name);

    const currentProject = latestProjectRef.current;
    const latestSample = currentProject.images.find((sample) => sample.id === candidate.id);
    if (
      currentProject.id !== projectId ||
      !latestSample ||
      !isImportableSample(latestSample) ||
      isSensitiveSample(latestSample, currentProject.classes) ||
      !isCompatibleGeometry(source, latestSample)
    ) {
      errors += 1;
      processed += 1;
      if (isSession()) onEvaluation(failedEvaluation(candidate, '样本已不再满足空白未审条件，已跳过'));
      report(candidate.name);
      continue;
    }

    let decodedCandidate: DecodedFrame | null = null;
    try {
      const candidateBlob = await visionApi.image(projectId, candidate.id, signal);
      decodedCandidate = await decodeBlob(candidateBlob, signal);
      const searchPatch = extractSearchPatch(decodedCandidate, sourceBox, geometry);
      const match = await worker.match(
        template,
        searchPatch,
        geometry.padX,
        geometry.padY,
        MIN_MATCH_THRESHOLD,
        signal,
      );
      const offsetX = canonicalOffsetToTemplatePixels(match.offsetX, geometry, offsetPx);
      const offsetY = canonicalOffsetToTemplatePixels(match.offsetY, geometry, offsetPx);
      const predictedBox = match.lowInfo
        ? null
        : buildPendingBox(sourceBox, offsetX, offsetY, source.width, source.height);
      let thumbnailUrl: string | null = null;
      if (predictedBox && match.score >= MIN_MATCH_THRESHOLD) {
        thumbnailUrl = await createHitThumbnail(
          decodedCandidate,
          predictedBox,
          signal,
          previewUrls,
        );
      }
      if (match.lowInfo) lowInfo += 1;
      if (isSession()) {
        onEvaluation({
          sampleId: candidate.id,
          sampleName: candidate.name,
          score: match.score,
          pixelScore: match.pixelScore,
          correlation: match.correlation,
          offsetX,
          offsetY,
          predictedBox,
          lowInfo: match.lowInfo,
          error: null,
          thumbnailUrl,
        });
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      errors += 1;
      if (isSession()) onEvaluation(failedEvaluation(candidate, errorMessage(error)));
    } finally {
      decodedCandidate?.close();
    }
    processed += 1;
    report(candidate.name);
  }

  return { processed, total, lowInfo, errors, templateLowInfo: null };
}
