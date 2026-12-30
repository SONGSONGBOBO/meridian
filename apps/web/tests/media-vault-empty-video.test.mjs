import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hasVideoPreview } from '../src/lib/files.ts';
import { emptyLibraryDescription } from '../src/modules/videos/VideoShelfUtils.ts';
import {
  isExistingVideoFile,
  isEmptyVideoFile,
  isPlayableVideoFile,
} from '../src/modules/media-vault/library/playableVideo.ts';

function localFile(overrides = {}) {
  return {
    fileRel: 'zero.mp4',
    fileName: 'zero.mp4',
    exists: true,
    size: 0,
    ...overrides,
  };
}

test('known empty videos stay visible with placeholders and no thumbnail requests', async () => {
  assert.equal(hasVideoPreview({ isDir: false, kind: 'video', size: 0 }), false);
  assert.equal(hasVideoPreview({ isDir: false, kind: 'video', size: null }), true);
  assert.equal(hasVideoPreview({ isDir: false, kind: 'video', size: 2048 }), true);
  assert.equal(hasVideoPreview({ isDir: true, kind: 'video', size: 2048 }), false);
  assert.equal(hasVideoPreview({ isDir: false, kind: 'image', size: 2048 }), false);

  const empty = localFile();
  assert.equal(isExistingVideoFile(empty), true);
  assert.equal(isEmptyVideoFile(empty), true);
  assert.equal(isPlayableVideoFile(empty), false);
  assert.equal(isEmptyVideoFile(localFile({ size: null })), false);
  assert.equal(isPlayableVideoFile(localFile({ size: null })), true);
  assert.equal(isPlayableVideoFile(localFile({ size: 2048 })), true);
  assert.equal(isPlayableVideoFile(localFile({ exists: false })), false);

  const [card, detail, grid, table] = await Promise.all([
    readFile(
      new URL('../src/modules/media-vault/library/LibraryCard.tsx', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/media-vault/library/LibraryDetailSheet.tsx', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/media-vault/files/FileGrid.tsx', import.meta.url),
      'utf8',
    ),
    readFile(
      new URL('../src/modules/media-vault/files/FileTable.tsx', import.meta.url),
      'utf8',
    ),
  ]);

  for (const source of [card, detail]) {
    assert.match(source, /localVideoIsEmpty\s*\?\s*null\s*:\s*isFileItem/);
    assert.match(source, /localVideoIsEmpty \|\| isFileItem\s*\?\s*null/);
  }
  assert.match(card, /<MediaThumb\s+src=\{coverSrc\}/);
  assert.match(detail, /<MediaThumb\s+src=\{coverSrc\}/);

  assert.match(grid, /const isVideo = hasVideoPreview\(entry\);/);
  assert.match(grid, /const showVideo = isVideo && !videoFailed;/);
  assert.match(grid, /entries\.map\(\(entry\)/);
  assert.match(grid, /<FileIcon kind=\{entry\.isDir \? 'folder' : entry\.kind\}/);
  assert.match(table, /const isVideo = hasVideoPreview\(entry\);/);
  assert.match(
    table,
    /const showThumb = !entry\.isDir && !failed && \(isVideo \|\| entry\.kind === 'image'\);/,
  );
  assert.match(table, /entries\.map\(\(entry\)/);
  assert.match(table, /if \(!showThumb && !showPlayAffordance\)[\s\S]*?<FileIcon/);
});

test('empty video library guides local users to media sources and remote users without settings', async () => {
  assert.equal(
    emptyLibraryDescription(true),
    '选择媒体来源收录视频，或直接打开本机文件。本机文件不会上传。',
  );
  const remote = emptyLibraryDescription(false);
  assert.equal(remote, '可直接打开本机文件播放。本机文件不会上传。');
  assert.doesNotMatch(remote, /媒体来源|设置|收录/);

  const status = await readFile(
    new URL('../src/modules/videos/VideoShelfStatus.tsx', import.meta.url),
    'utf8',
  );
  assert.match(status, /description=\{emptyLibraryDescription\(showSourceSettings\)\}/);
  assert.match(status, /\{showSourceSettings \? \([\s\S]*?\/settings#media-sources/);
});
