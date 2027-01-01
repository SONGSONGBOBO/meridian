import {
  ACTION_TTL_MS,
  PROTOCOL_VERSION,
  FrameDecoder,
  bytesToHex,
  describeSafeAction,
  encodeFrame,
  randomProtocolHex,
  validateFramePayload,
  validatePointClick,
  validateSafeGameAction,
} from './protocol.ts';
import type { Capability, DeviceAction, FrameTypeName, PointClick, ProtocolFrame, SafeGameAction } from './protocol.ts';
import { MockPicoChannel } from './transport.ts';
import type { Clock, PicoDeviceInfo, SerialChannel } from './transport.ts';

export const HANDSHAKE_TIMEOUT_MS = 1_500;
export const ACK_TIMEOUT_MS = 1_200;

export interface ActionAck {
  accepted: boolean;
  seq: number;
  token: string;
  sentAt: number;
  receivedAt: number;
  notAfter: number;
}

export interface ProtocolTraceStep {
  direction: 'host' | 'pico';
  type: FrameTypeName;
  seq: number;
  summary: string;
  hex: string;
}

export interface ProtocolSimulation {
  accepted: boolean;
  action: SafeGameAction;
  device: PicoDeviceInfo;
  steps: ProtocolTraceStep[];
}

interface PendingWelcome {
  kind: 'welcome';
  session: string;
  nonce: string;
  resolve: (device: PicoDeviceInfo) => void;
  reject: (error: Error) => void;
}

interface PendingAction {
  kind: 'action';
  session: string;
  seq: number;
  token: string;
  sentAt: number;
  notAfter: number;
  resolve: (ack: ActionAck) => void;
  reject: (error: Error) => void;
}

type PendingOperation = PendingWelcome | PendingAction;

export interface SerialSessionOptions {
  requestPointClick?: boolean;
  onDisconnect?: () => void;
  onStatus?: (state: 'ready' | 'busy' | 'fault', seq: number) => void;
  now?: Clock;
  tokenFactory?: () => string;
  sessionIdFactory?: () => string;
  handshakeTimeoutMs?: number;
  ackTimeoutMs?: number;
}

export class SerialProtocolSession {
  channel: SerialChannel;
  now: Clock;
  tokenFactory: () => string;
  sessionIdFactory: () => string;
  handshakeTimeoutMs: number;
  ackTimeoutMs: number;
  decoder = new FrameDecoder();
  unsubscribe: () => void;
  pending: PendingOperation | null = null;
  ready = false;
  inFlight = false;
  disposed = false;
  nextSeq = 1;
  device: PicoDeviceInfo | null = null;
  sessionId = '';
  nonce = '';
  private cancelExchange?: (error: Error) => void;
  private lastStatus = 0;
  private pointing: boolean;
  private statusListener?: SerialSessionOptions['onStatus'];
  private unsubscribeDisconnect?: () => void;

  constructor(channel: SerialChannel, options: SerialSessionOptions = {}) {
    this.channel = channel;
    this.pointing = !!options.requestPointClick;
    this.statusListener = options.onStatus;
    this.now = options.now ?? (() => Date.now());
    this.tokenFactory = options.tokenFactory ?? (() => randomProtocolHex(16));
    this.sessionIdFactory = options.sessionIdFactory ?? (() => randomProtocolHex(8));
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.ackTimeoutMs = options.ackTimeoutMs ?? ACK_TIMEOUT_MS;
    this.unsubscribe = channel.subscribe((chunk) => this.handleChunk(chunk));
    this.unsubscribeDisconnect = channel.onDisconnect?.(() => {
      if (this.disposed) return;
      this.disarm();
      options.onDisconnect?.();
    });
  }

  handleChunk(chunk: Uint8Array): void {
    if (this.disposed) return;
    let frames: ProtocolFrame[] = [];
    try {
      frames = this.decoder.push(chunk);
    } catch {
      return;
    }
    for (const frame of frames) this.handleFrame(frame);
  }

  handleFrame(frame: ProtocolFrame): void {
    if (this.disposed || validateFramePayload(frame) !== null) return;
    if (frame.type === 'status') {
      if (!this.ready || !this.device?.capabilities.includes('status') ||
          frame.payload.session !== this.sessionId || frame.seq <= this.lastStatus) return;
      this.lastStatus = frame.seq;
      const state = frame.payload.state as 'ready' | 'busy' | 'fault';
      if (state !== 'ready') this.disarm();
      this.statusListener?.(state, frame.seq);
      return;
    }
    const pending = this.pending;
    if (!pending) return;
    if (pending.kind === 'welcome') {
      if (frame.type !== 'welcome' || frame.seq !== 0) return;
      if (frame.payload.session !== pending.session || frame.payload.nonce !== pending.nonce) return;
      this.pending = null;
      const capabilities = frame.payload.capabilities as Capability[];
      const device: PicoDeviceInfo = {
        device: String(frame.payload.device),
        firmware: String(frame.payload.firmware),
        capabilities: [...capabilities],
        session: pending.session,
        nonce: pending.nonce,
      };
      this.device = device;
      this.lastStatus = 0;
      this.ready = true;
      this.nextSeq = 1;
      pending.resolve(device);
      return;
    }
    if (frame.type !== 'ack' && frame.type !== 'nack') return;
    if (
      frame.payload.session !== pending.session ||
      frame.seq !== pending.seq ||
      frame.payload.seq !== pending.seq ||
      frame.payload.token !== pending.token
    ) {
      return;
    }
    this.pending = null;
    if (frame.type === 'ack') {
      const receivedAt = this.now();
      if (receivedAt > pending.notAfter || receivedAt < pending.sentAt) {
        this.ready = false;
        pending.reject(new Error('Pico 2 应答已过期'));
        return;
      }
      pending.resolve({
        accepted: true,
        seq: pending.seq,
        token: pending.token,
        sentAt: pending.sentAt,
        receivedAt,
        notAfter: pending.notAfter,
      });
      return;
    }
    const reason = String(frame.payload.reason ?? 'rejected');
    this.ready = false;
    pending.reject(new Error(`Pico 2 拒绝动作：${reason}`));
  }

  async handshake(): Promise<PicoDeviceInfo> {
    if (this.disposed) throw new Error('连接已断开');
    if (this.ready) throw new Error('Pico 2 已完成握手');
    if (this.cancelExchange) throw new Error('已有握手或动作等待应答');
    const sessionId = this.sessionIdFactory();
    const nonce = randomProtocolHex(16);
    const encoded = encodeFrame('hello', 0, {
      protocol: PROTOCOL_VERSION,
      session: sessionId,
      nonce,
      capabilities: this.pointing ? ['keyTap', 'mouseClick', 'pointClick'] : ['keyTap', 'mouseClick'],
    });
    this.sessionId = sessionId;
    this.nonce = nonce;
    return this.exchange<PicoDeviceInfo>(encoded, this.handshakeTimeoutMs, 'Pico 2 握手超时，请检查设备固件与连接',
      (resolve, reject) => ({ kind: 'welcome', session: sessionId, nonce, resolve, reject }));
  }

  // The deadline and disarm cover both directions. An early reply cannot
  // release the single-flight lock while Web Serial is still writing.
  private async exchange<T>(
    bytes: Uint8Array, timeout: number, message: string,
    pending: (resolve: (value: T) => void, reject: (error: Error) => void) => PendingOperation,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        this.cancelExchange = reject;
        timer = setTimeout(() => reject(new Error(message)), timeout);
      });
      const reply = new Promise<T>((resolve, reject) => {
        this.pending = pending(resolve, reject);
      });
      const [value] = await Promise.race([cancelled, Promise.all([reply, this.channel.write(bytes)])]);
      if (this.disposed || !this.ready) throw new Error('动作连接已解除武装');
      return value;
    } catch (error) {
      this.ready = false;
      throw error;
    } finally {
      clearTimeout(timer);
      this.cancelExchange = undefined;
      this.pending = null;
      this.inFlight = false;
    }
  }

  supports(action: DeviceAction): boolean {
    return !!this.device && (action.kind !== 'pointClick' || this.pointing) &&
      this.device.capabilities.includes(action.kind);
  }

  async sendAction(action: SafeGameAction): Promise<ActionAck> {
    const safe = validateSafeGameAction(action);
    if (!safe) throw new Error('动作不在受限白名单内');
    return this.transmit(safe);
  }

  async sendPointClick(action: PointClick): Promise<ActionAck> {
    const point = validatePointClick(action);
    if (!point || !this.pointing) throw new Error('未启用定位点击或坐标无效');
    return this.transmit(point);
  }

  private async transmit(safeAction: DeviceAction): Promise<ActionAck> {
    if (this.disposed) throw new Error('连接已断开');
    if (!this.ready || !this.device) throw new Error('Pico 2 尚未握手就绪');
    if (this.cancelExchange || this.inFlight) throw new Error('已有动作正在等待 ACK，不会排队或自动重试');
    if (!this.supports(safeAction)) throw new Error('Pico 2 固件未声明支持此动作');
    const sessionId = this.sessionId;
    const issuedAt = this.now();
    const notAfter = issuedAt + ACTION_TTL_MS;
    const seq = this.nextSeq;
    this.nextSeq += 1;
    if (this.nextSeq > 0xffff) {
      this.ready = false;
      throw new Error('动作序号已耗尽，请重新连接');
    }
    const token = this.tokenFactory();
    if (!/^[0-9a-f]{32}$/.test(token)) throw new Error('一次性令牌生成失败');
    const encoded = encodeFrame(safeAction.kind === 'pointClick' ? 'point' : 'action', seq, {
      protocol: PROTOCOL_VERSION,
      session: sessionId,
      seq,
      token,
      issuedAt,
      notAfter,
      action: safeAction,
    });
    this.inFlight = true;
    return this.exchange<ActionAck>(encoded, this.ackTimeoutMs, 'Pico 2 ACK 超时，连接已解除武装，不会自动重试',
      (resolve, reject) => ({
        kind: 'action', session: sessionId, seq, token, sentAt: issuedAt, notAfter, resolve, reject,
      }));
  }

  disarm(): void {
    this.ready = false;
    this.inFlight = false;
    this.pending = null;
    this.cancelExchange?.(new Error('动作连接已解除武装'));
  }

  async disconnect(): Promise<void> {
    this.disposed = true;
    this.disarm();
    this.unsubscribe();
    this.unsubscribeDisconnect?.();
    await this.channel.close();
  }
}

function frameSummary(frame: ProtocolFrame): string {
  if (frame.type === 'hello') {
    return `HELLO 会话 ${String(frame.payload.session)}，请求 keyTap/mouseClick`;
  }
  if (frame.type === 'welcome') {
    return `WELCOME ${String(frame.payload.device)}，能力 ${(frame.payload.capabilities as string[]).join('+')}`;
  }
  if (frame.type === 'action') {
    const action = validateSafeGameAction(frame.payload.action);
    return `ACTION 序号 ${frame.seq}，${action ? describeSafeAction(action) : '受限动作'}`;
  }
  if (frame.type === 'ack') return `ACK 序号 ${frame.seq}，Pico 2 已接受单次动作（模拟）`;
  return `NACK 序号 ${frame.seq}，${String(frame.payload.reason ?? 'rejected')}`;
}

export async function simulateProtocolSession(
  action: SafeGameAction,
  options: { now?: Clock; token?: string; sessionId?: string } = {},
): Promise<ProtocolSimulation> {
  const safeAction = validateSafeGameAction(action);
  if (!safeAction) throw new Error('动作不在受限白名单内');
  const now = options.now ?? (() => Date.now());
  const channel = new MockPicoChannel({ now });
  const session = new SerialProtocolSession(channel, {
    now,
    tokenFactory: () => options.token ?? '10000000000000000000000000000001',
    sessionIdFactory: () => options.sessionId ?? 'sim00001',
    handshakeTimeoutMs: 250,
    ackTimeoutMs: 250,
  });
  const device = await session.handshake();
  const ack = await session.sendAction(safeAction);
  const steps: ProtocolTraceStep[] = channel.traceEvents.map((entry) => ({
    direction: entry.direction,
    type: entry.frame.type,
    seq: entry.frame.seq,
    summary: frameSummary(entry.frame),
    hex: bytesToHex(entry.bytes),
  }));
  await session.disconnect();
  return { accepted: ack.accepted, action: safeAction, device, steps };
}

export function protocolReplaySummary(simulation: ProtocolSimulation): string[] {
  return simulation.steps.map(
    (step) => `${step.direction === 'host' ? '主机 → Pico 2' : 'Pico 2 → 主机'} ${step.summary}`,
  );
}
