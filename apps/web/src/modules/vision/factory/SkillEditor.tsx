import { useState } from 'react';
import { ArrowLeft, ArrowRight, Plus, Trash2 } from 'lucide-react';
import { ALLOWED_GAME_KEYS, GAME_KEY_LABELS, type AllowedGameKey } from '../actions/protocol.ts';
import type { Observation } from '../types';
import { additionalSkill, MAX_SKILLS, skillList, type Skill } from './skills.ts';
import type { Settings } from './workflow.ts';

interface Props {
  names: string[];
  classes: string[];
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
  observation: Observation | null;
}

const percent = (value: number) => Math.round(value * 1000) / 10;

export function SkillEditor({ names, classes, settings, update, observation }: Props) {
  const skills = skillList(settings);
  const [selected, select] = useState(0);
  const index = Math.min(selected, skills.length - 1);
  const skill = skills[index];
  const { slot, action } = skill;
  const icons = observation?.detections.filter((box) =>
    (classes[box.classId] === skill.ready || classes[box.classId] === skill.cooldown) &&
    box.confidence >= settings.confidence).sort((a, b) => a.x - b.x || a.y - b.y) ?? [];

  function save(next: Skill[], focus = index) {
    select(focus);
    update({ skills: next, turn: settings.turn && next.some((s) => s.enabled && s.directional) });
  }
  function change(patch: Partial<Skill>) {
    save(skills.map((s, i) => i === index ? { ...s, ...patch } : s));
  }
  function move(to: number) {
    const ordered = [...skills];
    [ordered[to], ordered[index]] = [ordered[index], ordered[to]];
    save(ordered, to);
  }

  return (
    <section className="vf-skills" aria-label="技能优先级与配置">
      <div className="vf-skill-head">
        <strong>技能优先级</strong>
        <span>优先释放可用技能，同条件下从左到右选择。</span>
        <button className="vr-button" type="button" disabled={skills.length >= MAX_SKILLS}
          onClick={() => save([...skills, additionalSkill(settings)], skills.length)}>
          <Plus size={14} /> 添加技能
        </button>
      </div>
      <div className="vf-lineup" role="group" aria-label="技能顺序">
        {skills.map((item, i) => (
          <button type="button" key={i} aria-pressed={i === index} onClick={() => select(i)}>
            <span>{i + 1}</span>
            <kbd>{GAME_KEY_LABELS[item.action.key]}</kbd>
            {item.name.trim() || '未命名'}
            {!item.enabled && <small>已停用</small>}
          </button>
        ))}
      </div>
      <div className="vf-skill-tools">
        <label className="vf-check">
          <input type="checkbox" checked={skill.enabled} onChange={(e) => change({ enabled: e.target.checked })} />
          启用此技能
        </label>
        <label className="vf-check">
          <input type="checkbox" checked={skill.directional} onChange={(e) => change({ directional: e.target.checked })} />
          必须面向目标
        </label>
        <div className="vf-controls">
          <button type="button" className="vr-button" disabled={index === 0} onClick={() => move(index - 1)}>
            <ArrowLeft size={14} /> 提高优先级
          </button>
          <button type="button" className="vr-button" disabled={index === skills.length - 1} onClick={() => move(index + 1)}>
            降低优先级 <ArrowRight size={14} />
          </button>
          <button type="button" className="vr-button" disabled={skills.length < 2} aria-label="移除此技能"
            title="移除此技能" onClick={() => save(skills.filter((_, i) => i !== index), Math.max(0, index - 1))}>
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      <div className="vf-fields">
        <label className="vr-inline-field">
          <span>技能名称</span>
          <input type="text" maxLength={24} value={skill.name} onChange={(e) => change({ name: e.target.value })} />
        </label>
        <label className="vr-inline-field">
          <span>技能键</span>
          <select value={action.key} onChange={(e) => change({ action: { ...action, key: e.target.value as AllowedGameKey } })}>
            {ALLOWED_GAME_KEYS.map((key) => <option value={key} key={key}>{GAME_KEY_LABELS[key]}</option>)}
          </select>
        </label>
        <label className="vr-inline-field">
          <span>按住时长</span>
          <select value={action.holdMs} onChange={(e) => change({ action: { ...action, holdMs: Number(e.target.value) } })}>
            {[...new Set([30, 60, 100, 150, 200, action.holdMs])].sort((a, b) => a - b)
              .map((ms) => <option key={ms} value={ms}>{ms} ms</option>)}
          </select>
        </label>
        {([
          ['minReach', '最小距离 · 画宽', 0, 49],
          ['reach', '最大射程 · 画宽', 5, 50],
          ['lane', '脚底容差 · 画高', 1, 15],
        ] as const).map(([key, label, min, max]) => (
          <label className="vr-inline-field" key={key}>
            <span>{label} {skill[key]}%</span>
            <input type="range" min={min} max={max} value={skill[key]}
              onChange={(e) => change({ [key]: Number(e.target.value) })} />
          </label>
        ))}
      </div>
      <div className="vf-skill-bindings">
        {(['ready', 'cooldown'] as const).map((role) => (
          <label className="vr-inline-field" key={role}>
            <span>{role === 'ready' ? '技能就绪' : '技能冷却'}</span>
            <select value={skill[role]} onChange={(e) => change({ [role]: e.target.value, slot: null })}>
              <option value="">请选择类别</option>
              {names.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
        ))}
        {(['x', 'y'] as const).map((axis) => (
          <label className="vr-inline-field" key={axis}>
            <span>槽中心 {axis.toUpperCase()} (%)</span>
            <input type="number" min="0.1" max="99.9" step="0.1" placeholder="自动"
              value={slot?.[axis] ? percent(slot[axis]) : ''} onChange={(e) =>
                change({ slot: { x: slot?.x ?? 0, y: slot?.y ?? 0, [axis]: Number(e.target.value) / 100 } })} />
          </label>
        ))}
        <button type="button" className="vr-button" disabled={!slot} onClick={() => change({ slot: null })}>清除定位</button>
      </div>
      <div className="vf-slots">
        <span>{icons.length ? '点击图标位置锁定技能槽' : '共用类别时，分别填写槽中心坐标或识别后点选图标。'}</span>
        {icons.map(({ classId, x, y, w, h }, i) => (
          <button type="button" key={i} className="vr-button"
            aria-pressed={!!slot && Math.abs(slot.x - x) <= w / 2 && Math.abs(slot.y - y) <= h / 2}
            onClick={() => change({ slot: { x, y } })}>
            {classes[classId] === skill.ready ? '就绪' : '冷却'} ({percent(x)}%, {percent(y)}%)
          </button>
        ))}
      </div>
    </section>
  );
}
