import type { Sample } from '../types';
import { isSensitiveSample } from './assist-yolo.ts';
import type { MatchEvaluation } from './assist-types.ts';

export function reviewedSourcesFor(images: Sample[], classes: string[]): Sample[] {
  return images.filter(
    (sample) =>
      sample.reviewed && sample.boxes.length > 0 && !isSensitiveSample(sample, classes),
  );
}

export function filterCandidateSamples(compatibleSamples: Sample[], query: string): Sample[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return compatibleSamples;
  return compatibleSamples.filter((sample) =>
    `${sample.name} ${sample.group}`.toLocaleLowerCase().includes(normalized),
  );
}

export function deriveHitEvaluations(
  evaluations: MatchEvaluation[],
  threshold: number,
): MatchEvaluation[] {
  return evaluations
    .filter(
      (evaluation) =>
        !evaluation.error &&
        !evaluation.lowInfo &&
        evaluation.predictedBox &&
        evaluation.score >= threshold,
    )
    .sort((first, second) => second.score - first.score);
}

export function deriveApplyableHits(
  hitEvaluations: MatchEvaluation[],
  excluded: Set<string>,
  applied: Set<string>,
): MatchEvaluation[] {
  return hitEvaluations.filter(
    (evaluation) => !excluded.has(evaluation.sampleId) && !applied.has(evaluation.sampleId),
  );
}

export function deriveEvaluationBuckets(evaluations: MatchEvaluation[], threshold: number) {
  return {
    missedEvaluations: evaluations.filter(
      (evaluation) =>
        !evaluation.error &&
        !evaluation.lowInfo &&
        evaluation.predictedBox &&
        evaluation.score < threshold,
    ),
    lowInfoEvaluations: evaluations.filter(
      (evaluation) => !evaluation.error && evaluation.lowInfo,
    ),
    errorEvaluations: evaluations.filter((evaluation) => Boolean(evaluation.error)),
  };
}
