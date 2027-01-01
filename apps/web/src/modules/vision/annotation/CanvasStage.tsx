import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Image as ImageIcon, RefreshCw } from 'lucide-react';
import { visionApi } from '../api';
import type { Box, Sample } from '../types';
import {
  boxFromDrag,
  boxRect,
  clamp,
  clampPan,
  classColor,
  fitSize,
  moveBox,
  resizeBox,
  type CanvasTool,
  type ResizeHandle,
} from './model';

const HANDLES: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

interface CanvasStageProps {
  projectId: string;
  sample: Sample;
  boxes: Box[];
  classes: string[];
  selectedIndex: number | null;
  tool: CanvasTool;
  activeClassId: number;
  onSelectBox: (index: number | null) => void;
  onLiveBoxes: (boxes: Box[]) => void;
  onCommitInteraction: (before: Box[]) => void;
  onAddBox: (box: Box) => void;
}

interface StageSize {
  width: number;
  height: number;
}

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

type Interaction =
  | {
      type: 'move' | 'resize';
      pointerId: number;
      index: number;
      handle?: ResizeHandle;
      startClientX: number;
      startClientY: number;
      rectWidth: number;
      rectHeight: number;
      before: Box[];
      original: Box;
      moved: boolean;
    }
  | {
      type: 'draw';
      pointerId: number;
      start: { x: number; y: number };
      current: { x: number; y: number };
    };

interface PanInteraction {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startX: number;
  startY: number;
}

function pointerPoint(event: ReactPointerEvent<HTMLElement>, rect: DOMRect) {
  return {
    x: clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
    y: clamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1),
  };
}

export function CanvasStage({
  projectId,
  sample,
  boxes,
  classes,
  selectedIndex,
  tool,
  activeClassId,
  onSelectBox,
  onLiveBoxes,
  onCommitInteraction,
  onAddBox,
}: CanvasStageProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<StageSize>({ width: 0, height: 0 });
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [view, setView] = useState<ViewState>({ scale: 1, x: 0, y: 0 });
  const [drawing, setDrawing] = useState<{
    start: { x: number; y: number };
    current: { x: number; y: number };
  } | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const interactionRef = useRef<Interaction | null>(null);
  const panRef = useRef<PanInteraction | null>(null);
  const effectiveTool: CanvasTool = spaceHeld ? 'hand' : tool;

  const fit = useMemo(
    () => fitSize(stageSize.width, stageSize.height, sample.width, sample.height, 26),
    [sample.width, sample.height, stageSize.width, stageSize.height],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const update = () => {
      setStageSize({
        width: Math.max(1, stage.clientWidth),
        height: Math.max(1, stage.clientHeight),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setImageUrl(null);
    setImageError(false);
    visionApi
      .image(projectId, sample.id, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setImageError(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [projectId, sample.id, reloadKey]);

  useEffect(() => {
    setView({ scale: 1, x: 0, y: 0 });
    setDrawing(null);
    interactionRef.current = null;
    panRef.current = null;
    onSelectBox(null);
  }, [sample.id, onSelectBox]);

  useEffect(() => {
    setView((previous) => {
      if (!stageSize.width || !stageSize.height || !fit.width || !fit.height) return previous;
      const pan = clampPan(
        previous.x,
        previous.y,
        previous.scale,
        fit.width,
        fit.height,
        stageSize.width,
        stageSize.height,
      );
      return pan.x === previous.x && pan.y === previous.y ? previous : { ...previous, ...pan };
    });
  }, [fit.width, fit.height, stageSize.width, stageSize.height]);

  useEffect(() => {
    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      return (
        target.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
      );
    };
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !isEditable(event.target) && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        setSpaceHeld(true);
      }
      if (event.key === 'Escape' && interactionRef.current) {
        const interaction = interactionRef.current;
        if (interaction.type === 'draw') {
          setDrawing(null);
        } else {
          onLiveBoxes(interaction.before);
        }
        interactionRef.current = null;
      }
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };
    const blur = () => setSpaceHeld(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [onLiveBoxes]);

  const applyZoom = useCallback(
    (nextScale: number) => {
      setView((previous) => {
        const scale = clamp(nextScale, 0.25, 8);
        const pan = clampPan(
          previous.x,
          previous.y,
          scale,
          fit.width,
          fit.height,
          stageSize.width,
          stageSize.height,
        );
        return { scale, ...pan };
      });
    },
    [fit.width, fit.height, stageSize.width, stageSize.height],
  );

  function beginBoxInteraction(
    event: ReactPointerEvent<HTMLElement>,
    index: number,
    handle?: ResizeHandle,
  ) {
    if (effectiveTool !== 'select') return;
    event.stopPropagation();
    event.preventDefault();
    const layer = layerRef.current;
    if (!layer) return;
    const rect = layer.getBoundingClientRect();
    const before = boxes.map((box) => ({ ...box }));
    const original = before[index];
    if (!original) return;
    onSelectBox(index);
    interactionRef.current = {
      type: handle ? 'resize' : 'move',
      pointerId: event.pointerId,
      index,
      handle,
      startClientX: event.clientX,
      startClientY: event.clientY,
      rectWidth: Math.max(1, rect.width),
      rectHeight: Math.max(1, rect.height),
      before,
      original,
      moved: false,
    };
    layer.setPointerCapture(event.pointerId);
  }

  function onLayerPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (effectiveTool === 'hand') return;
    const layer = layerRef.current;
    if (!layer) return;
    if (effectiveTool === 'select') {
      onSelectBox(null);
      return;
    }
    event.preventDefault();
    const point = pointerPoint(event, layer.getBoundingClientRect());
    interactionRef.current = {
      type: 'draw',
      pointerId: event.pointerId,
      start: point,
      current: point,
    };
    setDrawing({ start: point, current: point });
    layer.setPointerCapture(event.pointerId);
  }

  function onLayerPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const layer = layerRef.current;
    if (!layer) return;
    const rect = layer.getBoundingClientRect();
    const point = pointerPoint(event, rect);
    layer.style.setProperty('--vision-cross-x', `${point.x * 100}%`);
    layer.style.setProperty('--vision-cross-y', `${point.y * 100}%`);
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    if (interaction.type === 'draw') {
      interaction.current = point;
      setDrawing({ start: interaction.start, current: point });
      return;
    }
    const dx = (event.clientX - interaction.startClientX) / interaction.rectWidth;
    const dy = (event.clientY - interaction.startClientY) / interaction.rectHeight;
    if (!interaction.moved && Math.abs(dx) + Math.abs(dy) < 0.0005) return;
    interaction.moved = true;
    const next = interaction.before.map((box) => ({ ...box }));
    next[interaction.index] = interaction.handle
      ? resizeBox(interaction.original, interaction.handle, dx, dy)
      : moveBox(interaction.original, dx, dy);
    onLiveBoxes(next);
  }

  function finishPointer(event: ReactPointerEvent<HTMLDivElement>) {
    const layer = layerRef.current;
    if (layer?.hasPointerCapture(event.pointerId)) layer.releasePointerCapture(event.pointerId);
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    interactionRef.current = null;
    if (interaction.type === 'draw') {
      const box = boxFromDrag(interaction.start, interaction.current, activeClassId);
      setDrawing(null);
      if (box) onAddBox(box);
      return;
    }
    if (interaction.moved) onCommitInteraction(interaction.before);
  }

  function cancelPointer(event: ReactPointerEvent<HTMLDivElement>) {
    const layer = layerRef.current;
    if (layer?.hasPointerCapture(event.pointerId)) layer.releasePointerCapture(event.pointerId);
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    interactionRef.current = null;
    if (interaction.type === 'draw') setDrawing(null);
    else onLiveBoxes(interaction.before);
  }

  function onStagePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (effectiveTool !== 'hand') return;
    event.preventDefault();
    const stage = stageRef.current;
    if (!stage) return;
    panRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: view.x,
      startY: view.y,
    };
    stage.setPointerCapture(event.pointerId);
  }

  function onStagePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const pan = panRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    const next = clampPan(
      pan.startX + event.clientX - pan.startClientX,
      pan.startY + event.clientY - pan.startClientY,
      view.scale,
      fit.width,
      fit.height,
      stageSize.width,
      stageSize.height,
    );
    setView((previous) => ({ ...previous, ...next }));
  }

  function finishPan(event: ReactPointerEvent<HTMLDivElement>) {
    const stage = stageRef.current;
    if (stage?.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
    if (panRef.current?.pointerId === event.pointerId) panRef.current = null;
  }

  function onStageWheel(event: React.WheelEvent<HTMLDivElement>) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.12 : 0.89;
    applyZoom(view.scale * factor);
  }

  const previewRect =
    drawing &&
    (() => {
      const left = Math.min(drawing.start.x, drawing.current.x);
      const top = Math.min(drawing.start.y, drawing.current.y);
      const width = Math.abs(drawing.current.x - drawing.start.x);
      const height = Math.abs(drawing.current.y - drawing.start.y);
      return { left, top, width, height };
    })();

  return (
    <div
      ref={stageRef}
      className={`vision-stage vision-stage--${effectiveTool}`}
      aria-label="标注画布"
      onPointerDown={onStagePointerDown}
      onPointerMove={onStagePointerMove}
      onPointerUp={finishPan}
      onPointerCancel={finishPan}
      onWheel={onStageWheel}
    >
      <div className="vision-stage-badges" aria-hidden="true">
        <span className="vision-stage-name" title={sample.name}>
          {sample.name}
        </span>
        <span className={`vision-status vision-status--${sample.reviewed ? 'confirmed' : 'pending'}`}>
          {sample.reviewed
            ? sample.boxes.length === 0
              ? '负样本'
              : '人工已确认'
            : '待审'}
        </span>
      </div>

      <div className="vision-stage-zoom" role="group" aria-label="画布缩放">
        <button type="button" aria-label="缩小画布" onClick={() => applyZoom(view.scale * 0.8)}>
          −
        </button>
        <button
          type="button"
          className="vision-zoom-value"
          aria-label="重置画布缩放与位置"
          onClick={() => setView({ scale: 1, x: 0, y: 0 })}
        >
          {Math.round(view.scale * 100)}%
        </button>
        <button type="button" aria-label="放大画布" onClick={() => applyZoom(view.scale * 1.25)}>
          +
        </button>
      </div>

      {imageError ? (
        <div className="vision-stage-message" role="alert">
          <ImageIcon size={30} aria-hidden="true" />
          <p>无法载入这张样本图片</p>
          <button
            type="button"
            className="vision-secondary-button"
            onClick={() => setReloadKey((value) => value + 1)}
          >
            <RefreshCw size={14} />
            重试
          </button>
        </div>
      ) : !imageUrl ? (
        <div className="vision-stage-message" role="status">
          <span className="vision-spinner" aria-hidden="true" />
          <p>正在载入样本…</p>
        </div>
      ) : (
        <div
          className="vision-world"
          style={{
            left: `calc(50% + ${view.x - fit.width / 2}px)`,
            top: `calc(50% + ${view.y - fit.height / 2}px)`,
            width: fit.width,
            height: fit.height,
            transform: `scale(${view.scale})`,
          }}
        >
          <img
            className="vision-stage-image"
            src={imageUrl}
            alt={sample.name}
            draggable={false}
          />
          <div
            ref={layerRef}
            className="vision-box-layer"
            data-tool={effectiveTool}
            onPointerDown={onLayerPointerDown}
            onPointerMove={onLayerPointerMove}
            onPointerUp={finishPointer}
            onPointerCancel={cancelPointer}
          >
            {boxes.map((box, index) => {
              const rect = boxRect(box);
              const selected = index === selectedIndex;
              const labelInside = rect.top < 0.055;
              const label = classes[box.classId] ?? `类别 ${box.classId}`;
              return (
                <div
                  key={index}
                  className={`vision-box${selected ? ' is-selected' : ''}`}
                  style={{
                    left: `${rect.left * 100}%`,
                    top: `${rect.top * 100}%`,
                    width: `${rect.width * 100}%`,
                    height: `${rect.height * 100}%`,
                    ['--vision-box-color' as string]: classColor(box.classId),
                  }}
                  role="presentation"
                  onPointerDown={(event) => beginBoxInteraction(event, index)}
                >
                  <span className={`vision-box-label${labelInside ? ' is-inside' : ''}`}>
                    {label}
                  </span>
                  {selected &&
                    effectiveTool === 'select' &&
                    HANDLES.map((handle) => (
                      <span
                        key={handle}
                        className={`vision-handle vision-handle--${handle}`}
                        onPointerDown={(event) => beginBoxInteraction(event, index, handle)}
                      />
                    ))}
                </div>
              );
            })}
            {previewRect && (
              <div
                className="vision-draw-preview"
                style={{
                  left: `${previewRect.left * 100}%`,
                  top: `${previewRect.top * 100}%`,
                  width: `${previewRect.width * 100}%`,
                  height: `${previewRect.height * 100}%`,
                  ['--vision-box-color' as string]: classColor(activeClassId),
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
