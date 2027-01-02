import { actionSignature, type SafeGameAction } from '../actions/protocol.ts';
import type { DeviceLimits } from '../pico/capabilities.ts';
import { needsTakeover } from '../safety.ts';
import type { Box, Detection, Observation } from '../types';
import type { CombatFrame } from './combat.ts';
import type { Plan } from './flow.ts';
import { stableAim, type Aim, type Calibration } from './calibration.ts';
import { sameSlot, type Skill } from './skills.ts';

export interface Role {
  id: string;
  label: string;
  aliases: string[];
  optional?: boolean;
}

export interface Settings {
  requireIdentity?: boolean;
  bindings: Record<string, string>;
  action: SafeGameAction;
  confidence: number;
  stableFrames: number;
  move: boolean;
  arrowKeys?: boolean;
  turn?: boolean;
  /** Older DNF recipes store their single skill in action, slot, reach and lane. */
  skills?: Skill[];
  slot: { x: number; y: number } | null;
  reach: number;
  lane: number;
}

/** Adapters receive one complete frame. They have no handle to a device. */
export interface View {
  boxes: (role: string) => Detection[];
  category: (name: string) => Detection[];
  bound: (role: string) => boolean;
  texts: Observation['texts'];
  combat?: CombatFrame;
}

export type Decision =
  | { kind: 'wait' | 'stop'; reason: string }
  | { kind: 'advance'; reason: string; exit: string }
  | { kind: 'action'; reason: string; step: Step };

export interface Step {
  action: SafeGameAction;
  aim?: Aim;
  identity?: string;
  label?: string;
  kind?: 'move' | 'turn' | 'cast';
  targetId?: number;
  icon?: Detection;
  anchors: Box[];
  expected: string;
  verify: (next: View) => boolean;
  final: boolean;
}

export interface Adapter {
  id: string;
  name: string;
  roles: Role[];
  goal: string;
  actions: (settings: Settings) => SafeGameAction[];
  createObserver?: (settings: Settings) => (view: View, capturedAt: number, focus?: string | null) => CombatFrame;
  decide: (view: View, settings: Settings, key?: string) => Decision;
}

export type Inspector = (observation: Observation, index?: number) => { view: View; decision: Decision };

export interface Program {
  classes: readonly string[];
  adapterId: string;
  settings: Settings;
  stableFrames: number;
  actions: SafeGameAction[];
  limits?: DeviceLimits;
  plan?: Plan;
  calibration?: Calibration;
  inspect: Inspector;
  openStream: () => Inspector;
}

export function wait(reason: string): Decision {
  return { kind: 'wait', reason };
}

export function stop(reason: string): Decision {
  return { kind: 'stop', reason };
}

export function near(a: Box, b: Box, margin = 0.05): boolean {
  return a.classId === b.classId && Math.abs(a.x - b.x) <= margin && Math.abs(a.y - b.y) <= margin;
}

export function sameStep(a: Step, b: Step): boolean {
  return a.targetId === b.targetId && a.identity === b.identity &&
    stableAim(a.aim, b.aim) &&
    (!a.aim || (Math.abs(a.anchors[0].x - b.anchors[0].x) <= Math.min(a.anchors[0].w, b.anchors[0].w) / 2 &&
      Math.abs(a.anchors[0].y - b.anchors[0].y) <= Math.min(a.anchors[0].h, b.anchors[0].h) / 2)) &&
    (!a.icon ? !b.icon : !!b.icon && sameSlot(a.icon, b.icon)) &&
    actionSignature(a.action) === actionSignature(b.action) &&
    a.anchors.length === b.anchors.length &&
    a.anchors.every((box, index) => near(box, b.anchors[index]));
}

export function validBox(box: Detection, classCount: number): boolean {
  return Number.isInteger(box.classId) && box.classId >= 0 && box.classId < classCount &&
    box.confidence >= 0 && box.confidence <= 1 &&
    [box.x, box.y, box.w, box.h, box.confidence].every(Number.isFinite) &&
    box.w > 0 && box.h > 0 &&
    box.x - box.w / 2 >= -0.00001 && box.x + box.w / 2 <= 1.00001 &&
    box.y - box.h / 2 >= -0.00001 && box.y + box.h / 2 <= 1.00001;
}

export function makeInspector(
  adapter: Adapter, settings: Settings, classes: readonly string[], ids: ReadonlyMap<string, number>,
  decide: (view: View, index: number) => Decision,
  plan?: Plan,
): Inspector {
  const observe = adapter.createObserver?.(settings);
  return (observation, index = 0) => {
    const detections = observation.detections.filter((box) => box.confidence >= settings.confidence);
    const view: View = {
      boxes: (role) => detections.filter((box) => box.classId === ids.get(role) &&
        (role !== 'player' || !settings.requireIdentity || box === observation.detections[observation.selfIndex ?? -1])),
      category: (name) => detections.filter((box) => classes[box.classId] === name),
      bound: (role) => ids.has(role),
      texts: observation.texts,
    };
    // Inspect all safety signals, including low scores and unbound classes.
    if (needsTakeover(observation, classes)) return { view, decision: stop('需要人工接管') };
    if (!observation.detections.every((box) => validBox(box, classes.length))) {
      return { view, decision: stop('检测框或类别编号无效') };
    }
    if (settings.requireIdentity && (!Number.isInteger(observation.selfIndex) || view.boxes('player').length !== 1)) {
      return { view, decision: stop('角色身份缺失或有歧义，已停止') };
    }
    if (observe) {
      const node = plan?.nodes[index];
      view.combat = observe(view, observation.capturedAt ?? 0, !node ? undefined : node.kind === 'cast' ? node.key : null);
    }
    return { view, decision: decide(view, index) };
  };
}

export const target: Adapter = {
  id: 'target',
  name: '通用应用 · 目标响应',
  goal: '目标出现后执行一次动作，等结果出现且原目标消失。',
  roles: [
    { id: 'target', label: '触发目标', aliases: ['target', '目标'] },
    { id: 'result', label: '操作结果', aliases: ['result', 'success', '完成'] },
  ],
  actions: ({ action }) => [action],
  decide(view, { bindings, action }) {
    return respond(view, bindings.target, bindings.result, action);
  },
};

export function respond(view: View, trigger: string, result: string, action: SafeGameAction): Decision {
  if (view.category(result).length) return wait('结果已出现，禁止重复操作');
  const targets = view.category(trigger);
  if (targets.length !== 1) return wait('等待唯一的触发目标');
  return {
    kind: 'action', reason: '已识别唯一目标',
    step: {
      action, anchors: targets, final: true, expected: '原目标消失，结果出现',
      verify: (next) => !next.category(trigger).length && next.category(result).length === 1,
    },
  };
}
