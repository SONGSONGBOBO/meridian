import { useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import {
  isDuplicateImageError,
  isStaleConflict,
  visionApi,
} from '../api';
import type { Project } from '../types';
import {
  MAX_PROJECT_IMAGES,
  MAX_VIDEO_BATCH,
  isAbortError,
  makeGroup,
  makeId,
  type VideoItem,
  type VideoProgress,
} from './import-types';
import {
  sampleVideoToJpeg,
  videoBaseName,
  type VideoSamplingProgress,
} from './sampling';

interface VideoImportOptions {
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

export function useVideoImport({
  projectRef,
  onProject,
  onImported,
  createPreview,
  revokePreview,
  setBusy,
  setNotice,
  cancelRef,
  abortRef,
}: VideoImportOptions) {
  const [videoItems, setVideoItems] = useState<VideoItem[]>([]);
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null);
  const [videoProgress, setVideoProgress] = useState<VideoProgress | null>(null);
  const [intervalSeconds, setIntervalSeconds] = useState('1');
  const [maxFrames, setMaxFrames] = useState('60');
  const [dedupePercent, setDedupePercent] = useState('3');
  const runningRef = useRef(false);

  function patchVideo(id: string, patch: Partial<VideoItem>) {
    setVideoItems((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  function addVideos(files: File[]) {
    const room = Math.max(0, MAX_VIDEO_BATCH - videoItems.length);
    if (room === 0) {
      setNotice(`单批最多添加 ${MAX_VIDEO_BATCH} 个视频，请先导入或移除部分视频。`);
      return;
    }
    const selected = files.slice(0, room);
    const next = selected.map<VideoItem>((file) => ({
      id: makeId('video'),
      file,
      name: file.name,
      size: file.size,
      duration: null,
      previewUrl: createPreview(file),
      status: 'queued',
    }));
    setVideoItems((current) => [...current, ...next]);
    if (!activeVideoId && next[0]) setActiveVideoId(next[0].id);
    if (files.length > selected.length) {
      setNotice(`单批最多添加 ${MAX_VIDEO_BATCH} 个视频，已忽略多余文件。`);
    }
  }

  function removeVideo(id: string) {
    const target = videoItems.find((item) => item.id === id);
    if (target) revokePreview(target.previewUrl);
    const next = videoItems.filter((item) => item.id !== id);
    setVideoItems(next);
    if (activeVideoId === id) {
      setActiveVideoId(next.find((item) => item.previewUrl)?.id ?? null);
    }
  }

  async function importVideos() {
    if (runningRef.current) return;
    const interval = Number(intervalSeconds);
    const limitSetting = Math.floor(Number(maxFrames));
    const dedupe = Number(dedupePercent) / 100;
    if (!Number.isFinite(interval) || interval < 0.25 || interval > 600) {
      setNotice('抽帧间隔需在 0.25 至 600 秒之间。');
      return;
    }
    if (!Number.isFinite(limitSetting) || limitSetting < 1 || limitSetting > 200) {
      setNotice('每个视频最多抽取 1 至 200 帧。');
      return;
    }
    if (!Number.isFinite(dedupe) || dedupe < 0 || dedupe > 0.25) {
      setNotice('去重阈值需在 0% 至 25% 之间。');
      return;
    }
    const candidates = videoItems.filter(
      (item) => item.status === 'queued' || item.status === 'error',
    );
    if (!candidates.length) return;
    runningRef.current = true;
    setBusy('videos');
    setNotice(null);
    cancelRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    let latest = projectRef.current;
    let totalUploaded = 0;
    let totalSkipped = 0;
    let stopped = false;

    for (let index = 0; index < candidates.length; index += 1) {
      const item = candidates[index];
      if (cancelRef.current) {
        stopped = true;
        break;
      }
      const remaining = MAX_PROJECT_IMAGES - latest.images.length;
      if (remaining <= 0) {
        setNotice('项目已达到 2000 张图片上限，剩余视频未抽取。');
        break;
      }
      if (!item.previewUrl) {
        patchVideo(item.id, { status: 'error', error: '预览地址已释放，请重新添加视频' });
        continue;
      }
      const frameLimit = Math.min(limitSetting, remaining);
      const group = makeGroup();
      const baseName = videoBaseName(item.name);
      let uploadedForVideo = 0;
      let skippedForVideo = 0;
      patchVideo(item.id, { status: 'running', error: undefined });
      setVideoProgress({
        fileIndex: index + 1,
        fileCount: candidates.length,
        name: item.name,
        time: 0,
        duration: item.duration ?? 0,
        accepted: 0,
        skipped: 0,
        uploaded: 0,
        percent: 0,
        message: '正在读取视频…',
      });
      try {
        const result = await sampleVideoToJpeg({
          url: item.previewUrl,
          interval,
          maxFrames: frameLimit,
          dedupeThreshold: dedupe,
          signal: controller.signal,
          onProgress: (progress: VideoSamplingProgress) => {
            setVideoProgress({
              fileIndex: index + 1,
              fileCount: candidates.length,
              name: item.name,
              time: progress.time,
              duration: progress.duration,
              accepted: progress.accepted,
              skipped: progress.skipped,
              uploaded: uploadedForVideo,
              percent:
                progress.duration > 0
                  ? Math.min(99, Math.round((progress.time / progress.duration) * 100))
                  : 0,
              message:
                progress.phase === 'uploading'
                  ? `正在上传第 ${progress.accepted} 帧`
                  : progress.phase === 'skipped'
                    ? '画面近似，已跳过'
                    : progress.phase === 'capturing'
                      ? '正在截取画面'
                      : '正在定位视频帧',
            });
          },
          onFrame: async (frame) => {
            if (cancelRef.current) throw new DOMException('已取消', 'AbortError');
            const frameName = `${baseName}-${String(frame.index).padStart(3, '0')}.jpg`;
            try {
              const response = await visionApi.addImage(
                latest.id,
                latest.revision,
                frame.blob,
                frameName,
                group,
              );
              latest = {
                ...latest,
                revision: response.revision,
                images: [...latest.images, response.image],
              };
              projectRef.current = latest;
              onProject(latest);
              onImported(response.image.id);
              uploadedForVideo += 1;
              totalUploaded += 1;
              setVideoProgress((progress) =>
                progress
                  ? {
                      ...progress,
                      uploaded: uploadedForVideo,
                      message: `已导入第 ${uploadedForVideo} 帧`,
                    }
                  : progress,
              );
            } catch (error) {
              if (isDuplicateImageError(error)) return;
              throw error;
            }
          },
        });
        skippedForVideo = result.skipped;
        totalSkipped += skippedForVideo;
        if (result.cancelled) {
          stopped = true;
          patchVideo(item.id, {
            status: uploadedForVideo > 0 ? 'done' : 'queued',
            error:
              uploadedForVideo > 0 ? `已停止，已导入 ${uploadedForVideo} 帧` : undefined,
          });
          break;
        }
        revokePreview(item.previewUrl);
        patchVideo(item.id, {
          status: 'done',
          previewUrl: '',
          file: null,
          error:
            uploadedForVideo > 0
              ? `已导入 ${uploadedForVideo} 帧，跳过 ${skippedForVideo} 帧近似画面`
              : '未找到可导入的新画面',
        });
        setVideoProgress((progress) =>
          progress ? { ...progress, percent: 100, message: '当前视频抽取完成' } : progress,
        );
        if (activeVideoId === item.id) {
          const next = candidates.slice(index + 1).find((candidate) => candidate.previewUrl);
          setActiveVideoId(next?.id ?? null);
        }
      } catch (error) {
        if (isAbortError(error)) {
          stopped = true;
          patchVideo(item.id, {
            status: uploadedForVideo > 0 ? 'done' : 'queued',
            error:
              uploadedForVideo > 0 ? `已停止，已导入 ${uploadedForVideo} 帧` : undefined,
          });
          break;
        }
        patchVideo(item.id, {
          status: uploadedForVideo > 0 ? 'done' : 'error',
          error: `${uploadedForVideo > 0 ? `已导入 ${uploadedForVideo} 帧；` : ''}${errorMessage(error)}`,
        });
        if (isStaleConflict(error)) {
          setNotice('项目版本已更新，已停止后续抽帧。请重新载入项目后继续。');
          break;
        }
      }
    }

    runningRef.current = false;
    setBusy(null);
    abortRef.current = null;
    setVideoProgress((progress) =>
      progress
        ? {
            ...progress,
            percent: stopped ? progress.percent : 100,
            uploaded: totalUploaded,
            message: stopped
              ? `已停止。本次共导入 ${totalUploaded} 帧，跳过 ${totalSkipped} 帧近似画面。`
              : `抽取完成。本次共导入 ${totalUploaded} 帧，跳过 ${totalSkipped} 帧近似画面。`,
          }
        : progress,
    );
  }

  return {
    videoItems,
    activeVideoId,
    videoProgress,
    intervalSeconds,
    maxFrames,
    dedupePercent,
    setIntervalSeconds,
    setMaxFrames,
    setDedupePercent,
    setActiveVideoId,
    patchVideo,
    addVideos,
    removeVideo,
    importVideos,
  };
}
