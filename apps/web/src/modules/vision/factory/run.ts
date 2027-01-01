import { MAX_OBSERVATION_AGE_MS } from '../actions/model.ts';
import { actionSignature, describeSafeAction, type SerialChannel } from '../actions/serial.ts';
import { capabilityLabels, openFactoryDriver, requiredCapabilities,
  type DeviceSummary, type DriverMode, type FactoryDriver, type Receipt } from './driver.ts';
import { matchesSize, type Aim, type Size } from './calibration.ts';
import { needsTakeover } from '../safety.ts';
import type { Observation } from '../types';
import type { AnalyzedFrame } from '../recognition/capture';
import type { RunJournal } from './review/journal.ts';
import { END, MAX_STEPS, RUN_MS, STOP, resolveExit } from './flow.ts';
import { sameStep, type Inspector, type Program, type Step } from './workflow.ts';

export { MAX_STEPS, RUN_MS };
export const VERIFY_MS = 5_000;

export interface Input {
  image?: AnalyzedFrame | null;
  dimensions?: Size | null;
  running: boolean;
  live: boolean;
  hasLiveTrack?: () => boolean;
  checkingText: boolean;
  frameId: number;
  observation: Observation | null;
}

type Phase = 'connecting' | 'ready' | 'watch' | 'sending' | 'verify' | 'complete' | 'stopped';
type Mode = DriverMode;

export interface Report {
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
  private acceptedAt = 0;
  report: Report;

  constructor(program: Program, mode: Mode, notify: (report: Report) => void, now = Date.now, journal?: RunJournal) {
    this.journal = journal;
    this.program = program;
    this.inspect = program.openStream();
    this.notify = notify;
    this.now = now;
    this.report = {
      mode, phase: 'connecting', detail: '正在连接', sent: 0, verified: 0, limit: 0, history: [],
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
      this.pending = this.candidate = null;
      this.inspect = this.program.inspect;
      if (driver) void driver.close().catch(() => undefined);
    }
    this.journal?.event(this.report, this.lastFrame, this.now());
    if (finished(this.report)) this.journal = undefined;
    this.notify(this.report);
  }

  stop(reason = '已停止，连接已解除') {
    if (reason.includes('人工接管')) this.journal?.restrict();
    this.publish('stopped', reason);
  }

  private get node() {
    return this.program.plan?.nodes[this.report.index];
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
      const driver = await openFactoryDriver(this.report.mode, this.now, pointing, (reason) => this.stop(reason),
        (heartbeat) => {
          if (finished(this.report)) return;
          this.report = { ...this.report, heartbeat };
          this.notify(this.report);
        }, request);
      if (!this.check()) {
        await driver.close();
        return;
      }
      this.driver = driver;
      const device = await driver.connect();
      if (driver !== this.driver || !this.check()) return;
      this.report = { ...this.report, device };
      const missing = requiredCapabilities(this.program.actions, pointing)
        .filter((capability) => !device.capabilities.includes(capability));
      if (missing.length) {
        this.stop('固件缺少所需能力「' + missing.map((key) => capabilityLabels[key]).join('、') + '」，已断开');
        return;
      }
      this.publish('ready', '已连接 ' + device.device + '，等待本轮授权');
    } catch {
      this.stop(this.program.calibration ? '连接或握手失败，请检查设备及 pointClick 固件支持' : '连接或握手失败，请检查设备并重新授权');
    }
  }

  arm(limit: number) {
    if (this.report.phase !== 'ready' || !this.driver || !this.check()) return;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STEPS) {
      this.stop('动作次数无效');
      return;
    }
    this.armedAt = this.now();
    this.journal?.start(this.armedAt, this.lastFrame, this.capturedAt, this.input?.dimensions);
    this.enteredAt = this.armedAt;
    this.inspect = this.program.openStream();
    this.report = { ...this.report, limit };
    this.publish('watch', '等待授权后采集的新画面');
  }

  /** Also called from a wall clock watchdog when no more frames arrive. */
  check(): boolean {
    if (!this.input || finished(this.report)) return false;
    const now = this.now();
    if (this.journal && needsTakeover(this.input.observation, this.program.classes)) this.journal.restrict();
    const error = inputError(this.input, this.program, this.report.mode, now) ||
      (this.report.device && this.driver?.health());
    if (error) this.stop(error);
    else if (this.report.limit && (now < this.armedAt || now - this.armedAt >= RUN_MS)) {
      this.stop('已达到本轮时限');
    } else if (this.report.limit && this.node &&
      (now < this.enteredAt || now - this.enteredAt >= this.node.seconds * 1_000)) {
      this.stop('步骤「' + this.node.title + '」超时，停止且不会重试');
    } else if (this.report.phase === 'verify' && now - this.acceptedAt >= VERIFY_MS) {
      this.stop('未观察到预期结果，已停止且不会重试');
    }
    return !finished(this.report);
  }

  async observe(input: Input, onFrame?: (result: ReturnType<Inspector>) => void) {
    if (!this.input || finished(this.report)) return;
    this.input = input;
    if (!this.check()) return;
    const { frameId, observation, checkingText } = input;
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
    const label = step.aim ? '定位到 (' + step.aim.pixel.x + ', ' + step.aim.pixel.y + ') ' +
      describeSafeAction(step.action).replace('当前指针位置', '') : describeSafeAction(step.action);
    this.publish('sending', (step.label ? step.label + ' · ' : '') + label + '，等待 ACK');
    try {
      const ack = await driver.send(step.action, step.aim);
      if (this.driver !== driver || !this.check()) return;
      this.report = { ...this.report, acknowledged: this.report.acknowledged + 1, lastAck: ack };
      this.acceptedAt = this.now();
      this.pending = step;
      this.publish('verify', '设备已接收，等待' + step.expected);
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('Pico 2 ') ? error.message : '动作未获确认';
      this.stop(message + '，已断开且不会重试');
    }
  }
}
