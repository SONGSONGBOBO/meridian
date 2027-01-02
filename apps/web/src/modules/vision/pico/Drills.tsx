import { useCallback, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Keyboard, ArrowUpRight } from 'lucide-react';
import { CustomTrial, type TestWindow } from './CustomTrial';
import { v2Limits, type DeviceLimits } from './capabilities';
import './gestures.css';

const tests = [
  ['keyboard','键盘组合','方向键保持、Z+C、双击、长按、Shift+D'],
  ['mouse','鼠标与滚轮','右键、中键、两个侧键和向上滚动'],
  ['position','定位与拖动','相对移动、定位双击、键鼠联动、拖动和向下滚动'],
  ['cancel','中途急停','长按 X，约 160 ms 后发送停止并检查松键'],
] as const;
interface Row { label: string; events: number; elapsedMs: number; position: number[] | null }
export function Drills({ serial, disabled, lock, limits, ...windowProps }: TestWindow & {
  serial: string; disabled: boolean; lock: (busy: boolean) => void; limits?: DeviceLimits;
}) {
  const [custom, setCustom] = useState(false);
  const [inTrial, setTrial] = useState(false);
  const trialLock = useCallback((value: boolean) => { setTrial(value); lock(value); },[lock]);
  const [active, setActive] = useState('');
  const [results, setResults] = useState<Row[]>([]);
  const [message, setMessage] = useState('');
  async function run(drill: string) {
    if (disabled || active || inTrial || !serial) return;
    setActive(drill); lock(true); setResults([]); setMessage('请在专窗内点「开始实测」。运行时请勿移动指针或切换应用。');
    try {
      const rows = await invoke<Row[]>('vision_pico_test', { serial, drill });
      setResults(rows);
      setMessage(rows.length + ' 项通过，已核对事件与释放。耗时包含专窗复核。');
    } catch (e) { setMessage('测试停止。' + String(e)); }
    finally { setActive(''); lock(false); }
  }
  return <details className="vp-drills">
    <summary><Keyboard size={15} /> 键鼠实测 <span>{inTrial?'自定义测试中':'专窗与选中进程 · 无需模型'}</span></summary>
    <div className="vt-tabs" role="group" aria-label="测试方式">
      <button type="button" aria-pressed={!custom} disabled={inTrial || !!active} onClick={()=>setCustom(false)}>快捷专窗</button>
      <button type="button" aria-pressed={custom} disabled={inTrial || !!active} onClick={()=>setCustom(true)}>自定义测试</button>
    </div>
    {custom ? <CustomTrial serial={serial} disabled={disabled} lock={trialLock}
      limits={limits ?? v2Limits} {...windowProps} /> : <>
    <p>选择一组，在专窗内点「开始实测」才会产生真实输入。请松开键鼠并保持专窗在前台。按 Esc 或 Ctrl + Alt + F10 可停止。</p>
    <div className="vp-scenarios">
      {tests.map(([id,title,tip]) => <button type="button" className="vr-button" key={id} title={tip}
        disabled={!serial || disabled || !!active} onClick={() => void run(id)}>
        {active === id ? '核对中…' : title}<ArrowUpRight size={13}/>
      </button>)}
    </div>
    {message && <p role="status">{message}</p>}
    {results.length > 0 && <ul className="vp-results">
      {results.map((r,i) => <li key={i}>
        <span>{r.label}</span>
        <span>{r.position ? '落点 ' + r.position.join(', ') + ' · ' : ''}{r.events} 个事件 · {r.elapsedMs} ms</span>
      </li>)}
    </ul>}
    </>}
  </details>;
}
