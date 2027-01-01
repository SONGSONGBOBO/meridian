import { useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import {
  isDuplicateImageError,
  isStaleConflict,
  visionApi,
} from '../api';
import type { Project } from '../types';
import {
  MAX_IMAGE_BATCH,
  MAX_IMAGE_INPUT_BYTES,
  MAX_PROJECT_IMAGES,
  isAbortError,
  makeId,
  type ImageItem,
  type ImageProgress,
} from './import-types';
import { MAX_IMAGE_BYTES, normalizeImage } from './sampling';

interface ImageImportOptions {
  projectRef: { current: Project };
  onProject: (project: Project) => void;
  onImported: (imageId: string) => void;
  createPreview: (file: File) => string;
  revokePreview: (url: string) => void;
  setBusy: (busy: 'images' | 'videos' | null) => void;
  setNotice: (message: string | null) => void;
  cancelRef: { current: boolean };
  abortRef: { current: AbortController | null };
}

export function useImageImport({
  projectRef,
  onProject,
  onImported,
  createPreview,
  revokePreview,
  setBusy,
  setNotice,
  cancelRef,
  abortRef,
}: ImageImportOptions) {
  const [imageItems, setImageItems] = useState<ImageItem[]>([]);
  const [imageProgress, setImageProgress] = useState<ImageProgress | null>(null);
  const runningRef = useRef(false);

  function patchImage(id: string, patch: Partial<ImageItem>) {
    setImageItems((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  function addImages(files: File[]) {
    const remaining = Math.max(
      0,
      MAX_PROJECT_IMAGES - projectRef.current.images.length - imageItems.length,
    );
    const room = Math.min(remaining, Math.max(0, MAX_IMAGE_BATCH - imageItems.length));
    if (room === 0) {
      setNotice(
        projectRef.current.images.length >= MAX_PROJECT_IMAGES
          ? '项目已达到 2000 张图片上限。'
          : '本批次图片数量已达上限，请先导入或移除部分图片。',
      );
      return;
    }
    const selected = files.slice(0, room);
    const next = selected.map<ImageItem>((file) => {
      const id = makeId('image');
      const previewUrl = createPreview(file);
      if (file.size === 0) {
        return {
          id,
          file: null,
          name: file.name,
          size: file.size,
          previewUrl,
          status: 'error',
          error: '文件为空',
        };
      }
      if (file.size > MAX_IMAGE_INPUT_BYTES) {
        return {
          id,
          file: null,
          name: file.name,
          size: file.size,
          previewUrl,
          status: 'error',
          error: '文件超过 128 MiB，请先缩小后再导入',
        };
      }
      return { id, file, name: file.name, size: file.size, previewUrl, status: 'queued' };
    });
    setImageItems((current) => [...current, ...next]);
    if (files.length > selected.length) {
      setNotice(
        `已加入 ${selected.length} 张图片；单批最多 ${MAX_IMAGE_BATCH} 张或受项目剩余容量限制。`,
      );
    }
  }

  function removeImage(id: string) {
    const target = imageItems.find((item) => item.id === id);
    if (target) revokePreview(target.previewUrl);
    setImageItems((items) => items.filter((item) => item.id !== id));
  }

  async function importImages() {
    if (runningRef.current) return;
    const candidates = imageItems.filter(
      (item) => item.file && (item.status === 'queued' || item.status === 'error'),
    );
    if (!candidates.length) return;
    runningRef.current = true;
    setBusy('images');
    setNotice(null);
    cancelRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    let latest = projectRef.current;
    let uploaded = 0;
    let duplicates = 0;
    let failed = 0;
    let completed = 0;
    setImageProgress({
      completed: 0,
      total: candidates.length,
      uploaded: 0,
      duplicates: 0,
      failed: 0,
      message: '准备规范化图片…',
    });

    for (const item of candidates) {
      if (cancelRef.current) break;
      if (latest.images.length >= MAX_PROJECT_IMAGES) {
        setNotice('项目已达到 2000 张图片上限，剩余样本未导入。');
        break;
      }
      const file = item.file;
      if (!file) continue;
      patchImage(item.id, { status: 'normalizing', error: undefined });
      setImageProgress((progress) =>
        progress ? { ...progress, message: `正在规范化：${item.name}` } : progress,
      );
      try {
        const normalized = await normalizeImage(file, {
          name: file.name,
          maxBytes: MAX_IMAGE_BYTES,
          signal: controller.signal,
        });
        if (cancelRef.current) {
          patchImage(item.id, { status: 'queued' });
          break;
        }
        patchImage(item.id, { status: 'uploading' });
        setImageProgress((progress) =>
          progress ? { ...progress, message: `正在上传：${normalized.name}` } : progress,
        );
        const result = await visionApi.addImage(
          latest.id,
          latest.revision,
          normalized.blob,
          normalized.name,
          '',
        );
        latest = {
          ...latest,
          revision: result.revision,
          images: [...latest.images, result.image],
        };
        projectRef.current = latest;
        onProject(latest);
        onImported(result.image.id);
        uploaded += 1;
        completed += 1;
        revokePreview(item.previewUrl);
        patchImage(item.id, {
          status: 'done',
          previewUrl: '',
          file: null,
          error: undefined,
        });
      } catch (error) {
        completed += 1;
        if (isAbortError(error)) {
          patchImage(item.id, { status: 'queued' });
          break;
        }
        if (isDuplicateImageError(error)) {
          duplicates += 1;
          patchImage(item.id, { status: 'duplicate', error: '服务端已存在相同内容' });
        } else {
          failed += 1;
          patchImage(item.id, { status: 'error', error: errorMessage(error) });
          if (isStaleConflict(error)) {
            setNotice('项目版本已更新，已停止后续导入。请重新载入项目后继续。');
            break;
          }
        }
      } finally {
        setImageProgress((progress) =>
          progress
            ? {
                ...progress,
                completed,
                uploaded,
                duplicates,
                failed,
                message: `已处理 ${completed} / ${candidates.length}`,
              }
            : progress,
        );
      }
    }

    const stopped = cancelRef.current;
    runningRef.current = false;
    setBusy(null);
    abortRef.current = null;
    setImageProgress((progress) =>
      progress
        ? {
            ...progress,
            completed,
            uploaded,
            duplicates,
            failed,
            message: stopped
              ? `已停止。本次成功 ${uploaded} 张，重复 ${duplicates} 张，失败 ${failed} 张。`
              : `导入完成。成功 ${uploaded} 张，重复 ${duplicates} 张，失败 ${failed} 张。`,
          }
        : progress,
    );
  }

  return {
    imageItems,
    imageProgress,
    addImages,
    removeImage,
    importImages,
  };
}
