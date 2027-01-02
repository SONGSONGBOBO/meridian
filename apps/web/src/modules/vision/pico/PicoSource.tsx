import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Activity, AppWindow, Cable, RefreshCw } from 'lucide-react';
import { type Target, windowsList } from '../capture/source';
import type { Board, Probe } from './driver';
import { limitsFor, v2Limits, type DeviceLimits } from './capabilities';
import { Drills } from './Drills';
import './pico.css';

export interface Selection { target?: Target; serial: string; limits: DeviceLimits }

type ProbeResult = Probe & { limits?: DeviceLimits };

export function PicoSource({ value, change, locked, project, onTesting }: {
  value: Selection; change: (value: Selection) => void; locked: boolean;
  project: string; onTesting: (busy: boolean) => void;
}) {
  const [windows, setWindows] = useState<Target[]>([]);
  const [ports, setPorts] = useState<Board[]>([]);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const lock = useCallback((state:boolean)=>{setTesting(state);onTesting(state);},[onTesting]);
  useEffect(()=>()=>onTesting(false),[onTesting]);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const epoch = useRef(0);
  async function refresh() {
    const token = ++epoch.current;
    setBusy(true);
    setProbe(null);
    setError('');
    change({ ...value, limits: v2Limits });
    try {
      const [list, boards] = await Promise.all([windowsList(), invoke<Board[]>('vision_pico_devices')]);
      if (epoch.current !== token) return;
      setWindows(list);
      setPorts(boards);
      const target = list.find(w => w.hwnd === value.target?.hwnd && w.birth === value.target.birth &&
        w.pid === value.target.pid && w.path === value.target.path);
      const serial = boards.find(b => b.serial === value.serial)?.serial ?? (boards.length === 1 ? boards[0].serial : '');
      change({ target, serial, limits: v2Limits });
    } catch (reason) {
      if (epoch.current === token) { setError(String(reason)); change({ serial: '', limits: v2Limits }); }
    } finally { if (epoch.current === token) setBusy(false); }
  }
  useEffect(() => {
    if (!locked) void refresh();
    return () => { epoch.current++; };
  }, [locked]);
  useEffect(() => {
    if (value.limits?.stateLeaseMs && probe?.device.serial !== value.serial) {
      setProbe(null);
      change({ ...value, limits: v2Limits });
    }
  }, [value.serial, value.limits?.stateLeaseMs, probe?.device.serial, change]);

  async function test() {
    const token = ++epoch.current;
    const serial = value.serial;
    change({ ...value, limits: v2Limits });
    setBusy(true);
    setError('');
    setProbe(null);
    try {
      const result = await invoke<ProbeResult>('vision_pico_probe', { serial });
      if (token !== epoch.current) return;
      if (!result || result.device?.serial !== serial || !result.device.hid) {
        change({ ...value, serial, limits: v2Limits });
        setError('自检返回的设备编号或动作模式与所选串口不一致，未开启扩展');
        return;
      }
      const limits = limitsFor(result);
      setProbe(result);
      change({ ...value, serial, limits });
      if (/^mrv1-rust-(ram|flash)-3$/.test(result.firmware) && !limits.stateLeaseMs)
        setError('固件标识为 V3，但能力列表或限制不完整，当前仅按 V2 使用');
    } catch (reason) {
      if (token === epoch.current) {
        setError(String(reason));
        change({ ...value, serial, limits: v2Limits });
      }
    }
    finally { if (token === epoch.current) setBusy(false); }
  }

  const limits = value.limits ?? v2Limits;
  const verifiedV3 = !!probe && limits.stateLeaseMs > 0 && probe.device.serial === value.serial;

  return <div className="vp-source">
    <div className="vp-binding">
      <label><span><AppWindow size={15} /> 目标窗口</span>
        <select disabled={locked || busy || testing} value={value.target?.hwnd ?? ''} title={value.target?.path}
          onChange={e => change({ ...value, target: windows.find(w => w.hwnd === e.currentTarget.value) })}>
          <option value="">选择已授权的窗口</option>
          {windows.map(w => <option key={w.hwnd} value={w.hwnd}>{w.title} · PID {w.pid}</option>)}
        </select>
      </label>
      <label><span><Cable size={15} /> 开发板</span>
        <select disabled={locked || busy || testing} value={value.serial} onChange={e => {
          setProbe(null); setError('');
          change({ ...value, serial: e.currentTarget.value, limits: v2Limits });
        }}>
          <option value="">{ports.length ? '选择串口设备' : '未发现 Meridian Pico'}</option>
          {ports.map(p => <option key={p.port} value={p.serial}>
            {p.port} · {p.serial.slice(-4)} · {p.hid ? '键鼠' : '只读自检'}
          </option>)}
        </select>
      </label>
      <div className="vp-tools">
        <button className="vr-button" type="button" disabled={busy || locked || testing} onClick={() => void refresh()}>
          <RefreshCw size={14} /> 刷新
        </button>
        <button className="vr-button" type="button" disabled={busy || locked || testing || !value.serial} onClick={() => void test()}>
          <Activity size={15} /> 通信自检
        </button>
      </div>
    </div>
    <div className="vp-line" role={error ? 'alert' : 'status'}>
      {error || (busy ? '正在核对本机设备…' : probe ?
        <><strong>握手通过</strong> {probe.firmware} · {probe.latencyMs.toFixed(2)} ms · {
          verifiedV3 ? 'V3 状态时序（最长 30 s 按住 / 64 步）' : 'V2 定时键鼠（最长 3 s / 5 步）'
        } · 自检已断开，未发动作</> :
        !ports.length ? '只显示 Meridian 固件。若看到 RP2350 磁盘，板子处于 BOOTSEL 模式。' :
        '通信自检不会发动作。选中进程实测无需共享窗口，识别联动需另外授权。')}
    </div>
    {!locked && <Drills key={project+':'+value.serial} serial={value.serial}
      project={project} windows={windows} target={value.target} limits={limits}
      choose={target=>change({...value,target,limits})} disabled={busy || !ports.some(p => p.serial === value.serial && p.hid)}
      lock={lock} />}
  </div>;
}
