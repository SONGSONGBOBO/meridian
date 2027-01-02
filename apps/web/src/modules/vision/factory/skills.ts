import { ALLOWED_GAME_KEYS, validateSafeGameAction, type KeyTapAction } from '../actions/protocol.ts';
import { isSafetyClassName } from '../safety.ts';
import type { Detection } from '../types';
import type { Settings, View } from './workflow.ts';

export const MAX_SKILLS = 8;

export interface Skill {
  name: string;
  enabled: boolean;
  action: KeyTapAction;
  slot: { x: number; y: number } | null;
  ready: string;
  cooldown: string;
  minReach: number;
  reach: number;
  lane: number;
  directional: boolean;
}

export interface SkillState {
  skill: Skill;
  state: 'ready' | 'cooldown' | 'missing' | 'conflict' | 'disabled';
  icon: Detection | null;
}

export const statusText = {
  ready: '就绪', cooldown: '冷却', missing: '未识别', conflict: '有冲突', disabled: '未启用',
};

/** Expand the v1 single skill only at the DNF boundary. */
export function skillList(settings: Settings): Skill[] {
  if (settings.skills) return settings.skills;
  return [{
    name: '技能 1', enabled: true, directional: false,
    action: settings.action as KeyTapAction, minReach: 0,
    reach: settings.reach, lane: settings.lane, slot: settings.slot,
    ready: settings.bindings.ready || '', cooldown: settings.bindings.cooldown || '',
  }];
}

export function additionalSkill(settings: Settings): Skill {
  const skills = skillList(settings);
  const key = ALLOWED_GAME_KEYS.find((candidate) =>
    !(settings.arrowKeys ? ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] : ['KeyW', 'KeyA', 'KeyS', 'KeyD']).includes(candidate) &&
    !skills.some((s) => s.action.key === candidate))!;
  let n = skills.length + 1;
  while (skills.some((skill) => skill.name === '技能 ' + n)) n++;
  return {
    ...skills[0], name: '技能 ' + n, action: { kind: 'keyTap', key, holdMs: 60 },
    slot: null, enabled: true,
  };
}

export function validSlot(slot: Skill['slot']) {
  return slot === null || (!!slot &&
    [slot.x, slot.y].every((n) => Number.isFinite(n) && n > 0 && n < 1));
}

export function validSkill(skill: Skill): boolean {
  return !!skill && typeof skill.name === 'string' && skill.name.length <= 24 &&
    !/[\u0000-\u001f\u007f]/.test(skill.name) &&
    typeof skill.enabled === 'boolean' && typeof skill.directional === 'boolean' &&
    validateSafeGameAction(skill.action)?.kind === 'keyTap' && validSlot(skill.slot) &&
    typeof skill.ready === 'string' && typeof skill.cooldown === 'string' &&
    Number.isInteger(skill.minReach) && skill.minReach >= 0 && skill.minReach < 50 &&
    Number.isInteger(skill.reach) && skill.reach >= 5 && skill.reach <= 50 &&
    Number.isInteger(skill.lane) && skill.lane >= 1 && skill.lane <= 15;
}

export function copySkill(skill: Skill): Skill {
  const { name, enabled, ready, cooldown, minReach, reach, lane, directional, action, slot } = skill;
  return {
    name, enabled, ready, cooldown, minReach, reach, lane, directional,
    action: { ...action }, slot: slot && { x: slot.x, y: slot.y },
  };
}

export function skillError(
  settings: Settings, classes: readonly string[], roleIds: ReadonlyMap<string, number>,
): string {
  const skills = skillList(settings);
  if (!skills.length || skills.length > MAX_SKILLS) return '请配置 1 至 ' + MAX_SKILLS + ' 个技能';
  const enabled = skills.filter((s) => s.enabled);
  if (!enabled.length) return '请至少启用一个技能';
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const [i, skill] of enabled.entries()) {
    const { ready, cooldown, slot, name, action } = skill;
    if (!validSkill(skill) || !name.trim()) return '请检查技能名称、按键和参数';
    if (names.has(name.trim())) return '启用的技能不能重名';
    names.add(name.trim());
    if (keys.has(action.key)) return '启用的技能不能使用同一按键';
    keys.add(action.key);
    if ((settings.move && (settings.arrowKeys ? ['ArrowUp', 'ArrowDown'] : ['KeyW', 'KeyS']).includes(action.key)) ||
      ((settings.move || settings.turn) && (settings.arrowKeys ? ['ArrowLeft', 'ArrowRight'] : ['KeyA', 'KeyD']).includes(action.key))) {
      return '技能键不能与已授权的移动或转身键冲突';
    }
    if (skill.minReach >= skill.reach) return name + ' 的最小距离必须小于最大射程';
    if (skill.directional && !roleIds.has('left')) return name + ' 需要绑定左、右朝向类别';
    if (ready === cooldown || [ready, cooldown].some((label) =>
      !classes.includes(label) || isSafetyClassName(label) ||
      [...roleIds.values()].includes(classes.indexOf(label)))) return name + ' 需要独立的就绪和冷却类别';
    for (const prior of enabled.slice(0, i)) {
      if (ready === prior.cooldown || cooldown === prior.ready) return '同一类别不能同时表示就绪和冷却';
      if ((ready === prior.ready || cooldown === prior.cooldown) && (!prior.slot || !slot)) {
        return '多个技能共用类别，请分别锁定技能槽';
      }
      if (prior.slot && slot && Math.hypot(slot.x - prior.slot.x, slot.y - prior.slot.y) < 0.005) {
        return '两个技能绑定到了同一位置，请重新选择技能槽';
      }
    }
  }
  return '';
}

function contains(box: Detection, slot: Skill['slot']) {
  return !slot || (Math.abs(box.x - slot.x) <= box.w / 2 && Math.abs(box.y - slot.y) <= box.h / 2);
}

/** An icon may belong to at most one enabled skill, even with overlapping boxes. */
export function readSkills(view: View, skills: Skill[]): SkillState[] {
  const used = new Map<Detection, number>();
  const matches = skills.map((skill) => {
    const ready = skill.enabled ? view.category(skill.ready).filter((box) => contains(box, skill.slot)) : [];
    const cooldown = skill.enabled ? view.category(skill.cooldown).filter((box) => contains(box, skill.slot)) : [];
    const icons = [...ready, ...cooldown];
    for (const icon of icons) used.set(icon, (used.get(icon) ?? 0) + 1);
    return { skill, ready, icons };
  });
  return matches.map(({ skill, ready, icons }) => {
    if (!skill.enabled) return { skill, state: 'disabled', icon: null };
    if (!icons.length) return { skill, state: 'missing', icon: null };
    if (icons.length > 1 || used.get(icons[0]) !== 1) return { skill, state: 'conflict', icon: null };
    return { skill, state: ready.length ? 'ready' : 'cooldown', icon: icons[0] };
  });
}

export function sameSlot(a: Detection, b: Detection): boolean {
  return Math.abs(a.x - b.x) <= Math.min(a.w, b.w) / 2 &&
    Math.abs(a.y - b.y) <= Math.min(a.h, b.h) / 2;
}
