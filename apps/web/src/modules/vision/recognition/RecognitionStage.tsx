import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Camera, Image as ImageIcon, LoaderCircle, MonitorUp, Video } from 'lucide-react';
import type { Observation, Project } from '../types';
import type { CombatFrame } from '../factory/combat';
import type { Aim } from '../factory/calibration';
import { labelEdges, overlayStyle, roiFromDrag, type NormalizedRoi, type RecognitionSource } from './logic';

const CLASS_COLORS = [
  '#397ce0',
  '#eaa13e',
  '#129881',
  '#d75a4a',
  '#8358d6',
  '#0887a8',
  '#c47b17',
  '#c23b7a',
];

interface RecognitionStageProps {
  project: Project;
  combat?: CombatFrame | null;
  aim?: Aim | null;
  source: RecognitionSource;
  imageUrl: string | null;
  imageLoading: boolean;
  imageError: string;
  imageLabel: string;
  videoUrl: string | null;
  videoLabel: string;
  videoReady: boolean;
  videoError: string;
  captureActive: boolean;
  synchronized: boolean;
  previewRef: RefObject<HTMLCanvasElement | null>;
  frameId: number;
  dimensions: { width: number; height: number } | null;
  observation: Observation | null;
  roi: NormalizedRoi | null;
  roiVisible: boolean;
  roiEditing: boolean;
  onRoiChange: (roi: NormalizedRoi) => void;
  onRoiEditingChange: (editing: boolean) => void;
  videoRef: RefObject<HTMLVideoElement | null>;
  onVideoMetadata: (width: number, height: number) => void;
  onVideoError: (message: string) => void;
  onVideoEnded: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function colorForClass(classId: number): string {
  if (!Number.isInteger(classId) || classId < 0) return CLASS_COLORS[CLASS_COLORS.length - 1];
  return CLASS_COLORS[classId % CLASS_COLORS.length];
}

export function RecognitionStage({
  project,
  combat,
  aim,
  source,
  imageUrl,
  imageLoading,
  imageError,
  imageLabel,
  videoUrl,
  videoLabel,
  videoReady,
  videoError,
  captureActive,
  synchronized,
  previewRef,
  frameId,
  dimensions,
  observation,
  roi,
  roiVisible,
  roiEditing,
  onRoiChange,
  onRoiEditingChange,
  videoRef,
  onVideoMetadata,
  onVideoError,
  onVideoEnded,
}: RecognitionStageProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftRoi, setDraftRoi] = useState<NormalizedRoi | null>(null);
  const [loadedImageUrl, setLoadedImageUrl] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState<{ url: string; message: string } | null>(null);
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window === 'undefined' ? 900 : window.innerHeight,
  );
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  );
  const [stageWidth, setStageWidth] = useState(0);

  useEffect(() => {
    const onResize = () => {
      setViewportHeight(window.innerHeight);
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const update = () => setStageWidth(stage.clientWidth);
    update();
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(stage);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  useEffect(() => {
    if (roiEditing) return;
    setDragStart(null);
    setDraftRoi(null);
  }, [roiEditing]);

  const ratio =
    dimensions && dimensions.width > 0 && dimensions.height > 0
      ? dimensions.width / dimensions.height
      : 16 / 9;
  const stagePadding = viewportWidth < 640 ? 16 : 24;
  const maxFrameHeight = Math.max(
    60,
    Math.min(viewportHeight * 0.5 - stagePadding - 2, 720),
  );
  const frameMaxWidth = Math.max(200, Math.round(maxFrameHeight * ratio));
  const availableWidth = Math.max(
    1,
    stageWidth - stagePadding,
  );
  let frameWidth = stageWidth > 0 ? availableWidth : 0;
  let frameHeight = frameWidth > 0 ? frameWidth / ratio : 0;
  if (frameHeight > maxFrameHeight) {
    frameHeight = maxFrameHeight;
    frameWidth = frameHeight * ratio;
  }
  const frameStyle =
    frameWidth > 0
      ? { width: `${Math.round(frameWidth)}px`, height: `${Math.round(frameHeight)}px` }
      : {
          aspectRatio: `${dimensions?.width || 16} / ${dimensions?.height || 9}`,
          width: '100%',
          maxWidth: `${frameMaxWidth}px`,
        };

  const blocked = Boolean(observation?.blocked);
  const visibleObservations = observation && !blocked && (source === 'sample' || synchronized)
    ? observation : null;
  const labelPositions = useMemo(
    () => labelEdges(visibleObservations?.detections ?? [], frameWidth, frameHeight),
    [visibleObservations?.detections, frameWidth, frameHeight],
  );
  const shownRoi = draftRoi ?? (roiVisible ? roi : null);
  const imageLoaded = Boolean(imageUrl) && loadedImageUrl === imageUrl;
  const imageDecodeError = decodeError && decodeError.url === imageUrl ? decodeError.message : '';
  const sampleFailure = imageError || imageDecodeError;
  const sampleDecoding =
    source === 'sample' && Boolean(imageUrl) && !imageLoaded && !sampleFailure;
  const hasVisual =
    (source === 'sample' && Boolean(imageUrl) && imageLoaded && !sampleFailure) ||
    (source === 'video' && Boolean(videoUrl)) ||
    (source === 'display' && captureActive);

  function pointOnFrame(event: ReactPointerEvent<HTMLDivElement>) {
    const element = overlayRef.current;
    if (!element) return { x: 0, y: 0 };
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1),
    };
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!roiEditing) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointOnFrame(event);
    setDragStart(point);
    setDraftRoi(null);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!roiEditing || !dragStart) return;
    setDraftRoi(roiFromDrag(dragStart, pointOnFrame(event)));
  }

  function finishDrag(event: ReactPointerEvent<HTMLDivElement>, commit: boolean) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!dragStart) return;
    if (commit) {
      const next = roiFromDrag(dragStart, pointOnFrame(event));
      if (next) {
        onRoiChange(next);
        onRoiEditingChange(false);
      }
    }
    setDragStart(null);
    setDraftRoi(null);
  }

  const helper = useMemo(() => {
    if (source === 'sample') {
      return {
        icon: <ImageIcon size={25} aria-hidden="true" />,
        title: imageLabel || '选择项目样本',
        detail: imageLoading
          ? '正在读取项目图片…'
          : sampleFailure ||
            (imageUrl ? '正在显示样本预览…' : '选择已导入的样本以静态识别。'),
      };
    }
    if (source === 'video') {
      return {
        icon: <Video size={25} aria-hidden="true" />,
        title: videoLabel || '选择本机视频',
        detail: videoError
          ? videoError
          : videoUrl
            ? videoReady
              ? ''
              : '正在读取视频元数据…'
            : '选择本机录像后回放抽帧；仅在本机处理。',
      };
    }
    return {
      icon: <MonitorUp size={25} aria-hidden="true" />,
      title: captureActive ? '正在接收授权的本机窗口' : '尚未开始窗口共享',
      detail: captureActive
        ? ''
        : '需要在下方勾选授权确认，并由你点击“开始窗口共享”后才会请求画面。',
    };
  }, [
    captureActive,
    imageError,
    imageLabel,
    imageLoading,
    imageUrl,
    sampleDecoding,
    sampleFailure,
    source,
    videoError,
    videoLabel,
    videoReady,
    videoUrl,
  ]);

  const showHelper =
    !hasVisual ||
    imageLoading ||
    Boolean(sampleFailure) ||
    sampleDecoding ||
    (source === 'video' && Boolean(videoUrl) && !videoReady && !videoError);

  return (
    <div ref={stageRef} className="vr-stage" aria-label="识别画面与叠加结果">
      <div className="vr-frame" style={frameStyle}>
        {source === 'sample' && imageUrl && (
          <img
            className="vr-media"
            src={imageUrl}
            alt={imageLabel || '项目样本预览'}
            draggable={false}
            onLoad={() => {
              if (imageUrl) setLoadedImageUrl(imageUrl);
            }}
            onError={() => {
              if (imageUrl) {
                setDecodeError({
                  url: imageUrl,
                  message: '浏览器无法显示当前图片；请重新选择或检查图片文件。',
                });
              }
            }}
          />
        )}

        {source === 'video' && videoUrl && (
          <video
            key={`video-${videoUrl}`}
            ref={videoRef}
            className="vr-media"
            src={videoUrl}
            controls={!synchronized}
            playsInline
            preload="metadata"
            onLoadedMetadata={(event) => {
              const video = event.currentTarget;
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                onVideoMetadata(video.videoWidth, video.videoHeight);
              }
            }}
            onError={() => onVideoError('浏览器无法解码此视频，请改用 MP4/WebM 或项目样本。')}
            onEnded={onVideoEnded}
          />
        )}

        {source === 'display' && (
          <video
            key="display-stream"
            ref={videoRef}
            className="vr-media"
            muted
            playsInline
            aria-label="本机授权窗口共享预览"
          />
        )}

        {source !== 'sample' && (
          <canvas
            ref={previewRef}
            className="vr-media vr-accepted-frame"
            hidden={!visibleObservations}
            aria-label={`第 ${frameId} 帧的识别画面`}
          />
        )}

        {showHelper && (
          <div className="vr-stage-empty" role={sampleFailure || videoError ? 'alert' : 'status'}>
            {imageLoading || sampleDecoding ? (
              <LoaderCircle size={25} className="vr-spin" aria-hidden="true" />
            ) : (
              helper.icon
            )}
            <strong>{helper.title}</strong>
            {helper.detail && <p>{helper.detail}</p>}
            {source === 'display' && captureActive && (
              <span className="vr-capture-badge">
                <Camera size={13} aria-hidden="true" />
                等待首帧
              </span>
            )}
          </div>
        )}

        <div
          ref={overlayRef}
          data-frame={visibleObservations ? frameId : undefined}
          className={`vr-overlay ${roiEditing ? 'is-roi-editing' : ''}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishDrag(event, true)}
          onPointerCancel={(event) => finishDrag(event, false)}
          aria-hidden={!roiEditing}
        >
          {visibleObservations?.detections.map((detection, index) => {
            const track = combat?.tracks.find((item) => item.box === detection && item.state === 'visible');
            const selected = !!track && track.id === combat?.target?.id;
            const facing = combat?.player === detection && combat.facing.source === 'model' ? combat.facing.side : null;
            const prefix = track ? (selected ? '锁定 ' : '') + '#' + track.id + ' ' :
              facing === 'left' ? '← ' : facing === 'right' ? '→ ' : '';
            const label = prefix + (project.classes[detection.classId] ?? `类别 ${detection.classId}`);
            const color = colorForClass(detection.classId);
            return (
              <div
                key={`det-${index}`}
                className={`vr-box is-detection${selected ? ' is-locked' : ''}`}
                style={{ ...overlayStyle(detection), borderColor: color }}
              >
                <span
                  className={`${labelPositions[index]}${detection.x > 0.5 ? ' align-right' : ''}`}
                  style={{ backgroundColor: color }}
                >
                  {label} {Math.round(clamp(detection.confidence, 0, 1) * 100)}%
                </span>
              </div>
            );
          })}

          {visibleObservations?.texts.map((item, index) => (
            <div
              key={`ocr-${index}`}
              className="vr-box is-ocr"
              style={overlayStyle(item)}
              title={item.text}
            >
              <span>
                {item.text} · {Math.round(clamp(item.confidence, 0, 1) * 100)}%
              </span>
            </div>
          ))}

          {visibleObservations && aim && !roiEditing && (
            <i className="vf-crosshair" style={{ left: aim.center.x * 100 + '%', top: aim.center.y * 100 + '%' }} />
          )}
          {shownRoi && (
            <div
              className={`vr-roi ${roiEditing ? 'is-draft' : ''}`}
              style={overlayStyle(shownRoi)}
              aria-label="OCR 选区"
            >
              <span>OCR 选区</span>
            </div>
          )}
        </div>

        {blocked && (
          <div className="vr-blocked-veil" role="alert">
            <strong>已暂停 · 需要人工接管</strong>
            <span>检测到验证或安全挑战；不会回答或绕过，请处理后手动重新开始。</span>
          </div>
        )}

        {source === 'display' && captureActive && (
          <div className="vr-capture-tag">
            <span aria-hidden="true" />
            本机共享捕获
          </div>
        )}
      </div>
    </div>
  );
}
