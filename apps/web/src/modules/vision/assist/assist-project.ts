import type { Box, Project, Sample } from '../types';
import { isSensitiveSample, isSensitiveText } from './assist-yolo.ts';

export function isImportableSample(sample: Sample): boolean {
  return !sample.reviewed && sample.boxes.length === 0;
}

export function mergeSavedSample(
  project: Project,
  savedImage: Sample,
  revision: number,
): Project {
  return {
    ...project,
    revision,
    images: project.images.map((image) => (image.id === savedImage.id ? savedImage : image)),
  };
}

export function isCompatibleGeometry(
  first: Pick<Sample, 'width' | 'height'>,
  second: Pick<Sample, 'width' | 'height'>,
): boolean {
  if (
    !Number.isFinite(first.width) ||
    !Number.isFinite(first.height) ||
    !Number.isFinite(second.width) ||
    !Number.isFinite(second.height) ||
    first.width <= 0 ||
    first.height <= 0 ||
    second.width <= 0 ||
    second.height <= 0
  ) {
    return false;
  }
  if (first.width === second.width && first.height === second.height) return true;
  return first.width * second.height === second.width * first.height;
}

function sourceClassIsSafe(classes: string[], box: Box): boolean {
  return (
    Number.isInteger(box.classId) &&
    box.classId >= 0 &&
    box.classId < classes.length &&
    !isSensitiveText(classes[box.classId])
  );
}

export function getMatchableSamples(
  images: Sample[],
  classes: string[],
  source: Sample,
  sourceBox: Box | null,
): Sample[] {
  if (
    !source.reviewed ||
    !sourceBox ||
    !sourceClassIsSafe(classes, sourceBox) ||
    isSensitiveSample(source, classes)
  ) {
    return [];
  }
  return images.filter(
    (sample) =>
      sample.id !== source.id &&
      isImportableSample(sample) &&
      !isSensitiveSample(sample, classes) &&
      isCompatibleGeometry(source, sample),
  );
}

export function chooseInitialSource(project: Project, selectedId: string | null): string | null {
  const sources = project.images.filter(
    (sample) =>
      sample.reviewed &&
      sample.boxes.length > 0 &&
      !isSensitiveSample(sample, project.classes),
  );
  return sources.find((sample) => sample.id === selectedId)?.id ?? sources[0]?.id ?? null;
}
