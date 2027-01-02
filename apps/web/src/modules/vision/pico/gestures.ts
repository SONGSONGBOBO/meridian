import { milliseconds, picoTiming, sampleMs, validTime, type Draw } from './timing.ts';
import { actionSignature, describeSafeAction, GAME_KEY_LABELS, type SafeGameAction } from '../actions/protocol.ts';
import { v2Limits, type DeviceLimits } from './capabilities.ts';

export const PICO_KEYS = [
  'KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH',
  'KeyI', 'KeyJ', 'KeyK', 'KeyL', 'KeyM', 'KeyN', 'KeyO', 'KeyP',
  'KeyQ', 'KeyR', 'KeyS', 'KeyT', 'KeyU', 'KeyV', 'KeyW', 'KeyX',
  'KeyY', 'KeyZ', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6',
  'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Enter', 'Backspace', 'Tab', 'Space',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Backquote',
  'Comma', 'Period', 'Slash', 'F1', 'F2', 'F3', 'F4', 'F5',
  'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'Insert',
  'Home', 'PageUp', 'Delete', 'End', 'PageDown', 'ArrowRight', 'ArrowLeft', 'ArrowDown',
  'ArrowUp', 'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadEnter', 'Numpad1', 'Numpad2',
  'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9', 'Numpad0',
  'NumpadDecimal', 'ControlLeft', 'ShiftLeft', 'AltLeft', 'ControlRight', 'ShiftRight', 'AltRight',
] as const;

export const buttons = {
  left: '左键', right: '右键', middle: '中键', back: '侧键 · 后退', forward: '侧键 · 前进',
} as const;
export const PICO_MODIFIER_KEYS = new Set<KeyName>([
  'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight',
]);
export const isModifierKey = (key: string) => PICO_MODIFIER_KEYS.has(key as KeyName);
export type ButtonName = keyof typeof buttons;
export type KeyName = typeof PICO_KEYS[number];
export type Pointer = { kind: 'current' | 'recognition' }
  | { kind: 'client' | 'relative' | 'drag' | 'dragBy'; x: number; y: number };
export interface Gesture {
  kind: 'stroke'; keys: KeyName[]; held: KeyName[]; holdMs: number;
  // The extra fields belong to the editor only. They never enter a USB stroke.
  holdMaxMs?: number;
  afterMs?: number;
  afterMaxMs?: number;
  untilChanged?: boolean;
  leadMs: number; tailMs: number; twice: boolean;
  button: ButtonName | null; wheel: number; pointer: Pointer;
}
export type Bindings = Record<string, Gesture>;
export const keyLabels: Record<string, string> = {
  ...GAME_KEY_LABELS, Enter: 'Enter', Backspace: '退格', ControlLeft: 'L Ctrl', ControlRight: 'R Ctrl',
  AltLeft: 'L Alt', AltRight: 'R Alt', ShiftLeft: 'L Shift', ShiftRight: 'R Shift',
  Minus: '−', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/',
  NumpadAdd: '+', NumpadSubtract: '−', NumpadMultiply: '*', NumpadDivide: '/', NumpadDecimal: '.',
  NumpadEnter: 'Enter', PageUp: 'PgUp', PageDown: 'PgDn', Insert: 'Ins', Delete: 'Del',
};
export const label = (key: KeyName) => (key.startsWith('Numpad') ? '小键盘 ' : '') +
  (keyLabels[key] ?? key.replace(/^Numpad/, ''));
export const totalMs = (g: Gesture, hold = g.holdMs) =>
  g.leadMs + g.tailMs + (g.twice ? hold * 2 + picoTiming.doubleGap : hold);
export const longestMs = (g: Gesture) => totalMs(g, g.holdMaxMs);
export const motionMs = (g: Gesture) => g.pointer.kind === 'current' ? 0 : picoTiming.moveBudget;
export const holdCeiling = (g: Gesture, limits: DeviceLimits = v2Limits) => Math.min(
  g.twice ? picoTiming.maxDouble : g.pointer.kind === 'drag' || g.pointer.kind === 'dragBy' ? picoTiming.maxDrag : limits.maxHoldMs,
  limits.maxHoldMs - (g.leadMs || 0) - (g.tailMs || 0),
);

export function baseGesture(action: SafeGameAction): Gesture {
  return { kind: 'stroke', keys: action.kind === 'keyTap' ? [action.key] : [], held: [],
    holdMs: action.holdMs, leadMs: 0, tailMs: 0, twice: false, wheel: 0,
    button: action.kind === 'mouseClick' ? action.button : null, pointer: { kind: 'current' } };
}
const whole = (x: number, min: number, max: number) => Number.isInteger(x) && x >= min && x <= max;
const exact = (obj: object, props: string) => Object.keys(obj).sort().join(',') === props;
export function problem(g: Gesture, limits: DeviceLimits = v2Limits) {
  if (!g || g.kind !== 'stroke') return '键鼠设置格式无效';
  const {holdMaxMs, afterMs, afterMaxMs, untilChanged, ...wire} = g;
  if (!exact(wire, 'button,held,holdMs,keys,kind,leadMs,pointer,tailMs,twice,wheel') ||
    !Array.isArray(g.keys) || !Array.isArray(g.held) || typeof g.twice !== 'boolean' ||
    (untilChanged !== undefined && typeof untilChanged !== 'boolean') ||
    !g.pointer || typeof g.pointer !== 'object' || (g.button !== null && !Object.hasOwn(buttons, g.button))) return '键鼠设置格式无效';
  const all = [...g.held, ...g.keys];
  if (all.length > 6 || all.some(k => !PICO_KEYS.includes(k)) || new Set(all).size !== all.length) return '最多同时按 6 个不同的键';
  if (afterMaxMs !== undefined && afterMs === undefined ||
    !validTime(afterMs === undefined ? 0 : afterMs, afterMaxMs, 0, picoTiming.maxWait))
    return '动作后间隔应为 0–10000 ms 的整数，且上限不能小于下限';
  if (untilChanged) {
    if (!limits.stateLeaseMs) return '保持到条件变化需要已握手 V3 设备';
    if (holdMaxMs !== undefined || afterMaxMs !== undefined) return '保持到条件变化不支持随机按压或随机间隔';
    if (afterMs !== undefined && afterMs !== 0) return '保持到条件变化不支持释放后间隔';
    if (g.held.length || g.leadMs || g.tailMs) return '保持到条件变化不支持组合保持组或提前、延后';
    if (g.twice || g.wheel !== 0) return '保持到条件变化不可与双击或滚轮同时使用';
    if (g.keys.some(isModifierKey)) return '保持到条件变化不可使用修饰键';
    if (g.pointer.kind !== 'current') return '保持到条件变化不可同时定位或拖动';
    if (!whole(g.holdMs, picoTiming.minHold, limits.maxHoldMs))
      return `按住时间应为 ${picoTiming.minHold}–${limits.maxHoldMs} ms 的整数`;
    if (g.keys.length && g.button) return '保持到条件变化只能选择 1–6 个非修饰键或单个鼠标按钮，不能同时选择';
    if (!g.keys.length && !g.button) return '请为保持动作选择 1–6 个非修饰键或单个鼠标按钮';
    if (!exact(g.pointer, 'kind')) return '键鼠设置格式无效';
    return '';
  }
  if (![g.leadMs, g.tailMs].every(v => whole(v, 0, picoTiming.maxLead)) ||
      !validTime(g.holdMs, holdMaxMs, picoTiming.minHold, limits.maxHoldMs))
    return `按住时间应为 ${picoTiming.minHold}–${limits.maxHoldMs} ms 的整数，且上限不能小于下限`;
  if (longestMs(g) > limits.maxHoldMs) return `按住上限加上提前与延后，整组最长不能超过 ${limits.maxHoldMs} ms`;
  if (!g.held.length && (g.leadMs || g.tailMs)) return '请先选持续按住的键';
  if (!whole(g.wheel, -8, 8) || (g.wheel && (g.button || g.twice || g.pointer.kind !== 'current'))) return '滚轮每次 1–8 格，不能同时点击或定位';
  const p = g.pointer;
  if (p.kind === 'current' || p.kind === 'recognition') {
    if (!exact(p, 'kind') || (p.kind === 'recognition' && !g.button)) return '识别框中心需要指定鼠标按键';
  } else {
    if (!exact(p, 'kind,x,y') || !('x' in p)) return '缺少目标坐标';
    if (p.kind === 'client' || p.kind === 'drag') {
      if (![p.x,p.y].every(n => whole(n, 0, 32767))) return '客户区像素应在 0–32767 内';
    } else if (p.kind === 'relative' || p.kind === 'dragBy') {
      if (![p.x,p.y].every(n => whole(n, -2048, 2048)) || !(p.x || p.y)) return '单轴位移上限 2048 像素，位移不能为零';
    } else return '未知定位方式';
  }
  if (['drag', 'dragBy'].includes(p.kind) && (g.button !== 'left' || all.length || g.twice || (holdMaxMs ?? g.holdMs) > picoTiming.maxDrag)) return '拖动仅使用左键，落点停留最多 500 ms';
  const mouse = !!g.button || p.kind !== 'current' || g.wheel !== 0;
  if (!g.keys.length && !mouse) return '请为主动作选择按键或鼠标操作';
  const mods = all.filter(k => /^(Shift|Control|Alt)/.test(k));
  if (mods.length > 1 || (mods.length && (mouse || g.twice ||
    all.some(k => k !== mods[0] && !k.startsWith('Arrow') && !(mods[0].startsWith('Shift') && /^(Key|Digit)/.test(k)))))) {
    return '修饰键只允许一个，可单独按或配合方向键。Shift 还可配合字母和数字';
  }
  if (g.twice && ((holdMaxMs ?? g.holdMs) > picoTiming.maxDouble || (!g.keys.length && !g.button))) return '双击每次最多按住 150 ms';
  return '';
}

export function describeGesture(g: Gesture): string {
  const p = g.pointer;
  const position = p.kind === 'recognition' ? '识别框中心' : p.kind === 'current' ? '' :
    'x' in p ? ({ relative:'相对移动', client:'客户区定位', drag:'拖至', dragBy:'拖动' })[p.kind] + ' (' + p.x + ', ' + p.y + ')' : '';
  const parts = [position, g.held.length ? '按住 ' + g.held.map(label).join('+') + '（提前 ' + g.leadMs + '，延后 ' + g.tailMs + ' ms）' : '',
    g.keys.map(label).join('+'), g.button ? buttons[g.button] : '', g.wheel ? (g.wheel > 0 ? '上滚 ' : '下滚 ') + Math.abs(g.wheel) + ' 格' : ''];
  if (g.untilChanged) return parts.filter(Boolean).join(' · ') + ' · 保持到条件变化（条件变化立即松开）';
  return parts.filter(Boolean).join(' · ') + (g.twice ? ' 双击' : '') + ' · ' +
    milliseconds(g.holdMs, g.holdMaxMs) +
    (g.afterMs || g.afterMaxMs ? ' · 释放后至少等 ' + milliseconds(g.afterMs ?? 0, g.afterMaxMs) : '');
}

/** Strip all editor-only timing fields before the native confirmation and transfer. */
export function resolveGesture(g: Gesture, draw?: Draw, limits: DeviceLimits = v2Limits) {
  const error = problem(g, limits);
  if (error) throw Error(error);
  const {holdMaxMs, afterMs, afterMaxMs, untilChanged, ...action} = structuredClone(g);
  action.holdMs = sampleMs(g.holdMs, holdMaxMs, draw);
  return { action, intervalMs: sampleMs(afterMs ?? 0, afterMaxMs, draw) };
}

export function mapped(actions: Bindings | undefined, action: SafeGameAction, limits: DeviceLimits = v2Limits) {
  const key = actionSignature(action);
  if (!actions || !Object.hasOwn(actions, key)) return action;
  const g = actions[key];
  const error = problem(g, limits);
  if (error) throw Error(error);
  return structuredClone(g);
}

export function displayed(bindings: Bindings | undefined, action: SafeGameAction, limits: DeviceLimits = v2Limits) {
  const gesture = bindings?.[actionSignature(action)];
  if (!gesture) return describeSafeAction(action);
  return problem(gesture, limits) || describeGesture(gesture);
}

export function settingsKey(projectId: string, adapter: string) {
  return 'meridian.vision.pico.v2:' + encodeURIComponent(projectId) + ':' + adapter;
}
/** Default to V2; pass verified limits after a matching handshake to load V3 plans. */
export function loadBindings(
  storage: Pick<Storage,'getItem'>,
  key: string,
  limits: DeviceLimits = v2Limits,
): Bindings | null {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return {};
    const map = JSON.parse(raw);
    if (!map || typeof map !== 'object' || Array.isArray(map) ||
       Object.entries(map).some(([id,value]) => !/^(keyTap|mouseClick):[a-zA-Z0-9]+:\d+$/.test(id) ||
         problem(value as Gesture, limits))) return null;
    return map;
  } catch { return null; }
}
