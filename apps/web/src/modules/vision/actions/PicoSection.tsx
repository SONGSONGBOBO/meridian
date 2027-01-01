import { AlertTriangle, Play, Unplug, Usb } from 'lucide-react';
import {
  ACK_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
  describeSafeAction,
} from './serial.ts';
import type { PicoDeviceInfo, ProtocolSimulation, WebSerialSupport } from './serial.ts';
import { connectionLabel, shortHex } from './ui.ts';
import type { ConnectionState } from './ui.ts';

export interface PicoSectionProps {
  connectionState: ConnectionState;
  sessionReady: boolean;
  deviceInfo: PicoDeviceInfo | null;
  serialMessage: string;
  simulation: ProtocolSimulation | null;
  simulationError: string | null;
  support: WebSerialSupport;
  connectBlockReason: string;
  canConnect: boolean;
  simulationBlocked: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onSimulate: () => void;
}

export function PicoSection({
  connectionState,
  sessionReady,
  deviceInfo,
  serialMessage,
  simulation,
  simulationError,
  support,
  connectBlockReason,
  canConnect,
  simulationBlocked,
  onConnect,
  onDisconnect,
  onSimulate,
}: PicoSectionProps) {
  return (
    <section className="vision-actions__section" aria-labelledby="vision-pico-title">
      <div className="vision-actions__section-head">
        <div>
          <h4 id="vision-pico-title">Pico 2 单次动作</h4>
          <p>Web Serial · 每次仍需单独确认。</p>
        </div>
        <span className={`vision-actions__badge${sessionReady ? ' is-ready' : ''}`}>
          <Usb size={13} /> {connectionLabel(connectionState)}
        </span>
      </div>

      <div className="vision-actions__target-warning">
        <AlertTriangle size={15} />
        <p>
          Pico 2 的键鼠会作用于目标机。只连接已授权的独立目标电脑，勿在同机确认，避免误触当前窗口。
        </p>
      </div>

      <p className="vision-actions__serial-status" aria-live="polite">
        {serialMessage}
      </p>

      <div className="vision-actions__button-row">
        {connectionState === 'disconnected' || connectionState === 'error' ? (
          <button
            type="button"
            className="vision-actions__button vision-actions__button--primary"
            onClick={onConnect}
            disabled={!canConnect}
          >
            <Usb size={14} /> 授权连接 Pico 2
          </button>
        ) : (
          <button
            type="button"
            className="vision-actions__button vision-actions__button--quiet"
            onClick={onDisconnect}
          >
            <Unplug size={14} /> 断开并解除武装
          </button>
        )}
      </div>

      {connectBlockReason && (
        <p className="vision-actions__hint">当前不可连接：{connectBlockReason}</p>
      )}

      <details className="vision-actions__fold">
        <summary>连接详情与协议模拟</summary>
        <div className="vision-actions__fold-body">
          <p className="vision-actions__hint">
            握手超时 {HANDSHAKE_TIMEOUT_MS} ms；ACK 超时 {ACK_TIMEOUT_MS} ms；单次动作 1 秒内有效且不重试。
          </p>
          {deviceInfo && (
            <p className="vision-actions__serial-device">
              设备 <strong>{deviceInfo.device}</strong> · 固件 {deviceInfo.firmware} · 握手会话{" "}
              <code>{deviceInfo.session}</code>
            </p>
          )}
          {!support.supported && (
            <p className="vision-actions__hint">
              {support.reason}；仍可使用下方 Mock 协议模拟，不会控制硬件。
            </p>
          )}
          <div className="vision-actions__button-row">
            <button
              type="button"
              className="vision-actions__button vision-actions__button--quiet"
              onClick={onSimulate}
              disabled={simulationBlocked}
            >
              <Play size={14} /> 运行协议模拟（Mock）
            </button>
          </div>
          {simulationError && (
            <p className="vision-actions__inline-error" role="alert">
              <AlertTriangle size={14} /> {simulationError}
            </p>
          )}
          {simulation && (
            <div className="vision-actions__trace">
              <strong>
                Mock 协议回放 · {describeSafeAction(simulation.action)}
              </strong>
              <ol>
                {simulation.steps.map((step, index) => (
                  <li key={`${step.direction}-${step.seq}-${index}`}>
                    <span className="vision-actions__trace-direction">
                      {step.direction === 'host' ? '主机 →' : 'Pico →'}
                    </span>
                    <code>{step.type.toUpperCase()}</code>
                    <span>{step.summary}</span>
                    <code className="vision-actions__trace-hex" title={step.hex}>
                      {shortHex(step.hex)}
                    </code>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
