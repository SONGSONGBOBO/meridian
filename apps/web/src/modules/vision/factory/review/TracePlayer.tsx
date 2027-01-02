import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import type { Recording, RecordedFrame } from './journal.ts';
import type { Detection } from '../../types';
import { diagnose, type Comparison } from './regression.ts';
import { RUN_MS } from '../run.ts';

const eventNames = { start: '授权', command: '发送', ack: '应答', verified: '复核', transition: '跳转', end: '结束' };
const skillNames: Record<string, string> = { ready: '就绪', cooldown: '冷却', conflict: '冲突', disabled: '停用', missing: '未识别' };
const phaseNames = { watch: '观察', sending: '等待回执', verify: '复核中', holding: '保持中', ready: '就绪',
  connecting: '连接中', stopped: '已停止', complete: '完成' };

function RecordedImage({ frame, record, predicted }: { frame: RecordedFrame; record: Recording; predicted?: Detection[] }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!frame.image) return;
    const url = URL.createObjectURL(frame.image);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [frame.image]);
  const dims = record.dimensions;
  const ratio = dims ? dims.width / dims.height : 16 / 9;
  return <div className="vf-record-screen">
    <div className="vf-record-image" style={{ aspectRatio: ratio, width: 'min(100%, ' + ratio * 275 + 'px)' }}>
      {src && <img alt="本轮同帧画面" src={src} />}
      {(predicted ?? frame.boxes).map((box, i) => {
        const track = !predicted && frame.tracks?.find((t) => t.index === i);
        const selected = !!track && track.id === frame.target;
        const label = (track ? '#' + track.id + ' ' : '') + record.classes[box.classId] + ' ' + Math.round(box.confidence * 100) + '%';
        return <div key={i} title={label} className="vf-record-box" data-selected={selected} data-new={!!predicted}
          style={{ left: (box.x - box.w / 2) * 100 + '%', top: (box.y - box.h / 2) * 100 + '%',
            width: box.w * 100 + '%', height: box.h * 100 + '%' }}>
          <span style={{ [box.y - box.h / 2 > .1 ? 'bottom' : 'top']: '100%', [box.x > .5 ? 'right' : 'left']: 0 }}>{label}</span>
        </div>;
      })}
    </div>
    {!frame.image && <span className="vf-no-image">仅检测框 · 无原图</span>}
  </div>;
}

function facts(frame: RecordedFrame) {
  const [side, source] = frame.facing?.split('/') ?? [];
  return [
    frame.target && ('目标 #' + frame.target + (frame.targetState === 'visible' ? '' : ' 暂失')),
    side && ((side === 'left' ? '朝左' : side === 'right' ? '朝右' : '朝向未知') +
      (source === 'motion' ? '（位移推测）' : source === 'model' ? '（模型）' : '')),
    frame.pixel && ('落点 (' + frame.pixel.x + ', ' + frame.pixel.y + ')'),
    ...frame.skills?.map((item) => {
      const [key, status] = item.split('/');
      return key.replace(/^(Key|Digit)/, '') + ' ' + skillNames[status];
    }) ?? [],
  ].filter(Boolean).join(' · ');
}

export function TracePlayer({ record, cursor, seek, comparison }: {
  record: Recording; cursor: number; seek: (n: number) => void; comparison?: Comparison;
}) {
  const frames = record.frames;
  const current = frames[cursor];
  const [playing, play] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [alternate, showAlternate] = useState(false);
  const rerun = comparison?.decisions?.[current?.id];
  const predicted = comparison?.predictions?.get(current?.id);
  const diagnostic = diagnose(record);
  const last = frames.length - 1;
  useEffect(() => {
    if (!playing) return;
    if (cursor >= last) { play(false); return; }
    const delay = Math.max(16, (frames[cursor + 1].received - current.received) / speed);
    const timer = window.setTimeout(() => seek(cursor + 1), delay);
    return () => window.clearTimeout(timer);
  }, [playing, speed, cursor, current, frames, last, seek]);
  function jump(index: number) {
    play(false);
    seek(Math.min(last, Math.max(0, index)));
  }
  const reason = record.outcome === 'complete' ? '完成' : '停止';
  return <>
    <div className="vf-record-summary">
      <strong>{reason} · {record.reason}</strong>
      <span>{(record.duration / 1000).toFixed(2)} 秒 · {frames.length} 帧 · 上限 {record.limit} 次 / {((record.durationMs ?? RUN_MS) / 1000)} 秒 ·
        尝试 {record.sent} · ACK {record.acknowledged} · 复核 {record.verified}</span>
      <span>项目版本 {record.revision} · {record.inference.modelId || '合成输入'} · 连续 {record.settings.stableFrames} 帧 · 最低置信度 {Math.round(record.settings.confidence * 100)}%</span>
    </div>
    {record.outcome !== 'complete' && <div className="vf-diagnosis">
      <strong>异常定位</strong><span>{diagnostic.reason}</span>
      {diagnostic.frame && <button type="button" className="vr-button" onClick={() =>
        jump(frames.findIndex((frame) => frame.id === diagnostic.frame))}>定位第 {diagnostic.frame} 帧</button>}
    </div>}
    <div className="vf-review-columns">
      <div>
        {current ? <>
          {predicted && <div className="vf-review-tools">
            <div className="vf-mode" role="group" aria-label="检测框来源">
              <button type="button" aria-pressed={!alternate} onClick={() => showAlternate(false)}>原检测框 · {current.boxes.length}</button>
              <button type="button" aria-pressed={alternate} onClick={() => showAlternate(true)}>重识别框 · {predicted.length}</button>
            </div>
          </div>}
          <RecordedImage record={record} frame={current} key={current.id} predicted={alternate ? predicted : undefined} />
          <div className="vf-timeline">
            <button type="button" className="vr-button" aria-label="上一记录帧" disabled={cursor === 0} onClick={() => jump(cursor - 1)}><ChevronLeft size={14} /></button>
            <button type="button" className="vr-button" aria-label={playing ? '暂停回放' : '播放记录'} onClick={() => {
              if (!playing && cursor === last) seek(0);
              play(!playing);
            }}>{playing ? <Pause size={14} /> : <Play size={14} />}</button>
            <button type="button" className="vr-button" aria-label="下一记录帧" disabled={cursor === last} onClick={() => jump(cursor + 1)}><ChevronRight size={14} /></button>
            <input type="range" aria-label="记录时间线" min={0} max={last} value={cursor} onChange={(e) => jump(Number(e.target.value))} />
            <select aria-label="回放速度" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {[.5, 1, 2, 4].map((n) => <option key={n} value={n}>{n}×</option>)}
            </select>
          </div>
          <p><strong>第 {current.id} 帧</strong> · +{current.received} ms · {current.backend || '检测'} {current.latency} ms · {current.boxes.length} 个框</p>
          <p>原记录 · {record.flow?.nodes[current.index]?.title ?? '单步'} · {phaseNames[current.phase]} · {current.reason}</p>
          <p>{facts(current)}</p>
          {comparison?.differences?.includes(current.id) && <p className="vf-error">
            重算轨迹不同 · {rerun ? '步骤 ' + (rerun.index + 1) + ' · ' + rerun.reason : '未运行到本帧'}
          </p>}
        </> : <p>本轮在收到首个有效帧前停止。</p>}
      </div>
      <ol className="vf-events" aria-label="运行事件">
        {record.events.map((item, i) => {
          const at = frames.findIndex((f) => f.id === item.frame);
          return <li key={i}>
            <button type="button" disabled={at < 0} aria-current={cursor === at ? 'step' : undefined}
              onClick={() => jump(at)}>
              <strong>{eventNames[item.kind]}</strong>
              <span>+{item.at} ms · 步骤 {item.index + 1}{at >= 0 && ' · 第 ' + item.frame + ' 帧'}
                {item.sequence && ' · ACK #' + item.sequence + ' / ' + item.latency + ' ms'}
                {item.commandFrame && ' · 触发帧 ' + item.commandFrame}</span>
              <span>{item.detail}</span>
            </button>
          </li>;
        })}
      </ol>
    </div>
  </>;
}
