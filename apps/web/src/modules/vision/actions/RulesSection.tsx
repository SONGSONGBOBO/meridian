import { Cpu, Plus, Trash2 } from 'lucide-react';
import type { Project } from '../types';
import { RuleEditor } from './RuleEditor.tsx';
import { ruleSummary } from './model.ts';
import type { GameActionRule } from './model.ts';
import { describeSafeAction } from './serial.ts';

export interface RulesSectionProps {
  project: Project;
  rules: GameActionRule[];
  editorRule: GameActionRule | null;
  editorErrors: string[];
  editingExistingId: string | null;
  pendingDeleteId: string | null;
  onNewRule: () => void;
  onEditRule: (rule: GameActionRule) => void;
  onChangeEditor: (rule: GameActionRule) => void;
  onSaveRule: () => void;
  onCancelEditor: () => void;
  onToggleRule: (rule: GameActionRule) => void;
  onDeleteRule: (ruleId: string) => void;
  onClearPendingDelete: () => void;
}

export function RulesSection({
  project,
  rules,
  editorRule,
  editorErrors,
  editingExistingId,
  pendingDeleteId,
  onNewRule,
  onEditRule,
  onChangeEditor,
  onSaveRule,
  onCancelEditor,
  onToggleRule,
  onDeleteRule,
  onClearPendingDelete,
}: RulesSectionProps) {
  const now = Date.now();
  return (
    <>
      <section className="vision-actions__section" aria-labelledby="vision-rule-list-title">
        <div className="vision-actions__section-head">
          <div>
            <h4 id="vision-rule-list-title">规则列表</h4>
            <p>按当前项目独立保存；过期规则不再触发。</p>
          </div>
          <button
            type="button"
            className="vision-actions__button vision-actions__button--primary"
            onClick={onNewRule}
          >
            <Plus size={14} /> 新建规则
          </button>
        </div>

        {rules.length === 0 && (
          <div className="vision-actions__empty">
            <Cpu size={22} />
            <p>还没有动作规则。新建规则后可离线模拟；不会自动发送。</p>
          </div>
        )}

        {rules.length > 0 && (
          <ul className="vision-actions__rule-list">
            {rules.map((rule) => {
              const expired = rule.expiresAt !== null && now >= rule.expiresAt;
              return (
                <li
                  key={rule.id}
                  className={`vision-actions__rule-card${rule.enabled ? '' : ' is-disabled'}${
                    expired ? ' is-expired' : ''
                  }`}
                >
                  <div className="vision-actions__rule-card-main">
                    <div className="vision-actions__rule-card-title">
                      <strong>{rule.name}</strong>
                      {!rule.enabled && <span className="vision-actions__chip">已停用</span>}
                      {expired && <span className="vision-actions__chip is-warning">已过期</span>}
                    </div>
                    <p className="vision-actions__rule-summary">{ruleSummary(rule, project)}</p>
                    <p className="vision-actions__rule-action">{describeSafeAction(rule.action)}</p>
                    {rule.expiresAt !== null && (
                      <p className="vision-actions__rule-expiry">
                        有效期至 {new Date(rule.expiresAt).toLocaleString('zh-CN', { hour12: false })}
                      </p>
                    )}
                  </div>
                  <div className="vision-actions__rule-actions">
                    <button
                      type="button"
                      className="vision-actions__button vision-actions__button--quiet"
                      onClick={() => onToggleRule(rule)}
                    >
                      {rule.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="vision-actions__button vision-actions__button--quiet"
                      onClick={() => onEditRule(rule)}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className={`vision-actions__button ${
                        pendingDeleteId === rule.id
                          ? 'vision-actions__button--danger'
                          : 'vision-actions__button--quiet'
                      }`}
                      onClick={() => onDeleteRule(rule.id)}
                      onBlur={() => {
                        if (pendingDeleteId === rule.id) onClearPendingDelete();
                      }}
                    >
                      <Trash2 size={13} />
                      {pendingDeleteId === rule.id ? '确认删除' : '删除'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {editorRule && (
        <section className="vision-actions__section">
          <RuleEditor
            project={project}
            projectId={project.id}
            rule={editorRule}
            errors={editorErrors}
            isNew={editingExistingId === null}
            onChange={onChangeEditor}
            onSave={onSaveRule}
            onCancel={onCancelEditor}
          />
        </section>
      )}
    </>
  );
}
