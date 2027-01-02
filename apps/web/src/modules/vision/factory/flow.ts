import { actionSignature, validateSafeGameAction, type SafeGameAction } from '../actions/protocol.ts';
import { v2Limits, v3Limits, type DeviceLimits } from '../pico/capabilities.ts';
import { isSafetyClassName } from '../safety.ts';
import { skillList } from './skills.ts';
import { respond, wait, type Adapter, type Decision, type Settings, type View } from './workflow.ts';

export const MAX_NODES = 12;
export const MAX_STEPS = v2Limits.maxActions;
export const RUN_MS = v2Limits.maxRunMs;
export const NEXT = 'next';
export const END = 'finish';
export const STOP = 'stop';

interface Base {
  id: string;
  title: string;
  seconds: number;
  next: string;
}
export type FlowNode = Base & (
  | { kind: 'wait'; category: string }
  | { kind: 'branch'; yes: string; no: string; otherwise: string }
  | { kind: 'availability'; key: string; otherwise: string }
  | { kind: 'cast'; key: string }
  | { kind: 'respond'; trigger: string; result: string; action: SafeGameAction }
);
export type NodeKind = FlowNode['kind'];
export interface Flow {
  nodes: FlowNode[];
}

export const nodeLabels: Record<NodeKind, string> = {
  wait: '等待画面', branch: '画面分支', availability: '技能分支', cast: '释放技能', respond: '目标响应',
};

export function newNode(kind: NodeKind, nodes: FlowNode[], settings: Settings): FlowNode {
  let n = 1;
  while (nodes.some((node) => node.id === 'n' + n || node.next === 'n' + n ||
    ('otherwise' in node && node.otherwise === 'n' + n))) n++;
  const base = { id: 'n' + n, title: nodeLabels[kind], seconds: 10, next: NEXT };
  const { target, result, enemy, room } = settings.bindings;
  switch (kind) {
    case 'wait': return { ...base, kind, category: room || enemy || target || '' };
    case 'branch': return { ...base, kind, yes: target || enemy || '', no: result || '', otherwise: STOP };
    case 'availability': return { ...base, kind, key: skillList(settings).find((s) => s.enabled)?.action.key ?? '', otherwise: STOP };
    case 'cast': return { ...base, kind, key: 'auto' };
    case 'respond': return { ...base, kind, trigger: target || '', result: result || '', action: { ...settings.action } };
  }
}

export function starterFlow(adapter: Adapter, settings: Settings): Flow {
  const first = newNode('wait', [], settings);
  const second = newNode(adapter.id === 'dnf' ? 'cast' : 'respond', [first], settings);
  if (second.kind === 'cast') {
    const enabled = skillList(settings).filter((s) => s.enabled);
    if (enabled.length >= 2) {
      const a = { ...second, title: enabled[0].name, key: enabled[0].action.key };
      const b = { ...second, id: 'n3', title: enabled[1].name, key: enabled[1].action.key };
      return { nodes: [first, a, b] };
    }
  }
  return { nodes: [first, second] };
}

export function resolveExit(nodes: FlowNode[], index: number, exit: string): number | 'finish' | 'stop' {
  if (exit === END || exit === STOP) return exit;
  if (exit === NEXT) return index + 1 < nodes.length ? index + 1 : END;
  return nodes.findIndex((n) => n.id === exit);
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function validNode(node: FlowNode, limits: DeviceLimits) {
  if (!node || !validText(node.id, 12) || !/^n[1-9]\d*$/.test(node.id) ||
      !validText(node.title, 32) || !Number.isInteger(node.seconds) || node.seconds < 1 ||
      node.seconds * 1000 > limits.maxRunMs || !validText(node.next, 12)) return false;
  switch (node.kind) {
    case 'wait': return validText(node.category, 64);
    case 'branch': return validText(node.yes, 64) && validText(node.no, 64) && validText(node.otherwise, 12);
    case 'availability': return validText(node.key, 16) && validText(node.otherwise, 12);
    case 'cast': return validText(node.key, 16);
    case 'respond': return validText(node.trigger, 64) && validText(node.result, 64) &&
      !!validateSafeGameAction(node.action);
    default: return false;
  }
}

export function flowKey(projectId: string, adapter: Adapter) {
  return 'meridian.vision.flow.v1:' + encodeURIComponent(projectId) + ':' + adapter.id;
}

export interface FlowDraft { enabled: boolean; flow: Flow }

export function loadDraft(projectId: string, adapter: Adapter, storage?: Pick<Storage, 'getItem'>): FlowDraft | null {
  try {
    const raw = (storage ?? window.localStorage).getItem(flowKey(projectId, adapter));
    const data = raw && JSON.parse(raw);
    if (data && typeof data.enabled === 'boolean' && validShape(data.flow)) {
      return { enabled: data.enabled, flow: { nodes: data.flow.nodes.map(copyNode) } };
    }
  } catch { /* Unavailable storage never arms a run. */ }
  return null;
}

function validShape(flow: Flow, limits: DeviceLimits = v3Limits) {
  return Array.isArray(flow?.nodes) && flow.nodes.length > 0 && flow.nodes.length <= MAX_NODES &&
    flow.nodes.every((node) => validNode(node, limits)) &&
    new Set(flow.nodes.map((node) => node.id)).size === flow.nodes.length;
}

function copyNode(node: FlowNode): FlowNode {
  const { id, title, seconds, next, kind } = node;
  const base = { id, title, seconds, next };
  switch (kind) {
    case 'wait': return { ...base, kind, category: node.category };
    case 'branch': return { ...base, kind, yes: node.yes, no: node.no, otherwise: node.otherwise };
    case 'availability': return { ...base, kind, key: node.key, otherwise: node.otherwise };
    case 'cast': return { ...base, kind, key: node.key };
    case 'respond': return { ...base, kind, trigger: node.trigger, result: node.result, action: { ...node.action } };
  }
}

export interface Plan extends Flow {
  actions: SafeGameAction[];
  longest: number;
}

/** Forward edges allow a single pass for both reachability and action cost. */
export function compileFlow(flow: Flow, adapter: Adapter, settings: Settings, classes: readonly string[],
  limits: DeviceLimits = v2Limits): Plan | string {
  if (!validShape(flow, limits)) return '流程格式无效，请重建流程';
  const nodes = flow.nodes.map(copyNode);
  const dnf = adapter.id === 'dnf';
  const skills = dnf ? skillList(settings).filter((s) => s.enabled) : [];
  const eligible = (name: string) => !!name && classes.includes(name) && !isSafetyClassName(name);
  const costs = Array<number>(nodes.length).fill(-1);
  costs[0] = 0;
  const actions = new Map<string, SafeGameAction>();
  let longest = 0;
  for (const [index, node] of nodes.entries()) {
    const error = (reason: string) => '第 ' + (index + 1) + ' 步' + reason;
    if (!node.title.trim()) return error('需要名称');
    if (costs[index] < 0) return error('无法从起点到达，请检查前面的分支');
    const exits = [node.next];
    if ('otherwise' in node) exits.push(node.otherwise);
    if (node.kind === 'wait' && !eligible(node.category)) return error('需要有效的等待类别');
    if (node.kind === 'branch' && (!eligible(node.yes) || !eligible(node.no) || node.yes === node.no)) {
      return error('需要两个不同的画面类别');
    }
    if (node.kind === 'availability' || node.kind === 'cast') {
      const selected = skills.filter((s) => (node.kind === 'cast' && node.key === 'auto') || s.action.key === node.key);
      if (!selected.length) return error('引用的技能未启用或键位已变化');
      if (node.kind === 'cast') {
        for (const action of adapter.actions({ ...settings, skills: selected })) {
          actions.set(actionSignature(action), action);
        }
      }
    }
    if (node.kind === 'respond') {
      if (dnf) return error('不能在 DNF 流程中使用通用动作');
      if (!eligible(node.trigger) || !eligible(node.result) || node.trigger === node.result) {
        return error('需要不同的触发与结果类别');
      }
      actions.set(actionSignature(node.action), node.action);
    }
    const total = costs[index] + Number(node.kind === 'cast' || node.kind === 'respond');
    longest = Math.max(longest, total);
    if (total > limits.maxActions) return error('所在路径超过 ' + limits.maxActions + ' 次动作上限');
    const destinations = exits.map((exit) => resolveExit(nodes, index, exit));
    if (new Set(destinations).size !== exits.length) return error('的两条分支需要不同的去向');
    for (const dest of destinations) {
      if (typeof dest === 'number') {
        if (dest <= index) return error('只能连接后续步骤，原节点可能已删除或移位');
        costs[dest] = Math.max(costs[dest], total);
      }
    }
  }
  if (!actions.size) return '请添加一个技能或目标响应动作';
  return { nodes, actions: [...actions.values()].map((action) => ({ ...action })), longest };
}

export function decideNode(node: FlowNode, view: View, decision: Decision): Decision {
  if (decision.kind === 'stop') return decision;
  const advance = (exit: string, reason: string): Decision => ({ kind: 'advance', exit, reason });
  switch (node.kind) {
    case 'cast': return decision;
    case 'respond': return respond(view, node.trigger, node.result, node.action);
    case 'wait': return view.category(node.category).length
      ? advance(node.next, '已看到 ' + node.category) : wait('等待 ' + node.category);
    case 'branch': {
      const yes = !!view.category(node.yes).length;
      const no = !!view.category(node.no).length;
      if (yes === no) return wait(yes ? '两个条件同时命中，等待明确画面' : '等待任一分支的画面');
      return advance(yes ? node.next : node.otherwise, '命中 ' + (yes ? node.yes : node.no));
    }
    case 'availability': {
      const state = view.combat?.skills.find((s) => s.skill.enabled && s.skill.action.key === node.key);
      if (state?.state === 'ready') return advance(node.next, state.skill.name + ' 就绪');
      if (state?.state === 'cooldown') return advance(node.otherwise, state.skill.name + ' 冷却');
      return wait('技能状态不明确，等待图标');
    }
  }
}
