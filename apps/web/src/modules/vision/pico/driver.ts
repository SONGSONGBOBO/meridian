import type { FactoryDriver, Receipt } from '../factory/driver.ts';
import { actionSignature, type Capability, type SafeGameAction } from '../actions/serial.ts';
import {
  buttons, describeGesture, keyLabels, mapped, resolveGesture, totalMs, motionMs,
  type Bindings, type Gesture,
} from './gestures.ts';
import type { Draw } from './timing.ts';
import { limitsFor, v2Limits, v3Limits, type DeviceLimits } from './capabilities.ts';
import type { Aim, Size } from '../factory/calibration.ts';

export interface Board { port: string; serial: string; hid: boolean }
export interface Probe {
  device: Board;
  firmware: string;
  latencyMs: number;
  capabilities: Capability[];
  limits?: DeviceLimits;
}
interface DeviceState { ready: boolean; stopped: boolean; message: string; heartbeat: number }
export type NativeInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface LocalBinding {
  captureId: string; serial: string; invoke: NativeInvoke;
  bindings?: Bindings;
  size?: Size | null;
  limits?: DeviceLimits;
}

export interface StateAction {
  kind: 'state';
  keys: string[];
  button: string | null;
}

type GrantedAction = SafeGameAction | Gesture | StateAction;
interface AuthorizedStep {
  action: GrantedAction;
  intervalMs: number;
  slot: number;
  reused?: boolean;
}

const DEFAULT_RUN_MS = 30_000;
const STATE_LEASE_MARGIN_MS = 150;
const MODIFIER_KEY = /^(Shift|Control|Alt)(Left|Right)$/;

function sameLimits(a: DeviceLimits, b: DeviceLimits) {
  return a.maxActions === b.maxActions && a.maxRunMs === b.maxRunMs &&
    a.maxHoldMs === b.maxHoldMs && a.maxPatterns === b.maxPatterns &&
    a.stateLeaseMs === b.stateLeaseMs;
}

function validLimits(value: DeviceLimits | undefined): value is DeviceLimits {
  return !!value && Object.values(value).every(Number.isInteger) &&
    value.maxActions > 0 && value.maxRunMs >= 1_000 && value.maxHoldMs > 0 &&
    value.maxPatterns > 0 && value.stateLeaseMs >= 0;
}

function marksHold(g: Gesture | SafeGameAction): g is Gesture & { untilChanged: true } {
  return g.kind === 'stroke' && (g as Gesture).untilChanged === true;
}

function wireGesture(action: Gesture): Gesture {
  const copy = structuredClone(action) as Gesture & { untilChanged?: boolean };
  delete copy.untilChanged;
  return copy;
}

export function stateActionFor(g: Gesture): StateAction {
  if (!marksHold(g)) throw Error('当前映射未启用保持至条件变化');
  if (!Array.isArray(g.keys) || !Array.isArray(g.held) || g.held.length || g.leadMs || g.tailMs ||
      g.twice || g.wheel !== 0 || g.pointer.kind !== 'current' || g.holdMaxMs !== undefined ||
      g.afterMaxMs !== undefined || (g.afterMs ?? 0) !== 0 || g.keys.length > 6) {
    throw Error('保持至条件变化仅支持静态非修饰键或一个鼠标按钮');
  }
  if (g.keys.length) {
    if (g.button !== null || g.keys.some((key) => MODIFIER_KEY.test(key))) {
      throw Error('保持至条件变化仅支持静态非修饰键，不能同时按鼠标或修饰键');
    }
    return { kind: 'state', keys: [...g.keys], button: null };
  }
  if (typeof g.button !== 'string' || !Object.hasOwn(buttons, g.button)) {
    throw Error('保持至条件变化需要一个鼠标按钮或至少一个静态非修饰键');
  }
  return { kind: 'state', keys: [], button: g.button };
}

function samePrepared(a: { action: GrantedAction; intervalMs: number },
  b: { action: GrantedAction; intervalMs: number }) {
  return a.intervalMs === b.intervalMs && JSON.stringify(a.action) === JSON.stringify(b.action);
}

/** Resolve every possible occurrence before asking for approval. The original
 * action signature still identifies a logical action, even when the duration varies. */
export function prepareGrant(actions: readonly SafeGameAction[], bindings: Bindings | undefined,
  limit: number, draw?: Draw, limits: DeviceLimits = v2Limits,
  uses?: Readonly<Record<string, number>>) {
  if (!validLimits(limits) || !Number.isInteger(limit) || limit < 1 ||
      limit > limits.maxActions || !actions.length)
    throw Error('本轮授权动作或次数无效');
  const choices = new Map<string, AuthorizedStep[]>();
  const templates: AuthorizedStep[] = [];
  const drafts: {
    id: string;
    gesture: Gesture | SafeGameAction;
    hold: boolean;
    combinations: number;
    occurrences: number;
  }[] = [];
  const seen = new Set<string>();
  for (const original of actions) {
    const id = actionSignature(original);
    if (seen.has(id)) continue;
    seen.add(id);
    const g = mapped(bindings, original, limits);
    const hold = marksHold(g);
    if (hold && limits.stateLeaseMs <= 0)
      throw Error('当前设备版本不支持保持至条件变化');
    const combinations = hold ? 1 : g.kind === 'stroke'
      ? ((g.holdMaxMs ?? g.holdMs) - g.holdMs + 1) * ((g.afterMaxMs ?? g.afterMs ?? 0) - (g.afterMs ?? 0) + 1)
      : 1;
    const occurrences = Math.max(1, Math.min(limit, Math.floor(uses?.[id] ?? limit)));
    drafts.push({ id, gesture: g, hold, combinations, occurrences });
  }
  if (drafts.length > limits.maxPatterns)
    throw Error('本轮授权动作超过 ' + limits.maxPatterns + ' 个动作模板，请减少不同动作');
  let pools: number[];
  if (limits.stateLeaseMs > 0) {
    pools = drafts.map(() => 1);
    let remaining = limits.maxPatterns - drafts.length;
    while (remaining > 0) {
      let allocated = false;
      for (let index = 0; index < drafts.length && remaining > 0; index++) {
        const draft = drafts[index];
        const cap = Math.min(draft.combinations, draft.occurrences);
        if (pools[index] < cap) {
          pools[index]++;
          remaining--;
          allocated = true;
        }
      }
      if (!allocated) break;
    }
  } else {
    const required = drafts.reduce((sum, draft) => sum + Math.min(limit, draft.combinations), 0);
    if (required > limits.maxPatterns)
      throw Error('本轮随机时序可能超过 ' + limits.maxPatterns +
        ' 个动作模板，请减少本轮授权次数或启用随机的动作数');
    pools = drafts.map((draft) => draft.combinations === 1 || draft.hold ? 1 : limit);
  }
  for (const [index, draft] of drafts.entries()) {
    const { id, gesture: g, hold, combinations, occurrences } = draft;
    const prepared: AuthorizedStep[] = [];
    const pool = pools[index];
    const reused = !hold && combinations > 1 && occurrences > pool;
    const sampled = hold || combinations === 1 ? 1 : (limits.stateLeaseMs > 0 ? pool : limit);
    for (let n = 0; n < sampled; n++) {
      const resolved = hold
        ? { action: stateActionFor(g as Gesture & { untilChanged: true }), intervalMs: 0 }
        : g.kind === 'stroke'
          ? (() => {
              const value = resolveGesture(g, draw, limits);
              return { action: wireGesture(value.action), intervalMs: value.intervalMs };
            })()
          : { action: { ...g }, intervalMs: 0 };
      // Identical samples may share a firmware slot. A second occurrence still
      // consumes its own sequence number and cannot be replayed.
      const same = prepared.find((value) => samePrepared(value, resolved));
      const value = same ?? { ...resolved, slot: templates.length, ...(reused ? { reused: true } : {}) };
      if (!same) templates.push(value);
      prepared.push(value);
    }
    const next: AuthorizedStep[] = [];
    for (let n = 0; n < limit; n++) next.push(prepared[n % prepared.length]);
    choices.set(id, next);
  }
  return {
    choices,
    templates,
    reused: drafts.some((draft, index) => !draft.hold && draft.combinations > 1 &&
      draft.occurrences > pools[index]),
  };
}

export class LocalDriver implements FactoryDriver {
  private binding: LocalBinding;
  private lost: (reason: string) => void;
  private heartbeat: (seq: number) => void;
  private now: () => number;
  private limits: DeviceLimits = v2Limits;
  private capabilities: Capability[] = [];
  private connected = false;
  private id = '';
  private timer?: ReturnType<typeof setTimeout>;
  private heldTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private halted = false;
  private issuing = false;
  private active = false;
  private failure = '';
  private lastPoll = 0;
  private lastFrame = 0;
  private nextSeq = 1;
  private approved = new Map<string, AuthorizedStep[]>();
  private timed = false;
  private reusedTemplates = false;
  private inFlight = false;
  private held?: {
    action: StateAction;
    epoch: number;
    lastFrame: number;
    startedAt: number;
    grantedAt: number;
  };
  private heldEpoch = 0;
  private renewChain: Promise<void> = Promise.resolve();
  private stopPromise?: Promise<void>;

  constructor(binding: LocalBinding, lost: (reason: string) => void, heartbeat: (seq: number) => void,
    now: () => number = () => performance.now()) {
    this.binding = {
      ...binding,
      bindings: structuredClone(binding.bindings),
      size: binding.size && { ...binding.size },
      limits: binding.limits && { ...binding.limits },
    };
    this.lost = lost;
    this.heartbeat = heartbeat;
    this.now = now;
    this.limits = binding.limits && validLimits(binding.limits) ? { ...binding.limits } : v2Limits;
  }

  private stateGuardMs() {
    return this.limits.stateLeaseMs > 0
      ? Math.max(1, this.limits.stateLeaseMs - STATE_LEASE_MARGIN_MS) : 0;
  }

  async connect() {
    const { invoke, serial } = this.binding;
    const device = await invoke<Probe>('vision_pico_probe', { serial });
    if (this.closed || device.device.serial !== serial || !device.device.hid)
      throw Error('请选择本机动作固件');
    const actual = limitsFor({
      firmware: device.firmware,
      capabilities: device.capabilities,
      limits: device.limits,
    });
    const requested = this.binding.limits;
    if (requested) {
      if (!validLimits(requested) || !(sameLimits(requested, v2Limits) || sameLimits(requested, v3Limits)))
        throw Error('所选设备能力配置无效');
      if (requested.maxActions > actual.maxActions || requested.maxRunMs > actual.maxRunMs ||
          requested.maxHoldMs > actual.maxHoldMs || requested.maxPatterns > actual.maxPatterns ||
          requested.stateLeaseMs > actual.stateLeaseMs) {
        this.failure = 'Pico 2 实际设备能力低于所选版本，请重新核对';
        throw Error(this.failure);
      }
      this.limits = requested.stateLeaseMs > 0 ? { ...actual } : { ...v2Limits };
    } else {
      this.limits = { ...v2Limits };
    }
    this.capabilities = [...device.capabilities];
    this.connected = true;
    return {
      device: '本机 ' + device.device.port + ' · ' + serial.slice(-4),
      firmware: device.firmware,
      capabilities: device.capabilities,
      limits: { ...this.limits },
      connected: false,
    };
  }

  private check(state: DeviceState) {
    if (this.halted) throw Error(this.failure || '本机授权已停止');
    if (state.stopped || (this.active && !state.ready)) throw Error(state.message || '设备已断开');
    this.lastPoll = performance.now();
    if (state.heartbeat) this.heartbeat(state.heartbeat);
  }

  async authorize(actions: readonly SafeGameAction[], limit: number,
    durationMs = DEFAULT_RUN_MS, uses?: Readonly<Record<string, number>>) {
    if (this.closed || this.halted || this.id || this.issuing)
      throw Error('本轮已结束或正在确认');
    if (!Number.isInteger(limit) || limit < 1 || limit > this.limits.maxActions)
      throw Error('本轮授权动作或次数无效');
    if (this.limits.stateLeaseMs <= 0) {
      if (durationMs !== DEFAULT_RUN_MS) throw Error('当前设备版本保持 30 秒固定上限');
    } else if (!Number.isInteger(durationMs) || durationMs < 1_000 || durationMs > this.limits.maxRunMs) {
      throw Error('本轮时长无效');
    }
    const holds = actions.some((action) => {
      const mappedGesture = this.binding.bindings?.[actionSignature(action)];
      return !!mappedGesture && marksHold(mappedGesture);
    });
    if (holds) {
      if (this.limits.stateLeaseMs <= 0)
        throw Error('保持至条件变化需要选择 V3 设备与 heldState 能力');
      if (!this.connected || !this.capabilities.includes('heldState'))
        throw Error('尚未核对 V3 设备的 heldState 能力');
    }
    this.issuing = true;
    const { invoke, captureId, serial } = this.binding;
    const plan = prepareGrant(actions, this.binding.bindings, limit, undefined, this.limits, uses);
    this.approved = plan.choices;
    this.timed = plan.templates.some((template) => template.intervalMs !== 0);
    this.reusedTemplates = plan.reused;
    const id = await invoke<string>('vision_pico_begin', {
      request: {
        captureId, serial, actions: plan.templates.map((template) => template.action), limit,
        ...(durationMs !== DEFAULT_RUN_MS ? { durationMs } : {}),
        ...(this.timed ? { intervals: plan.templates.map((template) => template.intervalMs) } : {}),
      },
    });
    if (this.closed || this.halted) {
      await invoke('vision_pico_stop', { id });
      throw Error('本轮授权已过期');
    }
    this.id = id;
    const started = performance.now();
    while (!this.closed && !this.halted && performance.now() - started < 12_000) {
      const state = await invoke<DeviceState>('vision_pico_poll', { id });
      if (this.closed) break;
      this.check(state);
      if (state.ready) {
        this.active = true;
        this.schedule();
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
    }
    throw Error('未能在时限内确认目标窗口');
  }

  private schedule() {
    if (this.closed || this.halted) return;
    this.timer = setTimeout(async () => {
      try {
        const state = await this.binding.invoke<DeviceState>('vision_pico_poll', { id: this.id });
        if (this.closed || this.halted) return;
        this.check(state);
        this.schedule();
      } catch (error) {
        if (!this.closed && !this.halted) {
          this.failure = String(error);
          this.lost(this.failure);
        }
      }
    }, 100);
  }

  private stopDevice() {
    if (this.stopPromise) return this.stopPromise;
    if (!this.id) return Promise.resolve();
    this.stopPromise = this.binding.invoke('vision_pico_stop', { id: this.id })
      .then(() => undefined).catch(() => undefined);
    return this.stopPromise;
  }

  private clearHeldTimer() {
    if (this.heldTimer !== undefined) clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
  }

  private clearHeld() {
    this.heldEpoch++;
    this.clearHeldTimer();
    this.held = undefined;
  }

  private haltHeld(reason: string, notify = true) {
    if (this.closed) return;
    this.halted = true;
    this.active = false;
    this.failure = 'Pico 2 ' + reason;
    this.clearHeld();
    void this.stopDevice();
    if (notify) this.lost(this.failure);
  }

  private failHeld(reason: string): never {
    this.haltHeld(reason);
    throw Error(reason);
  }

  private armHeldTimer() {
    this.clearHeldTimer();
    const held = this.held;
    if (!held || this.closed || this.halted) return;
    const guard = this.stateGuardMs();
    const remaining = Math.min(
      guard - (this.now() - held.grantedAt),
      this.limits.maxHoldMs - (this.now() - held.startedAt),
    );
    if (remaining <= 0) {
      this.haltHeld(this.now() - held.startedAt >= this.limits.maxHoldMs
        ? '持续保持达到上限，已请求停止' : '持续状态缺少新鲜画面续期，已请求停止');
      return;
    }
    this.heldTimer = setTimeout(() => {
      if (this.closed || this.halted || this.held?.epoch !== held.epoch) return;
      if (this.now() - held.startedAt >= this.limits.maxHoldMs) {
        this.haltHeld('持续保持达到上限，已请求停止');
      } else if (this.now() - held.grantedAt >= guard) {
        this.haltHeld('持续状态缺少新鲜画面续期，已请求停止');
      } else {
        this.armHeldTimer();
      }
    }, Math.max(1, remaining));
  }

  private beginHeld(action: StateAction, frame: number) {
    const now = this.now();
    this.clearHeldTimer();
    this.heldEpoch++;
    this.held = {
      action: structuredClone(action),
      epoch: this.heldEpoch,
      lastFrame: frame,
      startedAt: now,
      grantedAt: now,
    };
    this.armHeldTimer();
  }

  async renew(frame: number): Promise<void> {
    if (this.closed || this.halted || !this.held || !this.id)
      throw Error('当前没有可续期的持续状态');
    if (!Number.isSafeInteger(frame) || frame <= 0) this.failHeld('续期画面编号无效');
    const task = this.renewChain.catch(() => undefined).then(async () => {
      if (this.closed || this.halted) throw Error('本轮已停止');
      const held = this.held;
      if (!held || (held.action.keys.length === 0 && held.action.button === null))
        throw Error('当前没有可续期的持续状态');
      if (frame <= held.lastFrame) this.failHeld('旧帧不能续持，已请求停止');
      if (this.now() - held.grantedAt >= this.stateGuardMs())
        this.failHeld('持续状态续期超时，已请求停止');
      await this.binding.invoke<void>('vision_pico_renew', { id: this.id, frame });
      if (this.closed || this.halted || this.held?.epoch !== held.epoch) return;
      if (this.now() - held.grantedAt >= this.stateGuardMs())
        this.failHeld('续期回执过迟，已请求停止');
      held.lastFrame = frame;
      held.grantedAt = this.now();
      this.armHeldTimer();
    });
    this.renewChain = task;
    await task;
  }

  health() {
    if (this.failure) return this.failure;
    if (this.halted) return '本机授权已停止';
    if (this.closed) return '本机设备已断开';
    if (this.held) {
      if (this.now() - this.held.startedAt >= this.limits.maxHoldMs)
        return '持续保持达到上限，已请求停止';
      if (this.now() - this.held.grantedAt >= this.stateGuardMs())
        return '持续状态续期超时，已请求停止';
    }
    return this.active && performance.now() - this.lastPoll > 550 ? '本机设备状态过期' : '';
  }

  nextLabel(action: SafeGameAction) {
    const next = this.approved.get(actionSignature(action))?.[0];
    if (!next) return undefined;
    if (next.action.kind === 'state') {
      const keys = next.action.keys.map((key) => keyLabels[key] ?? key).join('+');
      const button = next.action.button ? buttons[next.action.button as keyof typeof buttons] : '';
      return '保持 ' + (keys || button) + ' 至条件变化';
    }
    if (next.action.kind !== 'stroke') return undefined;
    return describeGesture(next.action) + (next.intervalMs ? ' · 释放后至少等 ' + next.intervalMs + ' ms' : '') +
      (this.reusedTemplates ? ' · 复用预批准模板' : '');
  }

  async send(action: SafeGameAction, aim?: Aim, frame?: number): Promise<Receipt> {
    const choices = this.approved.get(actionSignature(action));
    const selected = choices?.[0];
    const allowed = selected?.action;
    if (this.health() || this.inFlight || !this.active || !allowed || !selected || !choices ||
        !Number.isSafeInteger(frame) || frame === undefined || frame <= this.lastFrame)
      throw Error('Pico 2 本机画面或动作无效');
    const point = allowed.kind === 'stroke' && allowed.pointer.kind === 'recognition';
    const size = this.binding.size;
    if (point !== !!aim || (point && (!size || !aim || ![aim.absolute.x, aim.absolute.y].every(
      n => Number.isInteger(n) && n >= 0 && n <= 32767))))
      throw Error('Pico 2 定位画面与授权不匹配');
    const timeout = allowed.kind === 'state' ? 900 :
      allowed.kind === 'stroke' ? totalMs(allowed) + motionMs(allowed) + 800 : 900;
    this.lastFrame = frame;
    this.inFlight = true;
    const start = this.now();
    try {
      const seq = await this.binding.invoke<number>('vision_pico_send', {
        id: this.id, action: allowed, frame,
        ...(this.timed ? { timingSlot: selected.slot } : {}),
        aim: aim && size ? { ...aim.absolute, width: size.width, height: size.height } : null,
      });
      const elapsed = this.now() - start;
      if (this.closed || this.halted || seq !== this.nextSeq++ || elapsed >= timeout ||
          (allowed.kind === 'state' && elapsed >= this.stateGuardMs()))
        throw Error('回执无效');
      choices.shift();
      if (allowed.kind === 'state') {
        const active = allowed.keys.length > 0 || allowed.button !== null;
        if (active) this.beginHeld(allowed, frame);
        else this.clearHeld();
        return {
          seq, latencyMs: Math.round(elapsed),
          ...(selected.intervalMs ? { intervalMs: selected.intervalMs } : {}),
          held: active,
        };
      }
      return {
        seq, latencyMs: Math.round(elapsed),
        ...(selected.intervalMs ? { intervalMs: selected.intervalMs } : {}),
      };
    } catch (error) {
      if (!this.closed) {
        if (allowed.kind === 'state' || this.held) this.haltHeld('持续状态提交失败，已请求停止', false);
        this.failure = 'Pico 2 ' + String(error);
      }
      throw Error(this.failure || String(error));
    } finally {
      this.inFlight = false;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.halted = true;
    this.active = false;
    clearTimeout(this.timer);
    this.clearHeld();
    await this.stopDevice();
  }
}
