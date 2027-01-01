import { useEffect, useMemo, useRef, useState } from 'react';
import { visionApi } from '../api';
import type { Sample } from '../types';
import { videoGroupForFile, type RecognitionSource } from './logic';

interface RecognitionMediaOptions {
  projectId: string;
  images: Sample[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  beforeChange: (message?: string) => void;
}

function errorText(reason: unknown, fallback: string): string {
  if (
    reason &&
    typeof reason === 'object' &&
    'message' in reason &&
    typeof reason.message === 'string' &&
    reason.message.trim()
  ) {
    return reason.message;
  }
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

function isAbortError(reason: unknown): boolean {
  return (
    (reason instanceof Error && reason.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      reason instanceof DOMException &&
      reason.name === 'AbortError')
  );
}

function isVideoFile(file: File): boolean {
  if (file.type.startsWith('video/')) return true;
  return /\.(mp4|webm|m4v|mov|ogv|ogg)$/i.test(file.name);
}

export function useRecognitionMedia({
  projectId,
  images,
  selectedId,
  onSelect,
  beforeChange,
}: RecognitionMediaOptions) {
  const [source, setSourceState] = useState<RecognitionSource>('sample');
  const [sampleId, setSampleId] = useState(
    () => selectedId ?? images[0]?.id ?? '',
  );
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [imageError, setImageError] = useState('');

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoName, setVideoName] = useState('');
  const [videoGroup, setVideoGroup] = useState('');
  const [videoDims, setVideoDims] = useState<{ width: number; height: number } | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [videoError, setVideoError] = useState('');

  const mountedRef = useRef(true);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const beforeChangeRef = useRef(beforeChange);
  beforeChangeRef.current = beforeChange;
  const imageUrlRef = useRef<string | null>(null);
  const videoUrlRef = useRef<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const selectedSample = useMemo(
    () => images.find((sample) => sample.id === sampleId) ?? null,
    [images, sampleId],
  );

  useEffect(() => {
    if (!selectedId || selectedId === sampleId) return;
    if (source === 'sample') {
      beforeChangeRef.current('已切换识别样本，请重新识别。');
    }
    setSampleId(selectedId);
    // selectedId is owned by VisionPage and may change while another source is active.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    if (!sampleId && images.length > 0) {
      setSampleId(images[0].id);
      return;
    }
    if (sampleId && !images.some((sample) => sample.id === sampleId)) {
      if (source === 'sample') {
        beforeChangeRef.current('当前样本已不存在，请重新选择。');
      }
      setSampleId(images[0]?.id ?? '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [images, sampleId]);

  useEffect(() => {
    if (imageUrlRef.current) {
      URL.revokeObjectURL(imageUrlRef.current);
      imageUrlRef.current = null;
    }
    setImageUrl(null);
    setImageError('');
    if (
      source !== 'sample' ||
      !sampleId ||
      !imagesRef.current.some((sample) => sample.id === sampleId)
    ) {
      setImageLoading(false);
      return;
    }
    const controller = new AbortController();
    setImageLoading(true);
    visionApi
      .image(projectId, sampleId, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        const url = URL.createObjectURL(blob);
        imageUrlRef.current = url;
        setImageUrl(url);
      })
      .catch((reason) => {
        if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
        setImageError(errorText(reason, '无法读取项目图片'));
      })
      .finally(() => {
        if (mountedRef.current && !controller.signal.aborted) setImageLoading(false);
      });
    return () => controller.abort();
  }, [source, sampleId, projectId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
        videoUrlRef.current = null;
      }
    };
  }, []);

  function selectSource(next: RecognitionSource) {
    if (next === source) return;
    beforeChangeRef.current('');
    if (source === 'video' && next !== 'video') setVideoReady(false);
    setSourceState(next);
  }

  function selectSample(nextId: string) {
    if (!nextId || nextId === sampleId) return;
    beforeChangeRef.current('');
    setSampleId(nextId);
    onSelect(nextId);
  }

  function selectVideoFile(file: File): boolean {
    beforeChangeRef.current('');
    if (!isVideoFile(file)) {
      setVideoError('请选择本机视频文件（建议 MP4 / WebM）。');
      return false;
    }
    if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
    const url = URL.createObjectURL(file);
    videoUrlRef.current = url;
    setVideoUrl(url);
    setVideoName(file.name);
    setVideoGroup(videoGroupForFile(file));
    setVideoDims(null);
    setVideoReady(false);
    setVideoError('');
    setSourceState('video');
    return true;
  }

  function markVideoMetadata(width: number, height: number) {
    setVideoDims({ width, height });
    setVideoReady(true);
    setVideoError('');
  }

  function markVideoError(message: string) {
    setVideoError(message);
    setVideoReady(false);
  }

  return {
    source,
    sampleId,
    selectedSample,
    imageUrl,
    imageLoading,
    imageError,
    videoUrl,
    videoName,
    videoGroup,
    videoDims,
    videoReady,
    videoError,
    videoRef,
    selectSource,
    selectSample,
    selectVideoFile,
    markVideoMetadata,
    markVideoError,
  };
}
