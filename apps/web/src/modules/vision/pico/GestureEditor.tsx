import { memo, useState } from 'react';
import { Check, Keyboard, Mouse, RotateCcw } from 'lucide-react';
import { actionSignature, describeSafeAction, type SafeGameAction } from '../actions/protocol.ts';
import {
  baseGesture, buttons, describeGesture, holdCeiling, isModifierKey, keyLabels, label, longestMs, problem, totalMs,
  type Bindings, type ButtonName, type Gesture, type KeyName, type Pointer,
} from './gestures.ts';
import { TimeField } from './TimeField';
import { milliseconds, picoTiming } from './timing.ts';
import { v2Limits, type DeviceLimits } from './capabilities.ts';
import './gestures.css';

const layout = [
  'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12',
  'Backquote Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace',
  'Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Backslash',
  'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Enter',
  'ShiftLeft KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight',
  'ControlLeft AltLeft Space AltRight ControlRight ArrowLeft ArrowUp ArrowDown ArrowRight',
  'Insert Home PageUp Delete End PageDown',
];
const numpad = [
  'NumpadDivide NumpadMultiply NumpadSubtract',
  'Numpad7 Numpad8 Numpad9',
  'Numpad4 Numpad5 Numpad6',
  'Numpad1 Numpad2 Numpad3',
  'Numpad0 NumpadDecimal NumpadAdd',
  'NumpadEnter',
];
const initialPointer = (kind: Pointer['kind']): Pointer => {
  if (kind === 'current' || kind === 'recognition') return { kind };
  return { kind, x: kind === 'relative' || kind === 'dragBy' ? 24 : 160, y: kind === 'relative' || kind === 'dragBy' ? 0 : 100 };
};

function Timing({ g, limits }: { g: Gesture; limits: DeviceLimits }) {
  if (g.untilChanged) return <div className="vk-timing" aria-label="动作时序">
    <span>新画面确认条件仍成立时保持，条件变化立即松开，单次最多 {limits.maxHoldMs} ms</span>
  </div>;
  const ratio = (n: number) => (n / Math.max(1, longestMs(g)) * 100) + '%';
  const spread = (g.holdMaxMs ?? g.holdMs) - g.holdMs;
  const band = spread > 0 && <span className="vk-variation" style={{width:ratio(spread)}} />;
  return <div className="vk-timing" aria-label="动作时序">
    <div className="vk-bars">
      {g.held.length > 0 && <div className="vk-track"><span className="vk-hold" style={{width: '100%'}} /></div>}
      <div className="vk-track">
        <span className="vk-pulse" style={{ width: ratio(g.holdMs), marginLeft: ratio(g.leadMs) }} />
        {band}
        {g.twice && <><span className="vk-pulse" style={{ width: ratio(g.holdMs), marginLeft: ratio(picoTiming.doubleGap) }} />{band}</>}
      </div>
    </div>
    <span>{milliseconds(totalMs(g),longestMs(g))}{g.pointer.kind !== 'current' && ' + 移动'}</span>
  </div>;
}

interface EditorProps {
  actions: SafeGameAction[];
  bindings: Bindings | null;
  change: (next: Bindings) => void;
  disabled: boolean;
  warning: boolean;
  limits?: DeviceLimits;
}
export const GestureEditor = memo(function GestureEditor({ actions, bindings, change, disabled, warning, limits }: EditorProps) {
  const [open, setOpen] = useState(false);
  const [which, select] = useState('');
  const cap = limits ?? v2Limits;
  const choices = [...new Map(actions.map(a => [actionSignature(a), a]))];
  const [id, action] = choices.find(([id]) => id === which) ?? choices[0] ?? [];
  if (!id || !action) return null;
  if (!bindings) return <div className="vk-invalid" role="alert">无法读取本项目的键鼠映射。
    <button className="vr-button" type="button" disabled={disabled} onClick={() => change({})}>清除损坏的映射</button></div>;

  const custom = bindings[id];
  const current = custom ?? baseGesture(action);
  const count = choices.filter(([k]) => !!bindings[k]).length;
  function reset() {
    const next = { ...bindings };
    delete next[id];
    change(next);
  }
  return <details className="vk-wrap" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Keyboard size={16}/> 键鼠映射与时序 <span>{count ? count + ' 项自定义' : '使用原动作'} · {cap.stateLeaseMs ? 'V3' : 'V2'}</span></summary>
    {open && <StrokeEditor key={id} current={current} disabled={disabled} recognition={action.kind === 'mouseClick'}
      limits={cap}
      change={g => change({ ...bindings, [id]: g })}>
      <div className="vk-head">
        <label>原动作
          <select value={id} onChange={e => { select(e.target.value); }}>
            {choices.map(([k,a]) => <option key={k} value={k}>{describeSafeAction(a)}</option>)}
          </select>
        </label>
        <button className="vr-button" type="button" onClick={reset} disabled={!custom}><RotateCcw size={13}/> 恢复本项</button>
        {count > 1 && <button className="vr-button" type="button" onClick={() => change({})}>恢复全部</button>}
        <span className="vk-saved">{warning ? '当前编辑尚未保存' : '本机自动保存'}</span>
      </div>
    </StrokeEditor>}
  </details>;
});

export const StrokeEditor = memo(function StrokeEditor({ current, change, disabled, recognition, trial, limits, children }: {
  current: Gesture;
  change: (next: Gesture) => void;
  disabled: boolean;
  recognition?: boolean;
  trial?: boolean;
  limits?: DeviceLimits;
  children?: React.ReactNode;
}) {
  const cap = limits ?? v2Limits;
  const [tab, setTab] = useState<'keys'|'held'>('keys');
  const [numbers, setNumbers] = useState(false);
  const pointer = current.pointer;
  const drag = pointer.kind === 'drag' || pointer.kind === 'dragBy';
  const untilChanged = !!current.untilChanged;
  const activeTab = untilChanged ? 'keys' : tab;
  const error = problem(current, cap);
  const update = (patch: Partial<Gesture>) => {
    if (disabled) return;
    const g = { ...current, ...patch };
    if (!g.held.length || g.untilChanged) { g.leadMs = 0; g.tailMs = 0; }
    change(g);
  };
  function toggle(k: KeyName) {
    if (untilChanged && (isModifierKey(k) || activeTab !== 'keys')) return;
    const on = current[activeTab].includes(k);
    const opposite = activeTab === 'keys' ? 'held' : 'keys';
    const next = current[activeTab].filter(v => v !== k);
    if (!on) next.push(k);
    const patch: Partial<Gesture> = { [activeTab]: next, [opposite]: current[opposite].filter(v => v !== k) };
    if (activeTab === 'held' && next.length && !current.held.length) {
      patch.leadMs = 100; patch.tailMs = 100;
    }
    if (untilChanged && activeTab === 'keys') patch.button = null;
    update(patch);
  }
  function point(kind: Pointer['kind']) {
    if (untilChanged) return;
    const next = initialPointer(kind);
    if (kind === 'drag' || kind === 'dragBy') {
      update({ pointer: next, button: 'left', wheel: 0, twice: false, keys: [], held: [], holdMs: 80 });
    } else update({ pointer: next, wheel: 0, button: kind === 'recognition' ? current.button ?? 'left' : current.button });
  }
  function keys(row: string) {
    return <div className="vk-row" key={row}>{(row.split(' ') as KeyName[]).map(k => {
      const main = current.keys.includes(k), held = current.held.includes(k);
      return <button type="button" key={k} title={label(k)} aria-label={label(k)} aria-pressed={main || held}
        className={held ? 'is-anchor' : main ? 'is-pulse' : ''}
        data-key={k} disabled={drag || (untilChanged && isModifierKey(k)) ||
          (!main && !held && current.held.length + current.keys.length >= 6)}
        onClick={() => toggle(k)}>
        {keyLabels[k] ?? k.replace('Numpad', '')}
      </button>;
    })}</div>;
  }
  const number = (text: string, value: number, min: number, max: number, set: (n: number) => void) => (
    // A partial minus sign has valueAsNumber = NaN. Preserve the browser's draft
    // and block saving/sending until it is a complete number, including zero.
    <label>{text}<input type="number" min={min} max={max} step={1} value={Number.isFinite(value) ? value : ''}
      onChange={e => set(e.currentTarget.valueAsNumber)} /></label>
  );
  return <fieldset disabled={disabled} className="vk-layout">
      {children}
      <section className="vk-keys" aria-label="键盘映射">
        <div className="vk-tabs">
          <button type="button" aria-pressed={activeTab === 'keys'} onClick={() => setTab('keys')}>主动作 · {current.keys.map(label).join(' + ') || '未选'}</button>
          {!untilChanged && <button type="button" aria-pressed={tab === 'held'} onClick={() => setTab('held')}>持续按住 · {current.held.map(label).join(' + ') || '未选'}</button>}
          <button type="button" onClick={() => update({ [activeTab]: [] })}>清空此组</button>
          <button type="button" onClick={() => setNumbers(!numbers)}>{numbers ? '主键盘' : '小键盘'}</button>
        </div>
        <div className="vk-board-scroll">
          <div className={'vk-board' + (numbers ? ' is-num' : '')}>{(numbers ? numpad : layout).map(keys)}</div>
        </div>
        <p>点选键帽添加或移除，最多 6 键。{untilChanged ?
          '保持到条件变化只允许 1–6 个非修饰键，或单个鼠标按钮，不能同时选择两者。' :
          <>绿色的保持键会覆盖整个主动作。{trial ? '连续按同一键，可复制本步再改间隔。' : '相同原动作共用一项映射。'}</>}</p>
        <div className="vk-times">
          {!trial && cap.stateLeaseMs > 0 && <label className="vk-until">
            <input type="checkbox" checked={untilChanged} disabled={disabled}
              onChange={e => {
                if (e.target.checked) {
                  const filtered = current.keys.filter(key => !isModifierKey(key));
                  const keys = filtered.length ? filtered : [];
                  const button = keys.length ? null : current.button;
                  const holdMs = Number.isInteger(current.holdMs) &&
                    current.holdMs >= picoTiming.minHold && current.holdMs <= cap.maxHoldMs
                    ? current.holdMs : 60;
                  setTab('keys');
                  update({
                    untilChanged: true, keys, button, held: [], leadMs: 0, tailMs: 0,
                    holdMs, holdMaxMs: undefined, afterMs: undefined, afterMaxMs: undefined,
                    twice: false, wheel: 0, pointer: { kind: 'current' },
                  });
                } else update({ untilChanged: false });
              }}/>保持到条件变化（视觉条件失效即松开）</label>}
          {!untilChanged && <>
            {!!current.held.length && number('提前 ms', current.leadMs, 0, 1500, leadMs => update({leadMs}))}
            <TimeField label="按住" low={current.holdMs} high={current.holdMaxMs}
              min={picoTiming.minHold} max={holdCeiling(current, cap)}
              change={(holdMs,holdMaxMs)=>update({holdMs,holdMaxMs})}/>
            {!!current.held.length && number('延后 ms',current.tailMs,0,1500,tailMs => update({tailMs}))}
            {!trial && <TimeField label="释放后间隔" low={current.afterMs ?? 0} high={current.afterMaxMs}
              min={0} max={picoTiming.maxWait}
              change={(afterMs,afterMaxMs)=>update({afterMs,afterMaxMs})}/>}
            {!trial && <label><input type="checkbox" disabled={drag || !!current.wheel} checked={current.twice}
              onChange={e => update({twice:e.target.checked})}/>双击 · 间隔 85 ms</label>}
          </>}
          {!trial && <span className="vk-range-help">{untilChanged ?
            `新画面确认条件仍成立时保持，条件变化立即松开，单次最多 ${cap.maxHoldMs} ms。不支持组合保持组、修饰键、双击、随机按压或间隔、滚轮和定位。` :
            '间隔是释放到下一动作的最短等待，仍须用新画面判断。随机值在确认前抽取，板端双击内两次按住时长相同。'}</span>}
          {!trial && <span className="vk-capability">{cap.stateLeaseMs > 0 ?
            `当前按 V3 能力校验：单次按住最长 ${cap.maxHoldMs} ms，状态续租 ${cap.stateLeaseMs} ms。` :
            `当前按 V2 能力校验：单次与整组最长 ${cap.maxHoldMs} ms；30 秒按住和“保持到条件变化”需 V3 握手。`}</span>}
        </div>
      </section>
      <section className="vk-pointer" aria-label="鼠标映射">
        <h5><Mouse size={16}/>鼠标</h5>
        <label>操作
          <select disabled={drag} value={current.wheel ? 'wheel' : current.button ?? 'none'} onChange={e => {
            const v=e.target.value;
            if (v==='wheel') {
              if (!untilChanged) update({wheel:1,button:null,pointer:{kind:'current'},twice:false});
            }
            else update({wheel:0,button:v==='none'?null:v as ButtonName,
              ...(untilChanged && v!=='none' ? {keys:[]} : {}),
              ...(v==='none' && pointer.kind==='recognition' ? {pointer:{kind:'current' as const}} : {}),
              ...(untilChanged && v!=='none' ? {pointer:{kind:'current' as const}} : {})});
          }}>
            <option value="none">不点击</option>
            {Object.entries(buttons).map(([k,name]) => <option key={k} value={k}>{name}</option>)}
            {!untilChanged && <option value="wheel">滚轮</option>}
          </select>
        </label>
        {!untilChanged && current.wheel !== 0 && <label>滚动方向与格数
          <select value={current.wheel} onChange={e => update({wheel:Number(e.target.value)})}>
            {[8,7,6,5,4,3,2,1,-1,-2,-3,-4,-5,-6,-7,-8].map(n => <option key={n} value={n}>{n>0?'向上':'向下'} {Math.abs(n)} 格</option>)}
          </select></label>}
        {!untilChanged && !current.wheel && <label>定位方式
          <select value={pointer.kind} onChange={e => point(e.target.value as Pointer['kind'])}>
            <option value="current">当前指针</option>
            {recognition && <option value="recognition">识别框中心</option>}
            <option value="relative">相对移动</option>
            <option value="client">客户区坐标</option>
            <option value="dragBy">左键相对拖动</option>
            <option value="drag">左键拖至坐标</option>
          </select></label>}
        {'x' in pointer && <div className="vk-times">{(['x','y'] as const).map(k =>
          <div key={k}>{number(k.toUpperCase()+' px',pointer[k], ['relative','dragBy'].includes(pointer.kind)?-2048:0,
            ['relative','dragBy'].includes(pointer.kind)?2048:32767, n=>update({pointer:{...pointer,[k]:n}}))}</div>)}</div>}
        <p>{untilChanged ? '保持到条件变化只允许当前指针位置，不可定位、拖动或滚轮；不能同时选择键盘键和鼠标按钮。' :
          pointer.kind==='recognition' ? '根据采集窗口物理边界自动映射。目标唯一且落点稳定后才点击。' :
          '指针须在目标窗口内。坐标从客户区左上角开始，向右、向下为正。落点不稳会停止。'}</p>
      </section>
      <footer>
        {error ? <span role="alert" className="vk-invalid">{error}</span> :
          <><div className="vk-output"><Check size={16}/>{describeGesture(current)}</div><Timing g={current} limits={cap}/></>}
      </footer>
    </fieldset>;
});
