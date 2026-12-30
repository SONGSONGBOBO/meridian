import { isPreviewable, kindFromName } from '../../../lib/files.ts';
import type { LibraryLocalFile } from '../../../lib/types';

export function isExistingVideoFile(file: LibraryLocalFile): boolean {
  return file.exists && kindFromName(file.fileName) === 'video';
}

export function isPlayableVideoFile(file: LibraryLocalFile): boolean {
  return isExistingVideoFile(file) && file.size !== 0;
}

export function isEmptyVideoFile(file: LibraryLocalFile): boolean {
  return isExistingVideoFile(file) && file.size === 0;
}

export function isPreviewableNonVideoFile(file: LibraryLocalFile): boolean {
  const kind = kindFromName(file.fileName);
  return file.exists && kind !== 'video' && isPreviewable(kind);
}
