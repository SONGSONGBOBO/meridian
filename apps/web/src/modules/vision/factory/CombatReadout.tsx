import { useState } from 'react';
import { ChevronLeft, ChevronRight, Crosshair } from 'lucide-react';
import { GAME_KEY_LABELS } from '../actions/protocol.ts';
import { facingText, type CombatFrame } from './combat.ts';
import type { DemoFrame } from './demo.ts';
import { statusText } from './skills.ts';
import { foot } from './tracking.ts';

export function CombatReadout({ combat, frameId }: { combat: CombatFrame; frameId: number }) {
  const { tracks, player, target, facing, skills } = combat;
  const visible = tracks.filter((t) => t.state === 'visible');
  const distance = player && target?.state === 'visible' && {
    x: Math.round(Math.abs(player.x - target.box.x) * 100),
    y: Math.round(Math.abs(foot(player) - foot(target.box)) * 100),
  };
  return (
    <div className="vf-readout" aria-label="目标跟踪与技能状态">
      <span>第 {frameId} 帧 · {visible.length} 个可见目标</span>
      <strong>
        <Crosshair size={14} />
        {target ? (target.state === 'visible' ? '锁定' : '暂失') + ' #' + target.id : '未锁定'}
      </strong>
      {distance && <span>横距 {distance.x}% · 脚底差 {distance.y}%</span>}
      <span>{facingText(facing)}</span>
      <div className="vf-readout-skills">
        {skills.filter(({ skill }) => skill.enabled).map(({ skill, state }) => (
          <span key={skill.action.key} data-state={state}>
            <kbd>{GAME_KEY_LABELS[skill.action.key]}</kbd>{skill.name} · {statusText[state]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** The trace contains only synthetic, normalized measurements. A dashed
 * outline is the last measured position, not a new enemy observation. */
export function TrackingReplay({ frames }: { frames: DemoFrame[] }) {
  const [index, setIndex] = useState(0);
  const { combat, frameId, detail } = frames[index];
  const { player, facing, tracks, target } = combat;
  return (
    <section className="vf-replay" aria-label="双目标合成回放">
      <div className="vf-replay-head">
        <strong>双目标交叉 · 合成演练</strong>
        <span>Q 冷却时，先向右转身，再用 E。虚线表示暂时无法确认的目标。</span>
      </div>
      <div className="vf-map" aria-hidden="true">
        {player && (
          <div className="vf-marker is-player" style={{ left: player.x * 100 + '%' }}>
            <span>自己</span>
            <b>{facing.side === 'left' ? '←' : '→'}</b>
          </div>
        )}
        {tracks.map((track) => (
          <div key={track.id} className="vf-marker" style={{ left: track.box.x * 100 + '%' }}
            data-lost={track.state !== 'visible'} data-selected={track.id === target?.id}>
            <span>#{track.id}</span>
            <b>{track.id === target?.id ? <Crosshair size={15} /> : '·'}</b>
          </div>
        ))}
      </div>
      <div className="vf-scrub">
        <button className="vr-button" type="button" aria-label="上一帧" disabled={!index}
          onClick={() => setIndex(index - 1)}><ChevronLeft size={14} /></button>
        <input type="range" min="0" max={frames.length - 1} value={index} aria-label="合成演练帧"
          onChange={(e) => setIndex(Number(e.target.value))} />
        <button className="vr-button" type="button" aria-label="下一帧" disabled={index === frames.length - 1}
          onClick={() => setIndex(index + 1)}><ChevronRight size={14} /></button>
        <output>{detail}</output>
      </div>
      <CombatReadout combat={combat} frameId={frameId} />
    </section>
  );
}
