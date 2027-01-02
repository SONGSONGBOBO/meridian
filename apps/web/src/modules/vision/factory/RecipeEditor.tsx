import {
  ALLOWED_GAME_KEYS, ALLOWED_MOUSE_BUTTONS, GAME_KEY_LABELS, MOUSE_BUTTON_LABELS,
  type SafeGameAction, type AllowedGameKey, type AllowedMouseButton,
} from '../actions/protocol.ts';
import { isSafetyClassName } from '../safety.ts';
import type { Observation } from '../types';
import { dnf } from './dnf.ts';
import { SkillEditor } from './SkillEditor';
import { skillList } from './skills.ts';
import type { Adapter, Settings } from './workflow.ts';

interface EditorProps {
  adapter: Adapter;
  classes: string[];
  value: Settings;
  update: (patch: Partial<Settings>) => void;
  observation: Observation | null;
  disabled: boolean;
  composed: boolean;
  reset: () => void;
}

export function RecipeEditor({ adapter, classes, value, update, observation, disabled, composed, reset }: EditorProps) {
  const { bindings, action } = value;
  const names = classes.filter((name) => !isSafetyClassName(name));
  const isDnf = adapter === dnf;
  return (
    <fieldset className="vf-editor" disabled={disabled} aria-label="工作流设置">
      {(isDnf || !composed) && <div className="vf-fields">
        {adapter.roles.map(({ id, label, optional }) => (
          <label className="vr-inline-field" key={id}>
            <span>{label}{optional && '（可选）'}</span>
            <select value={bindings[id]} onChange={(event) => update({
              bindings: { ...bindings, [id]: event.target.value },
            })}>
              <option value="">{optional ? '不绑定' : '请选择类别'}</option>
              {names.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
        ))}
      </div>}
      {isDnf && <p className="vf-hint">
        已绑定「自己」时，仅采信角色框内的朝向标记。若左右朝向类别本身是角色全身框，可不绑定「自己」。
        位移推测只供参考，定向技能需要模型确认朝向。
      </p>}
      <div className="vf-fields">
        {!isDnf && !composed && <ActionFields action={action} onChange={(next) => update({ action: next })} />}
        <label className="vr-inline-field">
          <span>连续命中</span>
          <select value={value.stableFrames} onChange={(event) => update({ stableFrames: Number(event.target.value) })}>
            {[2, 3, 4, 5].map((n) => <option value={n} key={n}>{n} 帧</option>)}
          </select>
        </label>
        <label className="vr-inline-field">
          <span>最低置信度 {Math.round(value.confidence * 100)}%</span>
          <input type="range" min="50" max="95" step="5" value={Math.round(value.confidence * 100)}
            onChange={(event) => update({ confidence: Number(event.target.value) / 100 })} />
        </label>
      </div>
      {isDnf && <>
        <label className="vr-inline-field">
          <span>移动与转身键</span>
          <select value={value.arrowKeys ? 'arrow' : 'wasd'} onChange={e => update({ arrowKeys: e.target.value === 'arrow' })}>
            <option value="wasd">W / A / S / D</option>
            <option value="arrow">方向键 ↑ / ← / ↓ / →</option>
          </select>
        </label>
        <SkillEditor settings={value} update={update} names={names} classes={classes} observation={observation} />
        <label className="vf-check">
          <input type="checkbox" checked={value.move} onChange={(event) => update({ move: event.target.checked })} />
          已将移动键映射为 {value.arrowKeys ? '↑ / ← / ↓ / →' : 'W / A / S / D'}，允许自动对齐和接近（单次 100 ms）
        </label>
        {skillList(value).some((s) => s.enabled && s.directional) &&
          <label className="vf-check">
            <input type="checkbox" checked={!!value.turn} onChange={(event) => update({ turn: event.target.checked })} />
            已将左右移动映射为 {value.arrowKeys ? '← / →' : 'A / D'}，允许轻触转身（单次 60 ms，须复核朝向）
          </label>}
      </>}
      <div className="vf-meta">
        <span>{isDnf
          ? value.requireIdentity ? '在身份定位栏保存技能。其他设置仅本次生效。' : '设置随项目保存在本机，调整画面布局后请重新锁定技能槽。'
          : '选择鼠标动作后可在下方配置点击位置。'}</span>
        <button className="vr-button" type="button" onClick={reset}>恢复默认设置</button>
      </div>
    </fieldset>
  );
}

export function ActionFields({ action, onChange }: {
  action: SafeGameAction;
  onChange: (action: SafeGameAction) => void;
}) {
  return <>
    <label className="vr-inline-field">
      <span>执行动作</span>
      <select
        value={action.kind === 'keyTap' ? action.key : action.button}
        onChange={(event) => {
          const choice = event.target.value;
          const holdMs = action.holdMs;
          onChange(ALLOWED_MOUSE_BUTTONS.includes(choice as AllowedMouseButton)
            ? { kind: 'mouseClick', button: choice as AllowedMouseButton, holdMs }
            : { kind: 'keyTap', key: choice as AllowedGameKey, holdMs });
        }}
      >
        {ALLOWED_GAME_KEYS.map((key) => <option key={key} value={key}>{GAME_KEY_LABELS[key]}</option>)}
        {ALLOWED_MOUSE_BUTTONS.map((button) =>
          <option key={button} value={button}>单击{MOUSE_BUTTON_LABELS[button]}</option>)}
      </select>
    </label>
    <label className="vr-inline-field">
      <span>按住时长</span>
      <select value={action.holdMs} onChange={(event) =>
        onChange({ ...action, holdMs: Number(event.target.value) })}>
        {[30, 60, 100, 150, 200].map((ms) => <option value={ms} key={ms}>{ms} ms</option>)}
      </select>
    </label>
  </>;
}
