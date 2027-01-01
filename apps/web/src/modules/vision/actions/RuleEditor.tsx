import type { Project } from '../types';
import {
  MAX_CONSECUTIVE_FRAMES,
  MAX_COOLDOWN_MS,
  MAX_PRIORITY,
  MAX_RULE_NAME_LENGTH,
  MAX_TEXT_QUERY_LENGTH,
  classCategoryLabel,
  projectClassGroups,
} from './model.ts';
import type { GameActionRule } from './model.ts';
import {
  ACTION_MAX_HOLD_MS,
  ACTION_MIN_HOLD_MS,
  ALLOWED_GAME_KEYS,
  ALLOWED_MOUSE_BUTTONS,
  GAME_KEY_LABELS,
  MOUSE_BUTTON_LABELS,
} from './serial.ts';
import type { AllowedGameKey, AllowedMouseButton } from './serial.ts';

export interface RuleEditorProps {
  project: Project;
  projectId: string;
  rule: GameActionRule;
  errors: string[];
  isNew: boolean;
  onChange: (rule: GameActionRule) => void;
  onSave: () => void;
  onCancel: () => void;
}

function msToDateTimeLocal(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '';
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function dateTimeLocalToMs(value: string): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function finiteInput(value: string, fallback: number): number {
  if (value.trim() === '') return Number.NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function RuleEditor({
  project,
  projectId,
  rule,
  errors,
  isNew,
  onChange,
  onSave,
  onCancel,
}: RuleEditorProps) {
  const groups = projectClassGroups(project);
  const selectedClasses = new Set(rule.classIds);
  const updateRule = (patch: Partial<GameActionRule>) => onChange({ ...rule, ...patch });

  const toggleClass = (classId: number) => {
    const next = selectedClasses.has(classId)
      ? rule.classIds.filter((item) => item !== classId)
      : [...rule.classIds, classId];
    updateRule({ classIds: next });
  };

  const changeActionKind = (kind: GameActionRule['action']['kind']) => {
    if (kind === 'keyTap') {
      onChange({
        ...rule,
        action: { kind: 'keyTap', key: 'KeyW', holdMs: rule.action.holdMs },
      });
    } else {
      onChange({
        ...rule,
        action: { kind: 'mouseClick', button: 'left', holdMs: rule.action.holdMs },
      });
    }
  };

  return (
    <form
      className="vision-actions__editor"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <div className="vision-actions__subsection-head">
        <div>
          <h4>{isNew ? '新建规则' : '编辑规则'}</h4>
          <p>多选类别必须同时满足；可选文字条件只做本机包含匹配。</p>
        </div>
      </div>

      <div className="vision-actions__field">
        <label htmlFor="vision-rule-name">规则名称</label>
        <input
          id="vision-rule-name"
          type="text"
          value={rule.name}
          maxLength={MAX_RULE_NAME_LENGTH}
          placeholder="例如：技能就绪后配合场景轻触 W"
          onChange={(event) => updateRule({ name: event.target.value })}
          autoComplete="off"
        />
      </div>

      <fieldset className="vision-actions__fieldset">
        <legend>同时出现的类别（至少一项）</legend>
        <div className="vision-actions__class-groups">
          {groups.map((group) => (
            <div key={`${projectId}-${group.category}`} className="vision-actions__class-group">
              <div className="vision-actions__class-group-title">
                {group.label}
                {group.category === 'safety' && <span>仅用于人工暂停</span>}
              </div>
              <div className="vision-actions__class-options">
                {group.options.map((option) => {
                  const checked = selectedClasses.has(option.classId);
                  const inputId = `vision-rule-class-${projectId}-${group.category}-${option.classId}`;
                  return (
                    <label
                      key={option.classId}
                      className={`vision-actions__check-chip${checked ? ' is-selected' : ''}${
                        option.selectable ? '' : ' is-disabled'
                      }`}
                      htmlFor={inputId}
                      title={option.selectable ? option.name : '验证/登录类别只触发人工接管，不能绑定动作'}
                    >
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={checked}
                        disabled={!option.selectable}
                        onChange={() => toggleClass(option.classId)}
                      />
                      <span>{option.name}</span>
                      <small>#{option.classId}</small>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
          {groups.length === 0 && (
            <p className="vision-actions__hint">项目没有可用类别，请先在标注页创建类别。</p>
          )}
          {groups.every((group) => group.options.every((option) => !option.selectable)) && (
            <p className="vision-actions__hint">当前项目只有验证/登录类别，这些类别只用于暂停，不能建立动作规则。</p>
          )}
        </div>
      </fieldset>

      <div className="vision-actions__field">
        <label htmlFor="vision-rule-text">
          可选文字包含匹配
          <span className="vision-actions__label-note">不写入证据日志，也不发送给外部模型</span>
        </label>
        <input
          id="vision-rule-text"
          type="text"
          value={rule.textContains}
          maxLength={MAX_TEXT_QUERY_LENGTH}
          placeholder="留空表示不要求文字；填写后需本地 OCR 文本包含该片段"
          onChange={(event) => updateRule({ textContains: event.target.value })}
          autoComplete="off"
        />
      </div>

      <div className="vision-actions__two-col">
        <div className="vision-actions__field">
          <label htmlFor="vision-rule-confidence">
            置信门槛
            <span className="vision-actions__value">{Math.round(rule.confidenceThreshold * 100)}%</span>
          </label>
          <div className="vision-actions__range-row">
            <input
              id="vision-rule-confidence"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={Number.isFinite(rule.confidenceThreshold) ? rule.confidenceThreshold : 0}
              onChange={(event) => updateRule({ confidenceThreshold: Number(event.target.value) })}
            />
            <input
              className="vision-actions__number-short"
              type="number"
              min={0}
              max={1}
              step={0.01}
              aria-label="置信门槛数值"
              value={Number.isFinite(rule.confidenceThreshold) ? rule.confidenceThreshold : ''}
              onChange={(event) =>
                updateRule({ confidenceThreshold: finiteInput(event.target.value, Number.NaN) })
              }
            />
          </div>
        </div>

        <div className="vision-actions__field">
          <label htmlFor="vision-rule-debounce">连续帧去抖</label>
          <div className="vision-actions__suffix-input">
            <input
              id="vision-rule-debounce"
              type="number"
              min={1}
              max={MAX_CONSECUTIVE_FRAMES}
              step={1}
              value={Number.isFinite(rule.consecutiveFrames) ? rule.consecutiveFrames : ''}
              onChange={(event) =>
                updateRule({ consecutiveFrames: finiteInput(event.target.value, Number.NaN) })
              }
            />
            <span>帧</span>
          </div>
        </div>

        <div className="vision-actions__field">
          <label htmlFor="vision-rule-priority">优先级（数值越大越优先）</label>
          <input
            id="vision-rule-priority"
            type="number"
            min={0}
            max={MAX_PRIORITY}
            step={1}
            value={Number.isFinite(rule.priority) ? rule.priority : ''}
            onChange={(event) =>
              updateRule({ priority: finiteInput(event.target.value, Number.NaN) })
            }
          />
        </div>

        <div className="vision-actions__field">
          <label htmlFor="vision-rule-cooldown">发送后冷却</label>
          <div className="vision-actions__suffix-input">
            <input
              id="vision-rule-cooldown"
              type="number"
              min={0}
              max={MAX_COOLDOWN_MS / 1_000}
              step={0.1}
              value={Number.isFinite(rule.cooldownMs) ? rule.cooldownMs / 1_000 : ''}
              onChange={(event) =>
                updateRule({
                  cooldownMs: Math.round(finiteInput(event.target.value, Number.NaN) * 1_000),
                })
              }
            />
            <span>秒</span>
          </div>
        </div>
      </div>

      <div className="vision-actions__field">
        <label htmlFor="vision-rule-expiry">规则有效期（可选）</label>
        <div className="vision-actions__expiry-row">
          <input
            id="vision-rule-expiry"
            type="datetime-local"
            value={msToDateTimeLocal(rule.expiresAt)}
            onChange={(event) =>
              updateRule({ expiresAt: dateTimeLocalToMs(event.target.value) })
            }
          />
          <button
            type="button"
            className="vision-actions__button vision-actions__button--quiet"
            onClick={() => updateRule({ expiresAt: Date.now() + 15 * 60_000 })}
          >
            15 分钟后
          </button>
          <button
            type="button"
            className="vision-actions__button vision-actions__button--quiet"
            onClick={() => updateRule({ expiresAt: null })}
          >
            永不过期
          </button>
        </div>
      </div>

      <fieldset className="vision-actions__fieldset">
        <legend>单次动作建议（固定白名单）</legend>
        <div className="vision-actions__action-editor">
          <div className="vision-actions__field">
            <label htmlFor="vision-rule-action-kind">动作类型</label>
            <select
              id="vision-rule-action-kind"
              value={rule.action.kind}
              onChange={(event) =>
                changeActionKind(event.target.value as GameActionRule['action']['kind'])
              }
            >
              <option value="keyTap">单个游戏键轻触</option>
              <option value="mouseClick">当前指针位置单击鼠标</option>
            </select>
          </div>
          {rule.action.kind === 'keyTap' ? (
            <div className="vision-actions__field">
              <label htmlFor="vision-rule-key">受限游戏键</label>
              <select
                id="vision-rule-key"
                value={rule.action.key}
                onChange={(event) =>
                  updateRule({
                    action: {
                      kind: 'keyTap',
                      key: event.target.value as AllowedGameKey,
                      holdMs: rule.action.holdMs,
                    },
                  })
                }
              >
                {ALLOWED_GAME_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {GAME_KEY_LABELS[key]}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="vision-actions__field">
              <label htmlFor="vision-rule-mouse">鼠标按键</label>
              <select
                id="vision-rule-mouse"
                value={rule.action.button}
                onChange={(event) =>
                  updateRule({
                    action: {
                      kind: 'mouseClick',
                      button: event.target.value as AllowedMouseButton,
                      holdMs: rule.action.holdMs,
                    },
                  })
                }
              >
                {ALLOWED_MOUSE_BUTTONS.map((button) => (
                  <option key={button} value={button}>
                    {MOUSE_BUTTON_LABELS[button]}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="vision-actions__field">
            <label htmlFor="vision-rule-hold">轻触时长（毫秒）</label>
            <input
              id="vision-rule-hold"
              type="number"
              min={ACTION_MIN_HOLD_MS}
              max={ACTION_MAX_HOLD_MS}
              step={10}
              value={rule.action.holdMs}
              onChange={(event) =>
                updateRule({
                  action: { ...rule.action, holdMs: finiteInput(event.target.value, Number.NaN) },
                })
              }
            />
          </div>
        </div>
        <p className="vision-actions__hint">
          仅允许单个非修饰键轻触或当前指针位置单击；禁止命令脚本、文本注入、组合键、滚轮拖拽和系统控制。
        </p>
      </fieldset>

      {errors.length > 0 && (
        <ul className="vision-actions__errors" role="alert">
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      )}

      <div className="vision-actions__editor-actions">
        <button type="submit" className="vision-actions__button vision-actions__button--primary">
          保存规则
        </button>
        <button
          type="button"
          className="vision-actions__button vision-actions__button--quiet"
          onClick={onCancel}
        >
          取消
        </button>
        <p>{classCategoryLabel('safety')} 不会作为动作条件保存。</p>
      </div>
    </form>
  );
}
