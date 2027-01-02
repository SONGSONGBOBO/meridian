import { actionSignature, validateSafeGameAction } from '../actions/protocol.ts';
import { v2Limits, type DeviceLimits } from '../pico/capabilities.ts';
import { isSafetyClassName } from '../safety.ts';
import { genericBody } from '../identity/matching.ts';
import { dnf } from './dnf.ts';
import { compileFlow, decideNode, type Flow } from './flow.ts';
import { aimAt, calibrationError, copyCalibration, type Calibration } from './calibration.ts';
import { MAX_SKILLS, copySkill, skillError, skillList, validSkill, validSlot } from './skills.ts';
import { makeInspector, stop, target, type Adapter, type Program, type Settings, type View } from './workflow.ts';

export const adapters = [dnf, target];
const legacyKey = (id: string, adapter: Adapter) =>
  'meridian.vision.factory.v1:' + encodeURIComponent(id) + ':' + adapter.id;
export const storageKey = (id: string, adapter: Adapter) => adapter === dnf
  ? 'meridian.vision.factory.v2:' + encodeURIComponent(id) + ':dnf' : legacyKey(id, adapter);

export function defaultSettings(adapter: Adapter, classes: readonly string[]): Settings {
  const bindings: Settings['bindings'] = {};
  const roles = adapter === dnf ? [
    ...adapter.roles,
    { id: 'ready', aliases: ['skill_ready', '技能就绪', '技能可用'] },
    { id: 'cooldown', aliases: ['skill_cooldown', '技能冷却', '技能冷却中'] },
  ] : adapter.roles;
  for (const role of roles) {
    const matches = classes.filter((name) => role.aliases.includes(name.normalize('NFKC').toLowerCase()));
    bindings[role.id] = matches.length === 1 ? matches[0] : '';
  }
  return {
    bindings, confidence: 0.7, stableFrames: 2, move: false, turn: false, slot: null, reach: 22, lane: 5,
    action: { kind: 'keyTap', key: adapter === dnf ? 'KeyQ' : 'Space', holdMs: 60 },
  };
}

export function validOptions(options: Settings): boolean {
  const { slot, bindings, confidence, stableFrames, reach, lane, move, turn, action, skills } = options;
  return !!bindings && typeof bindings === 'object' && !Array.isArray(bindings) &&
    Number.isFinite(confidence) && confidence >= 0.5 && confidence <= 0.95 &&
    Number.isInteger(stableFrames) && stableFrames >= 2 && stableFrames <= 5 &&
    Number.isInteger(reach) && reach >= 5 && reach <= 50 &&
    Number.isInteger(lane) && lane >= 1 && lane <= 15 &&
    (options.arrowKeys === undefined || typeof options.arrowKeys === 'boolean') &&
    typeof move === 'boolean' && (turn === undefined || typeof turn === 'boolean') &&
    !!validateSafeGameAction(action) && validSlot(slot) &&
    (skills === undefined || (Array.isArray(skills) && skills.length > 0 &&
      skills.length <= MAX_SKILLS && skills.every(validSkill)));
}

/** Save only the editable recipe. Never restore a session, device or action budget. */
export function readSettings(
  projectId: string, adapter: Adapter, classes: readonly string[],
  storage?: Pick<Storage, 'getItem'>,
): Settings {
  const defaults = defaultSettings(adapter, classes);
  try {
    const source = storage ?? window.localStorage;
    const raw = source.getItem(storageKey(projectId, adapter));
    const legacy = adapter === dnf && raw === null;
    const text = legacy ? source.getItem(legacyKey(projectId, adapter)) : raw;
    if (!text) return defaults;
    const saved: Settings = JSON.parse(text);
    if (saved && validOptions(saved)) {
      const { confidence, stableFrames, reach, lane, move, slot } = saved;
      const bindings = { ...defaults.bindings };
      for (const role of Object.keys(bindings)) {
        if (legacy && (role === 'left' || role === 'right')) continue;
        const name = saved.bindings[role];
        bindings[role] = classes.includes(name) ? name : '';
      }
      return {
        bindings, confidence, stableFrames, reach, lane, move: adapter === dnf && move,
        turn: adapter === dnf && !legacy && saved.turn === true,
        ...(adapter === dnf && saved.arrowKeys ? { arrowKeys: true } : {}),
        ...(!legacy && adapter === dnf && saved.skills ? { skills: saved.skills.map(copySkill) } : {}),
        slot: slot && { x: slot.x, y: slot.y }, action: validateSafeGameAction(saved.action)!,
      };
    }
  } catch { /* Private browsing or damaged preferences. */ }
  return defaults;
}

type Compiled = { program: Program; error: '' } | { program: null; error: string };

export function compile(
  adapter: Adapter, options: Settings, classes: readonly string[], flow?: Flow,
  mapping?: Calibration | null,
  nativeTargets?: ReadonlySet<string>,
  limits: DeviceLimits = v2Limits,
): Compiled {
  const fail = (error: string): Compiled => ({ program: null, error });
  if (!validOptions(options)) return fail('设置超出允许范围，请恢复默认值');
  const ids = new Map<string, number>();
  for (const role of adapter.roles) {
    if (adapter === target && flow) continue;
    const name = options.bindings[role.id];
    if (role.optional && !name) continue;
    const id = classes.indexOf(name);
    if (id < 0 || isSafetyClassName(name)) return fail('请绑定有效的「' + role.label + '」类别');
    if ([...ids.values()].includes(id)) return fail('各项需要绑定不同的类别');
    ids.set(role.id, id);
  }
  if (adapter === dnf) {
    if (options.requireIdentity && !ids.has('player')) return fail('请把「自己」绑定到通用人物全身框');
    if (!options.requireIdentity && (ids.has('player') ? genericBody(options.bindings.player) : classes.some(genericBody))) {
      return fail('通用人物框需要先选择角色档案');
    }
    if (options.action.kind !== 'keyTap') return fail('请为 DNF 选择技能键');
    if (ids.has('left') !== ids.has('right')) return fail('左、右朝向需要成对绑定');
    if (!ids.has('player') && !ids.has('left')) return fail('请绑定自己或左右朝向的角色全身框');
    const error = skillError(options, classes, ids);
    if (error) return fail(error);
  }
  const snapshot: Settings = {
    ...options,
    bindings: { ...options.bindings },
    action: { ...options.action },
    slot: options.slot && { ...options.slot },
    skills: adapter === dnf ? skillList(options).map(copySkill) : undefined,
  };
  const labels = [...classes];
  const plan = flow === undefined ? undefined : compileFlow(flow, adapter, snapshot, labels, limits);
  if (typeof plan === 'string') return fail(plan);
  const actions = plan?.actions ?? adapter.actions(snapshot).map((action) => ({ ...action }));
  const usesMouse = adapter === target && actions.some((a) => a.kind === 'mouseClick');
  if (usesMouse && mapping && calibrationError(mapping)) return fail(calibrationError(mapping));
  const calibration = usesMouse && mapping ? copyCalibration(mapping) : undefined;
  const decide = (view: View, index: number) => {
    const node = plan?.nodes[index];
    if (plan && !node) return stop('流程位置无效');
    const base = adapter.decide(view, snapshot, node?.kind === 'cast' ? node.key : undefined);
    const decision = node ? decideNode(node, view, base) : base;
    if (calibration && decision.kind === 'action' && decision.step.action.kind === 'mouseClick' &&
        (!nativeTargets || nativeTargets.has(actionSignature(decision.step.action)))) {
      const aim = aimAt(calibration, decision.step.anchors[0]);
      if (!aim) return stop('目标框超出标定区域，禁止点击');
      decision.step.aim = aim;
    }
    return decision;
  };
  const openStream = () => makeInspector(adapter, snapshot, labels, ids, decide, plan);
  return {
    program: {
      classes: labels, adapterId: adapter.id, settings: structuredClone(snapshot),
      stableFrames: snapshot.stableFrames, actions, openStream, plan, calibration,
      limits: { ...limits },
      inspect: (observation, index) => openStream()(observation, index),
    },
    error: '',
  };
}
