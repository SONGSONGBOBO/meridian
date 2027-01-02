import type { Target } from '../capture/source.ts';
import type { NativeInvoke } from './driver.ts';
import { v2Limits, v3Limits, type DeviceLimits } from './capabilities.ts';
import {
  baseGesture,
  buttons,
  describeGesture,
  isModifierKey,
  label,
  longestMs,
  motionMs,
  PICO_KEYS,
  problem,
  resolveGesture,
  totalMs,
  type ButtonName,
  type Gesture,
  type KeyName,
} from './gestures.ts';
import { milliseconds, picoTiming, sampleMs, validTime, type Draw } from './timing.ts';

export interface HeldState {
  keys: KeyName[];
  button: ButtonName | null;
}

/** The absolute state action accepted by V3 firmware. */
export interface StateAction {
  kind: 'state';
  keys: KeyName[];
  button: ButtonName | null;
}

/** Editor-only delta. It is folded into a complete StateAction before dispatch. */
export type StateOperation =
  | { kind: 'press'; keys: KeyName[]; button: ButtonName | null }
  | { kind: 'release'; keys: KeyName[]; button: ButtonName | null }
  | { kind: 'releaseAll'; keys?: KeyName[]; button?: ButtonName | null };

export type TrialAction = Gesture | StateAction | StateOperation;
export type TrialStep = { waitMs: number; waitMaxMs?: number; action: TrialAction };
export interface WireTrialStep { waitMs: number; action: Gesture | StateAction }
export interface CompiledTrial { steps: WireTrialStep[]; states: HeldState[] }
export type TrialDestination = { kind: 'pad' } | { kind: 'window'; target: Target };
export interface TrialRequest {
  serial: string;
  destination: TrialDestination;
  steps: WireTrialStep[];
  durationMs?: number;
}
export interface TrialReport {
  step: number; waitMs: number; elapsedMs: number;
  events: number | null; position: [number, number] | null;
  state?: HeldState;
  effect?: string;
}
export interface TrialStatus {
  phase: 'confirm' | 'focus' | 'waiting' | 'running' | 'completed' | 'stopped';
  step: number; detail: string; done: boolean; rows: TrialReport[];
  state?: HeldState;
}

export const maxSteps = v2Limits.maxActions;
export const maxWait = picoTiming.maxWait;
export const maxPlanned = v2Limits.maxRunMs - 1000;
export const DEFAULT_DURATION_MS = 30_000;
export const trialKey = (project: string) => 'meridian.vision.trial.v1:' + encodeURIComponent(project);

const emptyState = (): HeldState => ({ keys: [], button: null });
const cloneState = (state: HeldState): HeldState => ({ keys: [...state.keys], button: state.button });
const normalizeKeys = (keys: readonly KeyName[]): KeyName[] => {
  const wanted = new Set(keys);
  return PICO_KEYS.filter((key) => wanted.has(key));
};
const keyList = (keys: readonly KeyName[]) => keys.map(label).join(' + ');

export function describeHeldState(state: HeldState): string {
  if (!state.keys.length && !state.button) return '全部松开';
  return [
    ...state.keys.map(label),
    ...(state.button ? [buttons[state.button]] : []),
  ].join(' + ');
}

export function describeStateOperation(operation: StateOperation): string {
  if (operation.kind === 'releaseAll') return '全部松开';
  const targets = [
    ...(operation.keys ?? []).map(label),
    ...(operation.button ? [buttons[operation.button]] : []),
  ].join(' + ') || '未选择';
  return (operation.kind === 'press' ? '按下 ' : '松开 ') + targets;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseKeys(value: unknown): { keys?: KeyName[]; error?: string } {
  if (!Array.isArray(value)) return { error: '按键列表格式无效' };
  if (value.some((key) => typeof key !== 'string' || !PICO_KEYS.includes(key as KeyName)))
    return { error: '包含未知键位' };
  const keys = value as KeyName[];
  if (new Set(keys).size !== keys.length) return { error: '同一按键不能重复选择' };
  if (keys.some(isModifierKey)) return { error: '持续按住状态不可使用修饰键' };
  return { keys: normalizeKeys(keys) };
}

function parseButton(value: unknown): { button?: ButtonName | null; error?: string } {
  if (value === undefined || value === null) return { button: null };
  if (typeof value !== 'string' || !Object.hasOwn(buttons, value)) return { error: '鼠标按钮无效' };
  return { button: value as ButtonName };
}

function parseStateAction(value: unknown): { state?: HeldState; error?: string } {
  if (!isRecord(value) || value.kind !== 'state' ||
      Object.keys(value).some((key) => !['kind', 'keys', 'button'].includes(key)) ||
      !Object.hasOwn(value, 'keys') || !Object.hasOwn(value, 'button')) return { error: '按住状态动作格式无效' };
  const parsed = parseKeys(value.keys);
  if (parsed.error) return { error: parsed.error };
  const button = parseButton(value.button);
  if (button.error) return { error: button.error };
  if ((parsed.keys?.length ?? 0) > 6) return { error: '最多同时按住 6 个不同的键' };
  return { state: { keys: parsed.keys!, button: button.button ?? null } };
}

function parseStateOperation(value: unknown): { operation?: StateOperation; error?: string } {
  if (!isRecord(value) || !['press', 'release', 'releaseAll'].includes(String(value.kind)) ||
      Object.keys(value).some((key) => !['kind', 'keys', 'button'].includes(key)))
    return { error: '按住或松开操作格式无效' };
  const kind = value.kind as StateOperation['kind'];
  if (kind === 'releaseAll') {
    if (value.keys !== undefined) {
      const parsed = parseKeys(value.keys);
      if (parsed.error) return { error: parsed.error };
      if (parsed.keys?.length) return { error: '全部松开不能同时指定局部按键' };
    }
    if (value.button !== undefined && value.button !== null) return { error: '全部松开不能同时指定鼠标按钮' };
    return { operation: { kind: 'releaseAll', keys: [], button: null } };
  }
  const parsed = parseKeys(value.keys);
  if (parsed.error) return { error: parsed.error };
  const button = parseButton(value.button);
  if (button.error) return { error: button.error };
  const keys = parsed.keys!;
  const chosen = button.button ?? null;
  if (!keys.length && !chosen) return { error: kind === 'press' ? '按下操作至少选择一个键或鼠标按钮' : '松开操作至少选择一个键或鼠标按钮' };
  if (keys.length > 6) return { error: '最多同时按住 6 个不同的键' };
  return { operation: { kind, keys, button: chosen } };
}

function sameState(a: HeldState, b: HeldState) {
  return a.button === b.button && a.keys.length === b.keys.length &&
    a.keys.every((key, index) => key === b.keys[index]);
}

function applyNormalizedOperation(previous: HeldState, operation: StateOperation): HeldState {
  if (operation.kind === 'releaseAll') {
    if (!previous.keys.length && !previous.button) throw Error('当前已经全部松开，不能重复全部松开');
    return emptyState();
  }
  if (operation.kind === 'press') {
    for (const key of operation.keys ?? []) {
      if (previous.keys.includes(key)) throw Error(`按下无效：${label(key)} 已经按住`);
    }
    if (operation.button && previous.button) {
      throw Error(operation.button === previous.button
        ? `按下无效：${buttons[operation.button]} 已经按住`
        : `请先松开${buttons[previous.button]}，再按住${buttons[operation.button]}`);
    }
    const keys = normalizeKeys([...previous.keys, ...(operation.keys ?? [])]);
    if (keys.length > 6) throw Error('最多同时按住 6 个不同的键');
    return { keys, button: operation.button ?? previous.button };
  }
  for (const key of operation.keys ?? []) {
    if (!previous.keys.includes(key)) throw Error(`松开无效：${label(key)} 当前未按住`);
  }
  if (operation.button && previous.button !== operation.button) {
    throw Error(`松开无效：${buttons[operation.button]} 当前未按住`);
  }
  return {
    keys: previous.keys.filter((key) => !(operation.keys ?? []).includes(key)),
    button: operation.button && previous.button === operation.button ? null : previous.button,
  };
}

/** Fold one editor operation against the current complete held set. */
export function applyStateOperation(previous: HeldState, operation: StateOperation): StateAction {
  const parsed = parseStateOperation(operation);
  if (parsed.error) throw Error(parsed.error);
  const state = applyNormalizedOperation(previous, parsed.operation!);
  return { kind: 'state', keys: state.keys, button: state.button };
}

function parseTimedAction(action: Gesture, limits: DeviceLimits): string {
  const error = problem(action, limits);
  if (error) return error;
  if (action.afterMs !== undefined || action.afterMaxMs !== undefined) return '请在下一步设置间隔';
  if (action.twice || action.pointer.kind === 'recognition') return '实测不读取识别画面，连按请复制本步';
  if (action.untilChanged) return '实测不支持保持到条件变化，请改用按住和松开操作';
  return '';
}

export function stepError(step: TrialStep, limits: DeviceLimits = v2Limits) {
  if (!step || typeof step !== 'object' || Object.keys(step).some((key) => !['action', 'waitMs', 'waitMaxMs'].includes(key)))
    return '步骤内容无效';
  if (!validTime(step.waitMs, step.waitMaxMs, 0, maxWait)) return '等待应为 0–10000 ms 的整数，且上限不能小于下限';
  if (!step.action || typeof step.action !== 'object') return '动作格式无效';
  if (step.action.kind === 'stroke') return parseTimedAction(step.action, limits);
  if (step.action.kind === 'state') {
    if (limits.stateLeaseMs <= 0) return '持续按住状态操作需要已握手 V3 设备';
    const parsed = parseStateAction(step.action);
    if (parsed.error) return parsed.error;
    if (!parsed.state!.keys.length && !parsed.state!.button) {
      // The empty state is the explicit all-release transition.
    }
    return '';
  }
  if (['press', 'release', 'releaseAll'].includes(String(step.action.kind))) {
    if (limits.stateLeaseMs <= 0) return '按住和松开操作需要已握手 V3 设备';
    return parseStateOperation(step.action).error ?? '';
  }
  return '动作格式无效';
}

function overlayProblem(gesture: Gesture, held: HeldState): string {
  if (!held.keys.length && !held.button) return '';
  const actionKeys = [...gesture.held, ...gesture.keys];
  if (actionKeys.some(isModifierKey)) return '保持状态时不可叠加修饰键';
  const overlap = actionKeys.find((key) => held.keys.includes(key));
  if (overlap) return `叠加动作与已按住键重复：${label(overlap)}`;
  if (held.keys.length + actionKeys.length > 6) return '叠加后同时按键超过 6 个';
  if (held.button && (gesture.button !== null || gesture.wheel !== 0 || gesture.pointer.kind !== 'current')) {
    return '按住鼠标按钮时不可同时执行其它鼠标或定位操作';
  }
  return '';
}

function gestureTemplate(gesture: Gesture): string {
  const pointer = gesture.pointer;
  const point = 'x' in pointer ? [pointer.kind, pointer.x, pointer.y] : [pointer.kind];
  return JSON.stringify([
    gesture.kind, gesture.keys, gesture.held, gesture.holdMs, gesture.leadMs, gesture.tailMs,
    gesture.twice, gesture.button, gesture.wheel, point,
  ]);
}

function stateTemplate(state: HeldState): string {
  return JSON.stringify(['state', state.keys, state.button]);
}

interface PlanCheck { error?: string }

function analyzePlan(steps: TrialStep[], limits: DeviceLimits, durationMs?: number): PlanCheck {
  if (!Array.isArray(steps) || !steps.length || steps.length > limits.maxActions)
    return { error: `每次测试需要 1–${limits.maxActions} 步` };
  if (durationMs !== undefined) {
    if (limits.stateLeaseMs <= 0) return { error: 'V2 设备不支持自定义总时长' };
    if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > limits.maxRunMs)
      return { error: `总时长应为 1000–${limits.maxRunMs} ms 的整数` };
  }

  let held = emptyState();
  let timeline = 0;
  let segment = 0;
  const templates = new Set<string>();
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    const prefix = `第 ${index + 1} 步 · `;
    const shallow = stepError(step, limits);
    if (shallow) return { error: prefix + shallow };
    const wait = step.waitMaxMs ?? step.waitMs;
    if (held.keys.length || held.button) {
      segment += wait;
      if (segment > limits.maxHoldMs)
        return { error: prefix + `连续保持 ${segment} ms，超过上限 ${limits.maxHoldMs} ms；切换按键但不彻底松开不会重置 30 秒保险` };
    }
    timeline += wait;
    const action = step.action;
    if (action.kind === 'state' || action.kind === 'press' || action.kind === 'release' || action.kind === 'releaseAll') {
      let next: HeldState;
      if (action.kind === 'state') {
        const parsed = parseStateAction(action);
        if (parsed.error) return { error: prefix + parsed.error };
        if (!parsed.state!.keys.length && !parsed.state!.button && !held.keys.length && !held.button)
          return { error: prefix + '重复的松开状态，当前已经全部松开' };
        if (parsed.state!.button && held.button && parsed.state!.button !== held.button)
          return { error: prefix + `请先松开${buttons[held.button]}，再按住${buttons[parsed.state!.button]}` };
        if (sameState(held, parsed.state!)) return { error: prefix + '重复的按住状态：这一步没有改变当前状态' };
        next = parsed.state!;
      } else {
        const parsed = parseStateOperation(action);
        if (parsed.error) return { error: prefix + parsed.error };
        try {
          next = applyNormalizedOperation(held, parsed.operation!);
        } catch (reason) {
          return { error: prefix + String(reason instanceof Error ? reason.message : reason) };
        }
      }
      const previousEmpty = !held.keys.length && !held.button;
      if (!next.keys.length && !next.button) {
        segment = 0;
      } else if (previousEmpty) {
        segment = 0;
      }
      held = next;
      const template = stateTemplate(held);
      templates.add(template);
      if (templates.size > limits.maxPatterns)
        return { error: prefix + `累计超过 ${limits.maxPatterns} 种不同动作模板，相同动作可以重复` };
      continue;
    }

    const gesture = action;
    const overlay = overlayProblem(gesture, held);
    if (overlay) return { error: prefix + overlay };
    const budget = longestMs(gesture) + motionMs(gesture);
    if (held.keys.length || held.button) {
      segment += budget;
      if (segment > limits.maxHoldMs)
        return { error: prefix + `连续保持 ${segment} ms，超过上限 ${limits.maxHoldMs} ms` };
    }
    timeline += budget;
    templates.add(gestureTemplate(gesture));
    if (templates.size > limits.maxPatterns)
      return { error: prefix + `累计超过 ${limits.maxPatterns} 种不同动作模板，相同动作可以重复` };
  }

  if (held.keys.length || held.button)
    return { error: `最后仍有按住状态（${describeHeldState(held)}），请添加明确的松开操作` };
  if (limits.stateLeaseMs > 0) {
    const duration = durationMs ?? DEFAULT_DURATION_MS;
    const budget = duration - 1000;
    if (timeline > budget)
      return { error: `本轮计划最长约 ${timeline} ms，超过总时长 ${duration} ms 预留 1000 ms 后的预算 ${budget} ms` };
  } else if (timeline > limits.maxRunMs - 1000) {
    return { error: `请缩短本轮时长，含定位预留最多 ${(limits.maxRunMs - 1000) / 1000} 秒` };
  }
  return {};
}

export function planError(steps: TrialStep[], limits: DeviceLimits = v2Limits, durationMs?: number) {
  return analyzePlan(steps, limits, durationMs).error ?? '';
}

export function newStep(waitMs = 0): TrialStep {
  return { waitMs, action: { ...baseGesture({ kind: 'keyTap', key: 'Space', holdMs: 60 }), keys: [] } };
}

export function sampleSteps(): TrialStep[] {
  return [300, 200].map((waitMs) => ({
    waitMs,
    action: baseGesture({ kind: 'keyTap', key: 'Space', holdMs: 60 }),
  }));
}

export const estimate = (steps: TrialStep[], limits: DeviceLimits = v2Limits) =>
  steps.reduce((sum, step) => sum + (step.waitMaxMs ?? step.waitMs) +
    (step.action.kind === 'stroke' ? longestMs(step.action) + motionMs(step.action) : 0), 0);

export const planLabel = (steps: TrialStep[], limits: DeviceLimits = v2Limits) => milliseconds(
  steps.reduce((sum, step) => sum + step.waitMs +
    (step.action.kind === 'stroke' ? totalMs(step.action) + motionMs(step.action) : 0), 0),
  estimate(steps, limits),
);

export const hasRanges = (steps: TrialStep[]) => steps.some((step) =>
  step.waitMaxMs !== undefined || (step.action.kind === 'stroke' &&
    (step.action.holdMaxMs !== undefined || step.action.afterMs !== undefined || step.action.afterMaxMs !== undefined)));

export const stepLabel = (step: TrialStep, limits: DeviceLimits = v2Limits) => {
  if (step.action.kind === 'state') {
    const parsed = parseStateAction(step.action);
    return parsed.error ? '待配置' : describeHeldState(parsed.state!);
  }
  if (step.action.kind === 'press' || step.action.kind === 'release' || step.action.kind === 'releaseAll') {
    const parsed = parseStateOperation(step.action);
    return parsed.error ? '待配置' : describeStateOperation(parsed.operation!);
  }
  return problem(step.action, limits) ? '待配置' : describeGesture(step.action);
};

/** Compile editor deltas to absolute state actions. Without draw, worst-case values are used. */
export function compileTrial(
  steps: TrialStep[],
  limits: DeviceLimits = v2Limits,
  draw: Draw = () => 1 - Number.EPSILON,
): CompiledTrial {
  const error = planError(steps, limits, limits.stateLeaseMs > 0 ? limits.maxRunMs : undefined);
  if (error) throw Error(error);
  let held = emptyState();
  const compiled: WireTrialStep[] = [];
  const states: HeldState[] = [];
  for (const step of steps) {
    const waitMs = sampleMs(step.waitMs, step.waitMaxMs, draw);
    const action = step.action;
    if (action.kind === 'state' || action.kind === 'press' || action.kind === 'release' || action.kind === 'releaseAll') {
      if (action.kind === 'state') {
        held = parseStateAction(action).state!;
      } else {
        held = applyNormalizedOperation(held, parseStateOperation(action).operation!);
      }
      compiled.push({ waitMs, action: { kind: 'state', keys: [...held.keys], button: held.button } });
    } else {
      const resolved = resolveGesture(action, draw, limits).action;
      compiled.push({ waitMs, action: resolved });
    }
    states.push(cloneState(held));
  }
  return { steps: compiled, states };
}

export function trialStates(steps: TrialStep[], limits: DeviceLimits = v3Limits): HeldState[] {
  try {
    return compileTrial(steps, limits).states;
  } catch {
    return [];
  }
}

export function heldStateAt(steps: readonly WireTrialStep[], count: number): HeldState {
  let held = emptyState();
  for (let index = 0; index < Math.min(count, steps.length); index++) {
    const action = steps[index].action;
    if (action.kind === 'state') {
      const parsed = parseStateAction(action);
      if (!parsed.error) held = parsed.state!;
    }
  }
  return cloneState(held);
}

/** Fold the prefix before an editor step, tolerating a still-incomplete current step. */
export function heldStateBefore(steps: readonly TrialStep[], count: number): HeldState {
  let held = emptyState();
  for (let index = 0; index < Math.min(count, steps.length); index++) {
    const action = steps[index].action;
    if (action.kind === 'state') {
      const parsed = parseStateAction(action);
      if (!parsed.error) held = parsed.state!;
    } else if (action.kind === 'press' || action.kind === 'release' || action.kind === 'releaseAll') {
      const parsed = parseStateOperation(action);
      if (!parsed.error) {
        try { held = applyNormalizedOperation(held, parsed.operation!); } catch { /* keep last valid state */ }
      }
    }
  }
  return cloneState(held);
}

function reportedState(value: unknown): HeldState | null {
  if (!isRecord(value) || !Array.isArray(value.keys)) return null;
  const keys = parseKeys(value.keys);
  const button = parseButton(value.button);
  if (keys.error || button.error) return null;
  return { keys: keys.keys!, button: button.button ?? null };
}

/** Compute the held set expected at a status, preferring a native-reported state. */
export function heldStateForStatus(
  steps: readonly WireTrialStep[],
  status: Pick<TrialStatus, 'phase' | 'step'> & { state?: HeldState },
): HeldState {
  const native = reportedState(status.state);
  if (native) return native;
  if (status.phase === 'stopped') return emptyState();
  if (status.phase === 'completed') return heldStateAt(steps, steps.length);
  if (status.phase === 'waiting') return heldStateAt(steps, Math.max(0, status.step - 1));
  if (status.phase === 'running') return heldStateAt(steps, Math.max(0, status.step));
  return emptyState();
}

export const exeName = (t: Target) => t.path.split(/[\\/]/).at(-1) || t.path;
export function windowMatches(t: Target, query: string) {
  return [exeName(t), String(t.pid), t.title].some((value) => value.toLowerCase().includes(query.trim().toLowerCase()));
}

export function readTrial(
  storage: Pick<Storage, 'getItem'>,
  key: string,
  limits: DeviceLimits = v2Limits,
): TrialStep[] | null {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return [newStep()];
    const steps = JSON.parse(raw);
    return planError(steps, limits, limits.stateLeaseMs > 0 ? limits.maxRunMs : undefined) ? null : steps;
  } catch { return null; }
}

export function readTrialDuration(
  storage: Pick<Storage, 'getItem'>,
  key: string,
  limits: DeviceLimits = v2Limits,
): number {
  const fallback = Math.min(DEFAULT_DURATION_MS, limits.maxRunMs);
  try {
    const raw = storage.getItem(key + ':duration');
    if (raw === null) return fallback;
    const value = JSON.parse(raw);
    return Number.isInteger(value) && value >= 1000 && value <= limits.maxRunMs ? value : fallback;
  } catch { return fallback; }
}

export function stepCopy(steps: TrialStep[], index: number, duplicate: boolean, limits: DeviceLimits = v2Limits): TrialStep[] {
  if (steps.length >= limits.maxActions || !steps[index]) return steps;
  const next = steps.slice();
  const copy = duplicate ? structuredClone(steps[index]) : newStep(200);
  if (duplicate && index === 0 && copy.waitMaxMs === undefined) copy.waitMs = 200;
  next.splice(index + 1, 0, copy);
  return next;
}

export function requestFor(
  serial: string,
  steps: TrialStep[],
  external: boolean,
  target?: Target,
  draw?: Draw,
  limits: DeviceLimits = v2Limits,
  durationMs?: number,
): TrialRequest {
  if (!/^[0-9a-f]{16}$/i.test(serial)) throw Error('请选择开发板');
  const error = planError(steps, limits, durationMs);
  if (error) throw Error(error);
  if (external && !target) throw Error('请先选择目标进程的具体窗口');
  const destination: TrialDestination = external && target ? { kind: 'window', target } : { kind: 'pad' };
  const compiled = compileTrial(steps, limits, draw ?? Math.random);
  const request: TrialRequest = { serial, steps: compiled.steps, destination: structuredClone(destination) };
  if (limits.stateLeaseMs > 0) request.durationMs = durationMs ?? DEFAULT_DURATION_MS;
  return request;
}

/** Native Rust owns every interval. The browser only checks status and renews the lease. */
export class TrialSession {
  private id = '';
  private stopped = false;
  private started = false;
  private invoke: NativeInvoke;
  constructor(invoke: NativeInvoke) { this.invoke = invoke; }
  private poll(cancel: boolean) {
    return this.invoke<TrialStatus>('vision_pico_trial_status', { id: this.id, cancel });
  }
  async stop() {
    this.stopped = true;
    if (this.id) await this.poll(true).catch(() => {});
  }
  async run(request: TrialRequest, publish: (state: TrialStatus) => void) {
    if (this.started || this.stopped) throw Error('本轮已经结束，请重新确认');
    this.started = true;
    try {
      this.id = await this.invoke<string>('vision_pico_trial_start', { request: structuredClone(request) });
      if (!this.id) throw Error('没有收到测试编号');
      for (;;) {
        const state = await this.poll(this.stopped);
        if (!this.stopped || state.done) publish(state);
        if (state.done) { this.id = ''; return state; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      if (this.id) await this.stop();
      this.id = '';
    }
  }
}
