import { MAX_OBSERVATION_AGE_MS } from '../actions/model.ts';
import { actionSignature, describeSafeAction, type SerialChannel } from '../actions/serial.ts';
import { capabilityLabels, openFactoryDriver, requiredCapabilities,
  type DeviceSummary, type DriverMode, type FactoryDriver, type Receipt } from './driver.ts';
import { matchesSize, type Aim, type Size } from './calibration.ts';
import { needsTakeover } from '../safety.ts';
import { LocalDriver, type LocalBinding } from '../pico/driver.ts';
import { displayed } from '../pico/gestures.ts';
import { v2Limits, type DeviceLimits } from '../pico/capabilities.ts';
import type { Observation } from '../types';
import type { AnalyzedFrame } from '../recognition/capture';
import type { RunJournal } from './review/journal.ts';
import { END, MAX_STEPS, RUN_MS, STOP, resolveExit } from './flow.ts';
import { HOLD_MIN_DETECTION_HZ, HOLD_RECOMMENDED_DETECTION_HZ } from './holdCadence.ts';
import { sameStep, type Inspector, type Program, type Step } from './workflow.ts';

export { MAX_STEPS, RUN_MS };
export const VERIFY_MS = 5_000;
export const HOLD_PROGRESS_MS = 5_000;
export const RENEW_FRAME_MAX_AGE_MS = 250;

export interface Input {
  local?: LocalBinding;
  image?: AnalyzedFrame | null;
  dimensions?: Size | null;
  running: boolean;
  live: boolean;
  hasLiveTrack?: () => boolean;
  checkingText: boolean;
  frameId: number;
  observation: Observation | null;
  holdCadenceBlocked?: boolean;
}

type Phase = 'connecting' | 'ready' | 'watch' | 'sending' | 'verify' | 'holding' | 'complete' | 'stopped';
type Mode = DriverMode;

export interface Report {
  approving?: boolean;
  phase: Phase;
  mode: Mode;
  detail: string;
  sent: number;
  verified: number;
  acknowledged: number;
  device?: DeviceSummary;
  lastAck?: Receipt;
  heartbeat?: number;
  lastAim?: Aim;
  limit: number;
  durationMs: number;
  limits: DeviceLimits;
  renewals: number;
  index: number;
  visited: number[];
  history: { frame: number; detail: string; index: number }[];
}

export function finished(report: Report) {
  return report.phase === 'complete' || report.phase === 'stopped';
}

export function inputError(input: Input, program: Program, mode: Mode, now: number): string {
  const { observation, running, live, frameId } = input;
  if (needsTakeover(observation, program.classes)) return '需要人工接管';
  if (!running || (mode === 'pico' && !live)) return '识别会话已结束或来源不可用';
  if (mode === 'pico' && !input.hasLiveTrack?.()) return '共享已中断，请重新授权';
  if (mode === 'pico' && input.local && (!input.local.captureId || !input.local.serial || !input.image?.nativeFrame ||
      input.image.frameId !== frameId || input.image.capturedAt !== observation?.capturedAt || (program.calibration && !input.local.size))) {
    return '请确认本机设备和新鲜的同帧画面';
  }
  if (program.calibration && !matchesSize(program.calibration.source, input.dimensions)) {
    return '采集尺寸与标定不一致，请重新标定';
  }
  if (!observation || !Number.isSafeInteger(frameId) || frameId < 1) return '缺少完整识别帧';
  if (program.settings.requireIdentity && !Number.isInteger(observation.selfIndex)) return '角色身份丢失或已切换，请重新确认';
  const captured = observation.capturedAt;
  if (captured === undefined || !Number.isFinite(captured) ||
      now < captured || now - captured > MAX_OBSERVATION_AGE_MS) return '识别画面已过期';
  return '';
}

function sameLimits(a: DeviceLimits, b: DeviceLimits) {
  return a.maxActions === b.maxActions && a.maxRunMs === b.maxRunMs &&
    a.maxHoldMs === b.maxHoldMs && a.maxPatterns === b.maxPatterns &&
    a.stateLeaseMs === b.stateLeaseMs;
}

function sameOptionalLimits(a: DeviceLimits | undefined, b: DeviceLimits | undefined) {
  return !!a && !!b ? sameLimits(a, b) : a === b;
}

export function budgetProblem(limits: DeviceLimits, limit: number, durationMs: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.maxActions) return '动作次数无效';
  if (!Number.isInteger(durationMs) || durationMs < 1_000 || durationMs > limits.maxRunMs) return '本轮时长无效';
  if (limits.stateLeaseMs <= 0 && durationMs !== RUN_MS) return '当前设备版本保持 30 秒固定上限';
  return '';
}

export function programBudget(program: Program) {
  const limits = program.limits ?? v2Limits;
  const nodeMs = Math.max(0, ...(program.plan?.nodes.map((node) => node.seconds * 1_000) ?? []));
  const durationMs = limits.stateLeaseMs > 0
    ? Math.min(limits.maxRunMs, Math.max(RUN_MS, nodeMs))
    : RUN_MS;
  const limit = Math.min(limits.maxActions, Math.max(MAX_STEPS, program.plan?.longest ?? 1));
  return { limit, durationMs, limits: { ...limits } };
}

export function maxActionUses(program: Program): Record<string, number> | undefined {
  const plan = program.plan;
  if (!plan || plan.nodes.some((node) => node.kind === 'cast')) return undefined;
  const signatures = [...new Set(program.actions.map(actionSignature))];
  const zero = () => Object.fromEntries(signatures.map((signature) => [signature, 0])) as Record<string, number>;
  const reachable: (Record<string, number> | undefined)[] = Array(plan.nodes.length);
  reachable[0] = zero();
  const maximum = zero();
  for (let index = 0; index < plan.nodes.length; index++) {
    const before = reachable[index];
    if (!before) continue;
    const after = { ...before };
    const node = plan.nodes[index];
    if (node.kind === 'respond') {
      const signature = actionSignature(node.action);
      after[signature] = (after[signature] ?? 0) + 1;
    }
    for (const signature of signatures) {
      maximum[signature] = Math.max(maximum[signature] ?? 0, after[signature] ?? 0);
    }
    const exits = [node.next];
    if ('otherwise' in node) exits.push(node.otherwise);
    for (const exit of exits) {
      const destination = resolveExit(plan.nodes, index, exit);
      if (typeof destination !== 'number') continue;
      const next = reachable[destination] ?? zero();
      reachable[destination] = Object.fromEntries(signatures.map((signature) =>
        [signature, Math.max(next[signature] ?? 0, after[signature] ?? 0)]));
    }
  }
  return maximum;
}

function sameHoldIntent(before: Step, next: Step) {
  if (actionSignature(before.action) !== actionSignature(next.action) ||
      before.kind !== next.kind || before.identity !== next.identity) return false;
  if (before.targetId !== undefined || next.targetId !== undefined) return before.targetId === next.targetId;
  if (before.anchors.length !== next.anchors.length) return false;
  return before.anchors.every((box, index) => {
    const other = next.anchors[index];
    return box.classId === other.classId &&
      Math.abs(box.x - other.x) <= Math.max(box.w, other.w) * 0.75 &&
      Math.abs(box.y - other.y) <= Math.max(box.h, other.h) * 0.75;
  });
}

/** One connection, one immutable recipe, one authorization. Never queue or replay a frame. */
export class FactoryRun {
  private program: Program;
  private inspect: Inspector;
  private notify: (report: Report) => void;
  private now: () => number;
  private driver: FactoryDriver | null = null;
  private input: Input | null = null;
  private armedAt = 0;
  private enteredAt = 0;
  private branchExit: string | null = null;
  private lockedTarget?: number;
  private journal?: RunJournal;
  private lastFrame = 0;
  private capturedAt = 0;
  private candidate: Step | null = null;
  private hits = 0;
  private pending: Step | null = null;
  private holding: Step | null = null;
  private holdStartedAt = 0;
  private holdProgressAt = 0;
  private holdReference: Step | null = null;
  private acceptedAt = 0;
  private localApproved = false;
  private durationMs = RUN_MS;
  private limits: DeviceLimits;
  private fixedLimits?: DeviceLimits;
  private renewals = 0;
  private binding?: Pick<LocalBinding, 'captureId' | 'serial'> & { limits?: DeviceLimits };
  report: Report;

  constructor(program: Program, mode: Mode, notify: (report: Report) => void, now = Date.now,
    journal?: RunJournal, fixedLimits?: DeviceLimits) {
    this.journal = journal;
    this.program = program;
    this.inspect = program.openStream();
    this.notify = notify;
    this.now = now;
    this.fixedLimits = fixedLimits && { ...fixedLimits };
    this.limits = { ...(fixedLimits ?? program.limits ?? v2Limits) };
    this.report = {
      mode, phase: 'connecting', detail: '正在连接', sent: 0, verified: 0, limit: 0,
      durationMs: RUN_MS, limits: { ...this.limits }, renewals: 0, history: [],
      index: 0, visited: [], acknowledged: 0,
    };
  }

  private publish(phase: Phase, detail: string) {
    if (finished(this.report)) return;
    const history = this.report.detail === detail ? this.report.history :
      [...this.report.history, { frame: this.lastFrame, detail, index: this.report.index }].slice(-30);
    this.report = { ...this.report, phase, detail, history };
    if (finished(this.report)) {
      const driver = this.driver;
      this.driver = null;
      if (this.report.device) this.report.device = { ...this.report.device, connected: false };
      this.input = null;
      this.pending = this.candidate = this.holding = null;
      this.holdReference = null;
      this.inspect = this.program.inspect;
      if (driver) void driver.close().catch(() => undefined);
    }
    this.journal?.event(this.report, this.lastFrame, this.now());
    if (finished(this.report)) this.journal = undefined;
    this.notify(this.report);
  }

  stop(reason = '已停止，已请求清空本轮状态') {
    const detail = this.holding && !reason.includes('请求停止')
      ? reason + '，已请求停止并清空保持状态' : reason;
    if (detail.includes('人工接管')) this.journal?.restrict();
    this.publish('stopped', detail);
  }

  private get node() {
    return this.program.plan?.nodes[this.report.index];
  }

  private programFits(limits: DeviceLimits) {
    const plan = this.program.plan;
    if (!plan) return true;
    return plan.longest <= limits.maxActions &&
      plan.nodes.every((node) => node.seconds * 1_000 <= limits.maxRunMs);
  }

  private advance(exit: string, evidence: string) {
    const plan = this.program.plan!;
    const { index, visited } = this.report;
    const next = resolveExit(plan.nodes, index, exit);
    this.report = { ...this.report, visited: [...visited, index] };
    if (next === STOP) return this.stop(evidence + '，按分支停止');
    if (next === END) return this.publish('complete', '流程完成 · ' + evidence);
    if (next <= index || !plan.nodes[next]) return this.stop('无效的流程连接');
    this.publish('watch', evidence + '，进入第 ' + (next + 1) + ' 步');
    if (finished(this.report)) return;
    this.candidate = null;
    this.hits = 0;
    this.branchExit = null;
    this.enteredAt = this.now();
    this.report = { ...this.report, index: next };
    const node = plan.nodes[next];
    if ((node.kind === 'cast' || node.kind === 'respond') && this.report.sent >= this.report.limit) {
      return this.stop('本轮动作次数已用完，未执行「' + node.title + '」');
    }
    this.publish('watch', '等待「' + node.title + '」的新画面');
  }

  /** The mock path constructs its own in-memory channel even if a port was supplied. */
  async connect(input: Input, request?: () => Promise<SerialChannel>) {
    if (this.input || finished(this.report)) return;
    this.input = input;
    if (this.report.mode === 'pico' && input.local && input.holdCadenceBlocked) {
      this.stop('持续保持需至少 ' + HOLD_MIN_DETECTION_HZ + ' Hz 检测频率，低于要求不能开始真实授权；请先调为 ' +
        HOLD_RECOMMENDED_DETECTION_HZ + ' Hz');
      return;
    }
    if (input.local && this.report.mode === 'pico') {
      this.binding = {
        captureId: input.local.captureId,
        serial: input.local.serial,
        limits: input.local.limits && { ...input.local.limits },
      };
    }
    this.lastFrame = input.frameId;
    this.capturedAt = input.observation?.capturedAt ?? 0;
    if (!this.check()) return;
    if (this.program.inspect(input.observation!).decision.kind === 'stop') {
      this.stop('当前画面不允许启动');
      return;
    }
    this.notify(this.report);
    try {
      const pointing = !!this.program.calibration;
      const lost = (reason: string) => this.stop(reason);
      const beat = (heartbeat: number) => {
        if (finished(this.report) || heartbeat === this.report.heartbeat) return;
        this.report = { ...this.report, heartbeat };
        this.notify(this.report);
      };
      const driver = this.report.mode === 'pico' && input.local ? new LocalDriver(input.local, lost, beat) :
        await openFactoryDriver(this.report.mode, this.now, pointing, lost, beat, request);
      if (!this.check()) {
        await driver.close();
        return;
      }
      this.driver = driver;
      const device = await driver.connect();
      if (driver !== this.driver || !this.check()) return;
      const limits = this.report.mode === 'mock'
        ? { ...(this.fixedLimits ?? this.program.limits ?? v2Limits) }
        : this.report.mode === 'pico' && input.local
          ? { ...(device.limits ?? v2Limits) }
          : { ...v2Limits };
      this.limits = limits;
      this.report = { ...this.report, device, limits: { ...limits } };
      const missing = requiredCapabilities(this.program.actions, pointing)
        .filter((capability) => !device.capabilities.includes(capability));
      if (missing.length) {
        this.stop('固件缺少所需能力「' + missing.map((key) => capabilityLabels[key]).join('、') + '」，已断开');
        return;
      }
      const holds = this.report.mode === 'pico' && !!input.local && this.program.actions.some((action) =>
        (input.local?.bindings?.[actionSignature(action)] as { untilChanged?: boolean } | undefined)
          ?.untilChanged === true);
      if (holds && (this.limits.stateLeaseMs <= 0 || !device.capabilities.includes('heldState'))) {
        this.stop('已选动作启用了保持至条件变化，但实际设备不具备 V3 heldState 能力，已断开');
        return;
      }
      if (!this.programFits(this.limits)) {
        this.stop('流程预算超过当前设备能力，已断开');
        return;
      }
      this.publish('ready', (driver.authorize ? '自检通过 ' : '已连接 ') + device.device + '，等待本轮授权');
    } catch (error) {
      this.stop(input.local ? '本机设备自检失败。' + String(error) :
        this.program.calibration ? '连接或握手失败，请检查设备及 pointClick 固件支持' : '连接或握手失败，请检查设备并重新授权');
    }
  }

  async requestArm(limit: number, durationMs = Math.min(RUN_MS, this.limits.maxRunMs)) {
    if (this.report.phase !== 'ready' || !this.driver || this.report.approving || !this.check()) return;
    if (this.report.mode === 'pico' && this.input?.local && this.input.holdCadenceBlocked) {
      this.stop('持续保持需至少 ' + HOLD_MIN_DETECTION_HZ + ' Hz 检测频率，低于要求不能开始真实授权；请先调为 ' +
        HOLD_RECOMMENDED_DETECTION_HZ + ' Hz');
      return;
    }
    const invalid = budgetProblem(this.limits, limit, durationMs);
    if (invalid) return this.stop(invalid);
    const driver = this.driver;
    if (!driver.authorize) return this.arm(limit, durationMs);
    this.report = { ...this.report, approving: true };
    this.publish('ready', '确认后请在 10 秒内切到目标窗口。切走即停止');
    try {
      await driver.authorize(this.program.actions, limit, durationMs, maxActionUses(this.program));
      if (driver !== this.driver || !this.check()) return;
      this.localApproved = true;
      this.report = { ...this.report, approving: false,
        device: this.report.device && { ...this.report.device, connected: true } };
      this.arm(limit, durationMs);
    } catch (error) {
      this.stop(String(error));
    }
  }

  arm(limit: number, durationMs = Math.min(RUN_MS, this.limits.maxRunMs)) {
    if (this.report.phase !== 'ready' || !this.driver || !this.check()) return;
    if (this.report.mode === 'pico' && this.input?.local && this.input.holdCadenceBlocked) {
      this.stop('持续保持需至少 ' + HOLD_MIN_DETECTION_HZ + ' Hz 检测频率，低于要求不能开始真实授权；请先调为 ' +
        HOLD_RECOMMENDED_DETECTION_HZ + ' Hz');
      return;
    }
    if (this.driver.authorize && !this.localApproved) return this.stop('缺少本机授权');
    const invalid = budgetProblem(this.limits, limit, durationMs);
    if (invalid) {
      this.stop(invalid);
      return;
    }
    this.armedAt = this.now();
    this.durationMs = durationMs;
    this.renewals = 0;
    this.journal?.start(this.armedAt, this.lastFrame, this.capturedAt, this.input?.dimensions);
    this.enteredAt = this.armedAt;
    this.inspect = this.program.openStream();
    this.report = { ...this.report, limit, durationMs, renewals: 0 };
    this.publish('watch', '等待授权后采集的新画面');
  }

  /** Also called from a wall clock watchdog when no more frames arrive. */
  check(): boolean {
    if (!this.input || finished(this.report)) return false;
    if (this.report.mode === 'pico' && (this.input.local?.captureId !== this.binding?.captureId ||
        this.input.local?.serial !== this.binding?.serial ||
        !sameOptionalLimits(this.input.local?.limits, this.binding?.limits))) {
      this.stop('本机设备或窗口已更换，请重新授权');
      return false;
    }
    const now = this.now();
    if (this.journal && needsTakeover(this.input.observation, this.program.classes)) this.journal.restrict();
    const error = inputError(this.input, this.program, this.report.mode, now) ||
      (this.report.device && this.driver?.health());
    if (error) this.stop(error);
    else if (this.report.limit && (now < this.armedAt || now - this.armedAt >= this.durationMs)) {
      this.stop(this.holding ? '本轮已达到时限，已请求停止并清空持续状态' : '已达到本轮时限');
    } else if (this.holding && (now < this.holdStartedAt ||
      now - this.holdStartedAt >= this.limits.maxHoldMs)) {
      this.stop('持续保持达到 ' + (this.limits.maxHoldMs / 1_000) + ' 秒上限，已请求停止并清空状态');
    } else if (this.holding && !this.holding.final &&
      (now < this.holdProgressAt || now - this.holdProgressAt >= HOLD_PROGRESS_MS)) {
      this.stop('持续移动在 ' + (HOLD_PROGRESS_MS / 1_000) + ' 秒内没有新的预期进展，已请求停止并清空状态');
    } else if (this.report.limit && this.node &&
      (now < this.enteredAt || now - this.enteredAt >= this.node.seconds * 1_000)) {
      this.stop(this.holding ? '持续保持步骤「' + this.node.title + '」超时，已请求停止并清空状态'
        : '步骤「' + this.node.title + '」超时，停止且不会重试');
    } else if (!this.holding && this.report.phase === 'verify' && now - this.acceptedAt >= VERIFY_MS) {
      this.stop('未观察到预期结果，已停止且不会重试');
    }
    return !finished(this.report);
  }

  private async renewHold(input: Input) {
    const driver = this.driver;
    const nativeFrame = input.image?.nativeFrame;
    if (!driver?.renew || !input.image || input.image.frameId !== input.frameId ||
        input.image.capturedAt !== input.observation?.capturedAt ||
        !Number.isSafeInteger(nativeFrame) || nativeFrame === undefined || nativeFrame <= 0) {
      this.stop('续持缺少完整同帧画面，已请求停止并清空状态');
      return;
    }
    if (!this.check()) return;
    try {
      await driver.renew(nativeFrame);
      if (this.driver !== driver || finished(this.report) || !this.holding) return;
      if (!this.check()) return;
      this.renewals++;
      this.report = { ...this.report, renewals: this.renewals };
    } catch (error) {
      if (finished(this.report)) return;
      const message = error instanceof Error && error.message ? error.message : '续期失败';
      this.stop(message + '，已请求停止并清空状态');
    }
  }

  async observe(input: Input, onFrame?: (result: ReturnType<Inspector>) => void) {
    if (!this.input || finished(this.report)) return;
    this.input = input;
    if (!this.check()) return;
    const { frameId, observation, checkingText } = input;
    if (this.holding && checkingText) {
      this.stop('持续保持缺少完整的新画面，已请求停止并清空状态');
      return;
    }
    if (!observation || checkingText || frameId === this.lastFrame) return;
    const captured = observation.capturedAt!;
    if (frameId < this.lastFrame || captured <= this.capturedAt ||
        captured - this.capturedAt > MAX_OBSERVATION_AGE_MS) {
      this.stop('画面中断或时间顺序异常');
      return;
    }
    this.lastFrame = frameId;
    this.capturedAt = captured;
    // A slow inference started before authorization cannot seed target IDs.
    const beforeEntry = this.report.limit > 0 && captured <= this.enteredAt;
    const result = (beforeEntry ? this.program.inspect : this.inspect)(observation, this.report.index);
    const { decision, view } = result;
    if (this.report.limit && !beforeEntry) this.journal?.frame(input, result, this.report, this.now());
    onFrame?.(result);
    if (decision.kind === 'stop') {
      this.stop(decision.reason);
      return;
    }
    if (!this.report.limit || beforeEntry || this.report.phase === 'sending') return;

    if (this.holding) {
      const held = this.holding;
      if (captured <= this.acceptedAt) return;
      if (this.now() < captured || this.now() - captured > RENEW_FRAME_MAX_AGE_MS) {
        this.stop('续持画面已不新鲜，已请求停止并清空保持状态');
        return;
      }
      if (held.final && held.verify(view)) {
        this.report = { ...this.report, verified: this.report.verified + 1 };
        if (this.node) this.report = { ...this.report, visited: [...this.report.visited, this.report.index] };
        const plan = this.program.plan;
        const next = plan && this.node ? resolveExit(plan.nodes, this.report.index, this.node.next) : END;
        if (!this.node || next === END) {
          this.publish('complete', '持续保持已观察到预期结果，本轮完成并已请求停止');
        } else if (next === STOP) {
          this.stop('持续保持已观察到预期结果，按分支停止并已请求停止');
        } else {
          this.stop('持续保持已观察到本步结果，但第一版在保持条件结束后结束整轮；后续节点未执行，已请求停止');
        }
        return;
      }
      if (decision.kind === 'action' && sameHoldIntent(held, decision.step)) {
        if (!held.final) {
          const reference = this.holdReference ?? held;
          if (reference.verify(view)) {
            this.holdProgressAt = this.now();
            this.holdReference = decision.step;
          }
        }
        await this.renewHold(input);
        return;
      } else {
        const reason = decision.kind === 'action' ? '动作意图或目标已变化'
          : held.final ? '条件中断或目标丢失' : '移动方向或条件已变化';
        this.stop('持续保持条件已变化并停止本轮：' + reason + '，未确认结果，已请求停止并清空状态');
      }
      return;
    }

    if (this.pending) {
      const previous = this.pending;
      if (captured <= this.acceptedAt) return;
      if (!previous.final && previous.targetId && view.combat?.target &&
          view.combat.target.id !== previous.targetId) {
        this.stop('已失去原目标 #' + previous.targetId + '，停止复核');
        return;
      }
      if (!previous.verify(view)) return;
      this.pending = null;
      this.report = { ...this.report, verified: this.report.verified + 1 };
      const confirmed = previous.kind === 'turn' ? '已复核转身' : '已复核移动';
      if (previous.final && this.node) this.advance(this.node.next, '已复核 · ' + previous.expected);
      else if (previous.final) this.publish('complete', '已复核 · ' + previous.expected);
      else if (this.report.sent >= this.report.limit) this.stop(confirmed + '，动作次数已用完');
      else this.publish('watch', confirmed + '，重新判断位置');
      return;
    }

    if (decision.kind === 'advance') {
      this.hits = this.branchExit === decision.exit ? this.hits + 1 : 1;
      this.branchExit = decision.exit;
      if (this.hits >= this.program.stableFrames) this.advance(decision.exit, decision.reason);
      else this.publish('watch', decision.reason + ' · ' + this.hits + '/' + this.program.stableFrames + ' 帧');
      return;
    }
    if (decision.kind !== 'action') {
      this.candidate = null;
      this.branchExit = null;
      this.hits = 0;
      this.publish('watch', decision.reason);
      return;
    }
    const { step } = decision;
    if (this.node && this.lockedTarget && step.targetId !== this.lockedTarget) {
      this.stop('原目标 #' + this.lockedTarget + ' 已丢失，停止后续动作');
      return;
    }
    // Keep checking visual results and stop conditions during the gap. A frame
    // captured before it ended can never be queued as a later action.
    const interval = this.report.lastAck?.intervalMs ?? 0;
    if (interval && captured <= this.acceptedAt + interval) {
      this.candidate = null;
      this.hits = 0;
      this.publish('watch', '等待释放后间隔结束，再用新画面判断');
      return;
    }
    if (!this.candidate || !sameStep(this.candidate, step)) {
      this.candidate = step;
      this.hits = 0;
    }
    this.hits++;
    if (this.hits < this.program.stableFrames) {
      this.publish('watch', decision.reason + ' · ' + this.hits + '/' + this.program.stableFrames + ' 帧');
      return;
    }

    const driver = this.driver;
    if (!driver || !this.program.actions.some((a) => actionSignature(a) === actionSignature(step.action)) ||
        this.report.sent >= this.report.limit || !this.check()) {
      this.stop('设备或授权动作不匹配');
      return;
    }
    this.candidate = null;
    this.hits = 0;
    this.lockedTarget = step.targetId;
    this.report = { ...this.report, sent: this.report.sent + 1, lastAim: step.aim };
    const label = input.local && this.report.mode === 'pico' ?
      (driver.nextLabel?.(step.action) ?? displayed(input.local.bindings, step.action, this.limits)) : step.aim ? '定位到 (' + step.aim.pixel.x + ', ' + step.aim.pixel.y + ') ' +
      describeSafeAction(step.action).replace('当前指针位置', '') : describeSafeAction(step.action);
    this.publish('sending', (step.label ? step.label + ' · ' : '') + label + '，等待 ACK');
    try {
      const ack = await driver.send(step.action, step.aim, input.image?.nativeFrame);
      if (this.driver !== driver || !this.check()) return;
      this.acceptedAt = this.now();
      if (ack.held) {
        this.holding = step;
        this.holdStartedAt = this.acceptedAt;
        this.holdProgressAt = this.acceptedAt;
        this.holdReference = step;
        this.pending = null;
        this.renewals = 0;
        this.report = {
          ...this.report, acknowledged: this.report.acknowledged + 1, lastAck: ack, renewals: 0,
        };
        this.publish('holding', '持续保持已提交，等待新画面续期或条件变化');
        return;
      }
      this.report = { ...this.report, acknowledged: this.report.acknowledged + 1, lastAck: ack };
      this.pending = step;
      this.publish('verify', '设备已接收，等待' + step.expected);
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('Pico 2 ') ? error.message : '动作未获确认';
      this.stop(message + '，已断开且不会重试');
    }
  }
}
