import {
  MockPicoChannel, SerialProtocolSession, requestWebSerialChannel,
  type Capability, type Clock, type SafeGameAction, type SerialChannel,
} from '../actions/serial.ts';
import type { Aim } from './calibration.ts';

export const STATUS_DEADLINE_MS = 3_000;
export type DriverMode = 'mock' | 'pico';

export const capabilityLabels: Record<Capability, string> = {
  keyTap: '单键', mouseClick: '原地点击', pointClick: '定位点击', status: '状态上报',
};

export interface DeviceSummary {
  device: string;
  firmware: string;
  capabilities: readonly Capability[];
  connected: boolean;
}

export interface Receipt {
  seq: number;
  latencyMs: number;
}

/** The factory sees no port, raw data, nonce, or action token. */
export interface FactoryDriver {
  connect(): Promise<DeviceSummary>;
  health(): string;
  send(action: SafeGameAction, aim?: Aim): Promise<Receipt>;
  close(): Promise<void>;
}

export function requiredCapabilities(actions: readonly SafeGameAction[], pointing: boolean): Capability[] {
  return [...new Set(actions.map((a) => pointing && a.kind === 'mouseClick' ? 'pointClick' : a.kind))];
}

class PicoDriver implements FactoryDriver {
  private session: SerialProtocolSession;
  private now: Clock;
  private lastStatus: number | null = null;
  private pointing: boolean;

  constructor(channel: SerialChannel, now: Clock, pointing: boolean, lost: (message: string) => void,
    heartbeat: (seq: number) => void) {
    this.now = now;
    this.pointing = pointing;
    this.session = new SerialProtocolSession(channel, {
      now,
      requestPointClick: pointing,
      onDisconnect: () => lost('设备连接已中断，已解除本轮授权'),
      onStatus: (state, seq) => {
        if (state !== 'ready') return lost(state === 'busy' ? '设备报告忙碌，已停止' : '设备报告故障，已停止');
        const error = this.health();
        if (error) return lost(error);
        this.lastStatus = this.now();
        heartbeat(seq);
      },
    });
  }

  async connect(): Promise<DeviceSummary> {
    const { device, firmware, capabilities } = await this.session.handshake();
    if (!this.session.ready) throw new Error('设备未就绪');
    if (capabilities.includes('status')) this.lastStatus ??= this.now();
    return { device, firmware, capabilities: [...capabilities], connected: true };
  }

  health() {
    if (!this.session.ready) return '设备已解除授权';
    if (this.lastStatus !== null && (this.now() < this.lastStatus ||
      this.now() - this.lastStatus >= STATUS_DEADLINE_MS)) return '设备状态上报超时，停止且不会重试';
    return '';
  }

  async send(action: SafeGameAction, aim?: Aim): Promise<Receipt> {
    const error = this.health();
    if (error) throw new Error(error);
    if (!!aim !== (this.pointing && action.kind === 'mouseClick')) throw new Error('定位模式与动作不匹配');
    const ack = aim && action.kind === 'mouseClick'
      ? await this.session.sendPointClick({ ...action, kind: 'pointClick', ...aim.absolute })
      : await this.session.sendAction(action);
    return { seq: ack.seq, latencyMs: ack.receivedAt - ack.sentAt };
  }

  close() {
    return this.session.disconnect();
  }
}

export async function openFactoryDriver(
  mode: DriverMode, now: Clock, pointing: boolean, lost: (message: string) => void,
  heartbeat: (seq: number) => void,
  request: () => Promise<SerialChannel> = requestWebSerialChannel,
): Promise<FactoryDriver> {
  // Mock mode never calls a port chooser, even when a caller provided one.
  const channel = mode === 'mock' ? new MockPicoChannel({ now }) : await request();
  return new PicoDriver(channel, now, pointing, lost, heartbeat);
}
