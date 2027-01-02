import { memo } from 'react';
import { Keyboard, Mouse, RotateCcw } from 'lucide-react';
import {
  buttons,
  isModifierKey,
  label,
  PICO_KEYS,
  type ButtonName,
  type KeyName,
} from './gestures.ts';
import type { StateOperation } from './trial.ts';

export const StateEditor = memo(function StateEditor({ current, change, disabled }: {
  current: StateOperation;
  change: (next: StateOperation) => void;
  disabled: boolean;
}) {
  const keys = current.keys ?? [];
  const button = current.button ?? null;
  const releaseAll = current.kind === 'releaseAll';
  function setKind(kind: StateOperation['kind']) {
    if (disabled || kind === current.kind) return;
    if (kind === 'releaseAll') {
      change({ kind, keys: [], button: null });
      return;
    }
    change({
      kind,
      keys: [...keys],
      button,
    });
  }
  function addKey(key: KeyName) {
    if (disabled || keys.includes(key) || keys.length >= 6) return;
    const wanted = new Set([...keys, key]);
    change({ ...current, keys: PICO_KEYS.filter((item) => wanted.has(item)), button });
  }
  function removeKey(key: KeyName) {
    if (disabled) return;
    change({ ...current, keys: keys.filter((item) => item !== key), button });
  }
  function setButton(value: ButtonName | null) {
    if (disabled) return;
    change({ ...current, keys: [...keys], button: value });
  }
  return <fieldset disabled={disabled} className="vs-editor">
    <legend>按住状态操作</legend>
    <div className="vt-tabs vs-kinds" role="group" aria-label="状态操作类型">
      <button type="button" aria-pressed={current.kind === 'press'} onClick={() => setKind('press')}>按下</button>
      <button type="button" aria-pressed={current.kind === 'release'} onClick={() => setKind('release')}>松开</button>
      <button type="button" aria-pressed={releaseAll} onClick={() => setKind('releaseAll')}>全部松开</button>
    </div>
    {releaseAll ? <p className="vs-note">发出完整空状态：释放全部持续按键和鼠标按钮。</p> : <>
      <div className="vs-pickers">
        <label><span><Keyboard size={14}/> {current.kind === 'press' ? '要按下的键' : '要松开的键'}</span>
          <select aria-label={current.kind === 'press' ? '加入要按下的键' : '加入要松开的键'}
            value="" disabled={keys.length >= 6}
            onChange={(event) => {
              const key = event.currentTarget.value as KeyName;
              if (key) addKey(key);
            }}>
            <option value="">{keys.length >= 6 ? '已达到 6 键上限' : '选择键并加入'}</option>
            {PICO_KEYS.map((key) => <option key={key} value={key} disabled={keys.includes(key) || isModifierKey(key)}>
              {label(key)}{isModifierKey(key) ? '（修饰键不可持续保持）' : ''}
            </option>)}
          </select>
        </label>
        <label><span><Mouse size={14}/> 鼠标按钮</span>
          <select aria-label={current.kind === 'press' ? '按下鼠标按钮' : '松开鼠标按钮'}
            value={button ?? ''}
            onChange={(event) => setButton((event.currentTarget.value || null) as ButtonName | null)}>
            <option value="">不改动鼠标按钮</option>
            {Object.entries(buttons).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      </div>
      <div className="vs-selected" aria-label="本步选择的键">
        {keys.length ? keys.map((key) => <button type="button" key={key} className="vs-chip"
          aria-label={'移除 ' + label(key)} title={'移除 ' + label(key)} onClick={() => removeKey(key)}>
          {label(key)} <span aria-hidden="true">×</span>
        </button>) : <span className="vs-placeholder">尚未选择要{current.kind === 'press' ? '按下' : '松开'}的键</span>}
        {!!button && <button type="button" className="vs-chip" aria-label="清除鼠标按钮" title="清除鼠标按钮"
          onClick={() => setButton(null)}>{buttons[button]} <span aria-hidden="true">×</span></button>}
        {(keys.length > 0 || button) && <button type="button" className="vs-reset" disabled={disabled}
          onClick={() => change({ ...current, keys: [], button: null })}><RotateCcw size={12}/> 清空选择</button>}
      </div>
      <p className="vs-note">每步折算为完整持续按住状态（包含所有仍按住的键和鼠标按钮）。按住的键会保持到后续明确松开；修饰键只可用于单独的定时动作。</p>
    </>}
  </fieldset>;
});
