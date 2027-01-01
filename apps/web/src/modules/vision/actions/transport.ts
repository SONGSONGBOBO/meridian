import {
  FrameDecoder,
  MAX_ACTION_TTL_MS,
  PROTOCOL_VERSION,
  decodeFrame,
  encodeFrame,
  validateActionFramePayload,
  validateFramePayload,
  validatePointClick,
  validateSafeGameAction,
} from './protocol.ts';
import type { Capability, DeviceAction, ProtocolFrame } from './protocol.ts';

export const SERIAL_BAUD_RATE = 115200;

const HEX_TOKEN_PATTERN = /^[0-9a-f]{32}$/;

export type Clock = () => number;

export interface SerialChannel {
  readonly label: string;
  write(bytes: Uint8Array): Promise<void>;
  subscribe(handler: (chunk: Uint8Array) => void): () => void;
  onDisconnect?(handler: () => void): () => void;
  close(): Promise<void>;
}

export interface PicoDeviceInfo {
  device: string;
  firmware: string;
  capabilities: readonly Capability[];
  session: string;
  nonce: string;
}

export class MockPicoChannel implements SerialChannel {
  readonly label = '模拟 Pico 2（不连接硬件、不执行 HID）';
  readonly framesReceived: ProtocolFrame[] = [];
  readonly framesSent: ProtocolFrame[] = [];
  readonly hostBytes: Uint8Array[] = [];
  readonly deviceBytes: Uint8Array[] = [];
  readonly traceEvents: {
    direction: 'host' | 'pico';
    frame: ProtocolFrame;
    bytes: Uint8Array;
  }[] = [];
  acceptedActions: DeviceAction[] = [];
  private supported: readonly Capability[];
  private disconnectHandlers = new Set<() => void>();
  deviceInfo: PicoDeviceInfo | null = null;

  now: Clock;
  closed = false;
  session = '';
  nonce = '';
  lastSeq = 0;
  usedTokens = new Set<string>();
  handlers = new Set<(chunk: Uint8Array) => void>();
  decoder = new FrameDecoder();

  constructor(options: { now?: Clock; capabilities?: readonly Capability[] } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.supported = options.capabilities ?? ['keyTap', 'mouseClick', 'pointClick'];
  }

  onDisconnect(handler: () => void) {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  status(state: 'ready' | 'busy' | 'fault', seq: number) {
    const bytes = encodeFrame('status', seq, { protocol: PROTOCOL_VERSION, session: this.session, state });
    for (const handler of this.handlers) handler(bytes);
  }

  subscribe(handler: (chunk: Uint8Array) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('模拟串口已关闭');
    this.hostBytes.push(bytes.slice());
    const frames = this.decoder.push(bytes);
    const outgoing: Uint8Array[] = [];
    for (const frame of frames) {
      this.framesReceived.push(frame);
      this.traceEvents.push({ direction: 'host', frame, bytes: bytes.slice() });
      const response = this.respond(frame);
      if (response) outgoing.push(response);
    }
    if (outgoing.length > 0) {
      queueMicrotask(() => {
        if (this.closed) return;
        for (const response of outgoing) {
          this.deviceBytes.push(response.slice());
          const decoded = decodeFrame(response);
          this.framesSent.push(decoded);
          this.traceEvents.push({ direction: 'pico', frame: decoded, bytes: response.slice() });
          for (const handler of this.handlers) handler(response.slice());
        }
      });
    }
  }

  respond(frame: ProtocolFrame): Uint8Array | null {
    if (frame.type === 'hello') {
      if (validateFramePayload(frame) !== null) return null;
      this.session = String(frame.payload.session);
      this.nonce = String(frame.payload.nonce);
      this.lastSeq = 0;
      this.usedTokens.clear();
      this.acceptedActions = [];
      const requested = frame.payload.capabilities as string[];
      const capabilities = this.supported.filter((c) => c === 'status' || requested.includes(c));
      if (!capabilities.length) return null;
      this.deviceInfo = {
        device: 'pico2-mock',
        firmware: 'sim-1',
        capabilities,
        session: this.session,
        nonce: this.nonce,
      };
      return encodeFrame('welcome', 0, {
        protocol: PROTOCOL_VERSION,
        session: this.session,
        nonce: this.nonce,
        device: this.deviceInfo.device,
        firmware: this.deviceInfo.firmware,
        capabilities: [...capabilities],
      });
    }
    if (frame.type !== 'action' && frame.type !== 'point') return null;
    const payload = frame.payload;
    const token = typeof payload.token === 'string' && HEX_TOKEN_PATTERN.test(payload.token)
      ? payload.token
      : null;
    const sessionValid = typeof payload.session === 'string' && payload.session === this.session;
    if (!token || !sessionValid) return null;
    if (frame.seq > 0xffff) return null;
    const reject = (reason: string): Uint8Array => encodeFrame('nack', frame.seq, {
      protocol: PROTOCOL_VERSION,
      session: this.session,
      seq: frame.seq,
      token,
      ok: false,
      reason,
    });
    const validationError = validateActionFramePayload(frame);
    if (validationError) return reject('invalid_action');
    if (frame.seq !== this.lastSeq + 1) return reject('sequence_error');
    if (this.usedTokens.has(token)) return reject('replayed_token');
    const now = this.now();
    const notAfter = payload.notAfter as number;
    const issuedAt = payload.issuedAt as number;
    if (now > notAfter || notAfter - now > MAX_ACTION_TTL_MS || now < issuedAt - 250) {
      return reject('expired');
    }
    const action = frame.type === 'point' ? validatePointClick(payload.action) : validateSafeGameAction(payload.action);
    if (!action) return reject('invalid_action');
    if (!this.deviceInfo?.capabilities.includes(action.kind)) return reject('unsupported_action');
    this.lastSeq = frame.seq;
    this.usedTokens.add(token);
    this.acceptedActions.push(action);
    return encodeFrame('ack', frame.seq, {
      protocol: PROTOCOL_VERSION,
      session: this.session,
      seq: frame.seq,
      token,
      ok: true,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.handlers.clear();
    for (const handler of this.disconnectHandlers) handler();
    this.disconnectHandlers.clear();
  }
}

interface WebSerialPortLike {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  getInfo?: () => { usbVendorId?: number; usbProductId?: number };
}

interface WebSerialApi {
  requestPort(): Promise<WebSerialPortLike>;
}

export interface WebSerialSupport {
  supported: boolean;
  reason: string;
}

export function webSerialSupport(): WebSerialSupport {
  if (typeof navigator === 'undefined') {
    return { supported: false, reason: '当前环境不是桌面浏览器，Web Serial 不可用' };
  }
  const serial = (navigator as Navigator & { serial?: WebSerialApi }).serial;
  if (!serial || typeof serial.requestPort !== 'function') {
    return { supported: false, reason: '当前浏览器不支持 Web Serial（需要桌面版 Chromium）' };
  }
  return { supported: true, reason: '只能在活动共享会话内由用户点击授权连接' };
}

export class WebSerialChannel implements SerialChannel {
  readonly label: string;
  port: WebSerialPortLike;
  reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  handlers = new Set<(chunk: Uint8Array) => void>();
  closed = false;
  private lost = false;
  private disconnectHandlers = new Set<() => void>();
  closePromise: Promise<void> | null = null;

  constructor(port: WebSerialPortLike) {
    this.port = port;
    const info = port.getInfo?.();
    const vendor = info?.usbVendorId?.toString(16).padStart(4, '0') ?? '----';
    const product = info?.usbProductId?.toString(16).padStart(4, '0') ?? '----';
    this.label = `Web Serial ${vendor}:${product}`;
  }

  static async requestAuthorized(): Promise<WebSerialChannel> {
    const support = webSerialSupport();
    if (!support.supported || typeof navigator === 'undefined') throw new Error(support.reason);
    const serial = (navigator as Navigator & { serial?: WebSerialApi }).serial;
    if (!serial) throw new Error(support.reason);
    const port = await serial.requestPort();
    await port.open({ baudRate: SERIAL_BAUD_RATE });
    const channel = new WebSerialChannel(port);
    try {
      await channel.startReading();
    } catch (error) {
      await channel.close();
      throw error;
    }
    return channel;
  }

  onDisconnect(handler: () => void) {
    this.disconnectHandlers.add(handler);
    if (this.lost || this.closed) queueMicrotask(() => {
      if (this.disconnectHandlers.has(handler)) handler();
    });
    return () => this.disconnectHandlers.delete(handler);
  }

  private lostConnection() {
    if (this.lost || this.closed) return;
    this.lost = true;
    for (const handler of this.disconnectHandlers) handler();
    void this.close();
  }

  async startReading(): Promise<void> {
    if (!this.port.readable || !this.port.writable) throw new Error('串口未提供可读写流');
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    void this.writer.closed.then(() => this.lostConnection(), () => this.lostConnection());
    const activeReader = this.reader;
    const pump = async () => {
      try {
        while (!this.closed) {
          const result = await activeReader.read();
          if (result.done) break;
          if (result.value) {
            for (const handler of this.handlers) handler(result.value);
          }
        }
      } catch {
        // End-of-stream and failed reads both invalidate this connection.
      } finally {
        this.lostConnection();
      }
    };
    void pump();
  }

  subscribe(handler: (chunk: Uint8Array) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.closed || !this.writer) throw new Error('串口尚未连接或已关闭');
    await this.writer.write(bytes);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.handlers.clear();
    this.disconnectHandlers.clear();
    this.closePromise = (async () => {
      try {
        await this.reader?.cancel();
      } catch {}
      try {
        this.reader?.releaseLock();
      } catch {}
      try {
        await this.writer?.close();
      } catch {}
      try {
        this.writer?.releaseLock();
      } catch {}
      try {
        await this.port.close();
      } catch {}
    })();
    await this.closePromise;
  }
}

export async function requestWebSerialChannel(): Promise<SerialChannel> {
  return WebSerialChannel.requestAuthorized();
}
