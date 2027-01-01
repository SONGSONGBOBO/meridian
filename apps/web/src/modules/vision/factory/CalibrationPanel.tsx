import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { Crosshair, MousePointer2 } from 'lucide-react';
import {
  calibrationError, fullCalibration, fullRect, matchesSize,
  type Aim, type Calibration, type Rect, type Size,
} from './calibration.ts';
import type { Input } from './run.ts';
import './pointing.css';

interface Props {
  value: Calibration | null;
  update: (value: Calibration | null) => void;
  input: Input;
  previewRef: RefObject<HTMLCanvasElement | null>;
  sampleUrl: string | null;
  aim?: Aim;
  disabled: boolean;
}

export function CalibrationPanel({ value, update, input, previewRef, sampleUrl, aim, disabled }: Props) {
  const [expanded, setExpanded] = useState(!value || !!calibrationError(value));
  const source = input.dimensions;
  const mismatch = value && source && !matchesSize(value.source, source);
  const error = value && calibrationError(value);
  return (
    <fieldset className="vf-calibration" disabled={disabled} aria-label="鼠标坐标标定">
      <div className="vf-point-head">
        <strong>鼠标定位</strong>
        <div className="vf-mode" role="group" aria-label="点击位置">
          <button type="button" aria-pressed={!value} onClick={() => update(null)}>
            <MousePointer2 size={13} />当前指针
          </button>
          <button type="button" aria-pressed={!!value} onClick={() => {
            if (!value) update(fullCalibration(source ?? { width: 1920, height: 1080 }));
            setExpanded(true);
          }}><Crosshair size={13} />识别框中心</button>
        </div>
        {!value ? <span>请预先放置目标机指针。</span> : <>
          <span>目标屏幕 {value.screen.width} × {value.screen.height}</span>
          {aim && <output>点击 ({aim.pixel.x}, {aim.pixel.y}) px</output>}
          <button type="button" className="vr-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起标定' : '编辑标定'}
          </button>
        </>}
      </div>
      {value && <>
        {(error || mismatch) && <p className="vf-error" role="alert">
          {error || '当前画面尺寸变化，请采用当前尺寸并重新核对标定。'}
        </p>}
        {expanded && <>
          <p className="vf-hint">
            将有效画面映射到目标机的窗口内容区。两边都可拖框或填写物理像素，原点在左上角。
            {source ? ' 当前采集 ' + source.width + ' × ' + source.height + '。' : ' 未采集画面，当前为示意图。'}
          </p>
          <div className="vf-maps">
            <MapEditor title="采集画面" area="有效区" size={value.source} rect={value.crop}
              point={aim?.center} disabled={disabled} onChange={(size, crop) => update({ ...value, source: size, crop })}>
              {!input.observation?.blocked && !mismatch && (sampleUrl
                ? <img alt="" draggable={false} src={sampleUrl} />
                : <Preview input={input} source={previewRef} />)}
            </MapEditor>
            <MapEditor title="目标屏幕" area="窗口内容区" size={value.screen} rect={value.region}
              point={aim && { x: aim.pixel.x / (value.screen.width - 1), y: aim.pixel.y / (value.screen.height - 1) }}
              disabled={disabled} onChange={(size, region) => update({ ...value, screen: size, region })} />
          </div>
          <div className="vf-controls">
            <button className="vr-button" type="button" disabled={!source}
              onClick={() => source && update({ ...value, source, crop: fullRect(source) })}>
              采用当前采集尺寸
            </button>
            <button className="vr-button" type="button" onClick={() =>
              update({ ...value, crop: fullRect(value.source), region: fullRect(value.screen) })}>
              两边恢复全幅
            </button>
          </div>
        </>}
        <p className="vf-hint">本项目的通用应用鼠标步骤共用此标定。设备须支持定位点击。移动窗口、缩放或切换屏幕后请重新核对。</p>
      </>}
    </fieldset>
  );
}

function Preview({ input, source }: { input: Input; source: Props['previewRef'] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    const image = source.current;
    if (!canvas) return;
    canvas.width = 0;
    if (!input.observation || !image?.width || !image.height || image.dataset.frame !== String(input.frameId)) return;
    canvas.width = Math.min(640, image.width);
    canvas.height = Math.round(canvas.width * image.height / image.width);
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  }, [input.observation, input.frameId, source]);
  return <canvas ref={ref} aria-hidden="true" />;
}

interface MapProps {
  title: string;
  area: string;
  size: Size;
  rect: Rect;
  point?: { x: number; y: number };
  disabled: boolean;
  onChange: (size: Size, rect: Rect) => void;
  children?: React.ReactNode;
}

function MapEditor({ title, area, size, rect, point, disabled, onChange, children }: MapProps) {
  const start = useRef<{ x: number; y: number; pointer: number } | null>(null);
  const [draft, setDraft] = useState<Rect | null>(null);
  const safe = size.width >= 16 && size.height >= 16 && size.width <= 32768 && size.height <= 32768;
  const shown = draft ?? rect;
  function position(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * size.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * size.height),
    };
  }
  function drag(e: PointerEvent<HTMLDivElement>, done: boolean) {
    const origin = start.current;
    if (!origin || e.pointerId !== origin.pointer || !safe || disabled) return;
    const { x, y } = position(e);
    const result = { x: Math.min(x, origin.x), y: Math.min(y, origin.y),
      width: Math.abs(x - origin.x), height: Math.abs(y - origin.y) };
    if (!done) return setDraft(result);
    start.current = null;
    setDraft(null);
    if (result.width >= 16 && result.height >= 16) onChange(size, result);
  }
  function field(label: string, n: number, set: (n: number) => void) {
    return <label className="vr-inline-field" key={label}>
      <span>{label}</span>
      <input type="number" min="0" max="32768" step="1" value={n}
        onChange={(event) => set(Number(event.target.value))} />
    </label>;
  }
  return (
    <div className="vf-map-editor">
      <div className="vf-screen-fields">
        {(['width', 'height'] as const).map((key) => field(title + (key === 'width' ? '宽' : '高'), size[key], (n) => {
          const next = { ...size, [key]: n };
          onChange(next, fullRect(next));
        }))}
      </div>
      <div className="vf-map-bound">
        <div className="vf-coordinates" aria-label={title + '标定图'}
          style={{ aspectRatio: safe ? size.width / size.height : 16 / 9,
            width: safe ? 'min(100%, ' + (170 * size.width / size.height) + 'px)' : '100%' }}
          onPointerDown={(event) => {
            if (disabled || !safe || event.button !== 0 || !event.isPrimary) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = { ...position(event), pointer: event.pointerId };
          }}
          onPointerMove={(e) => drag(e, false)} onPointerUp={(e) => drag(e, true)}
          onLostPointerCapture={() => { start.current = null; setDraft(null); }}>
          {children}
          {safe && <div className="vf-rect" style={{
            left: shown.x / size.width * 100 + '%', top: shown.y / size.height * 100 + '%',
            width: shown.width / size.width * 100 + '%', height: shown.height / size.height * 100 + '%',
          }} />}
          {point && !draft && <i className="vf-crosshair" style={{ left: point.x * 100 + '%', top: point.y * 100 + '%' }} />}
        </div>
      </div>
      <div className="vf-area-fields">
        {(['x', 'y', 'width', 'height'] as const).map((key, i) =>
          field(area + [' X', ' Y', '宽', '高'][i], shown[key], (n) => onChange(size, { ...rect, [key]: n })))}
      </div>
    </div>
  );
}
