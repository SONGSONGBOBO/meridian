import { AlertTriangle, Check, Send, X } from 'lucide-react';
import type {
  ActionConfirmation,
  RuleEvaluation,
  RuleMatch,
  SendActionGuardResult,
} from './model.ts';
import { ACTION_TTL_MS, describeSafeAction } from './serial.ts';
import { evidenceLabel } from './ui.ts';

export interface ProposalSectionProps {
  evaluation: RuleEvaluation | null;
  selected: RuleMatch | null;
  confirmation: ActionConfirmation | null;
  confirmationRemainingMs: number;
  sending: boolean;
  sendError: string | null;
  canOpenReview: boolean;
  reviewBlockReason: string;
  effectiveSendGuard: SendActionGuardResult;
  onOpenConfirmation: () => void;
  onCancelConfirmation: () => void;
  onConfirmSingleAction: () => void;
}

export function ProposalSection({
  evaluation,
  selected,
  confirmation,
  confirmationRemainingMs,
  sending,
  sendError,
  canOpenReview,
  reviewBlockReason,
  effectiveSendGuard,
  onOpenConfirmation,
  onCancelConfirmation,
  onConfirmSingleAction,
}: ProposalSectionProps) {
  return (
    <section className="vision-actions__section" aria-labelledby="vision-current-proposal-title">
      <div className="vision-actions__section-head">
        <div>
          <h4 id="vision-current-proposal-title">当前建议</h4>
          <p>优先级高者胜出；相同优先级按置信度、创建时间和编号稳定排序。</p>
        </div>
      </div>

      {!evaluation && (
        <p className="vision-actions__hint">等待识别观测；缺少观测时不会生成或发送动作。</p>
      )}
      {evaluation && (
        <div className={`vision-actions__decision is-${evaluation.status}`}>
          <div className="vision-actions__decision-status">
            <strong>{evidenceLabel(evaluation.status)}</strong>
            <span>{evaluation.reason}</span>
          </div>
          {selected && (
            <div className="vision-actions__proposal">
              <div>
                <strong>{selected.rule.name}</strong>
                <span>{describeSafeAction(selected.rule.action)}</span>
              </div>
              <dl>
                <div>
                  <dt>置信</dt>
                  <dd>{Math.round(selected.confidence * 100)}%</dd>
                </div>
                <div>
                  <dt>优先级</dt>
                  <dd>{selected.rule.priority}</dd>
                </div>
                <div>
                  <dt>类别</dt>
                  <dd>{selected.matchedClassNames.join(' + ')}</dd>
                </div>
                <div>
                  <dt>文字条件</dt>
                  <dd>
                    {selected.textConditionMet === null
                      ? '未配置'
                      : selected.textConditionMet
                        ? '已满足'
                        : '未满足'}
                  </dd>
                </div>
              </dl>
            </div>
          )}
          {!selected && evaluation.pending && (
            <div className="vision-actions__pending">
              <strong>{evaluation.pending.rule.name}</strong>
              <span>
                {evaluation.status === 'debouncing'
                  ? `连续帧进度 ${
                      evaluation.debounce[evaluation.pending.rule.id]?.count ?? 0
                    }/${evaluation.pending.rule.consecutiveFrames}`
                  : evaluation.status === 'cooldown'
                    ? '动作发送后的冷却尚未结束'
                    : evaluation.reason}
              </span>
            </div>
          )}
        </div>
      )}

      {selected && (
        <div className="vision-actions__confirm-area">
          {!confirmation && (
            <button
              type="button"
              className="vision-actions__button vision-actions__button--primary"
              disabled={!canOpenReview}
              onClick={onOpenConfirmation}
            >
              <Send size={14} /> 审阅并准备单次确认
            </button>
          )}
          {!confirmation && reviewBlockReason && (
            <p className="vision-actions__hint">当前不可确认发送：{reviewBlockReason}</p>
          )}
          {confirmation && (
            <div className="vision-actions__confirm-card" role="region" aria-label="单次动作确认">
              <div className="vision-actions__confirm-head">
                <strong>明确确认：只发送这一次动作</strong>
                <span className="vision-actions__countdown">
                  {Math.ceil(confirmationRemainingMs / 1_000)} 秒内有效
                </span>
              </div>
              <p>
                {selected.rule.name} → {describeSafeAction(selected.rule.action)}
              </p>
              <p className="vision-actions__hint">
                动作在 {ACTION_TTL_MS} ms 内有效，仅 1 次，不排队、不重试；确认前会再次检查活动共享会话、
                未暂停 / 急停、非验证状态、当前观测与握手状态。
              </p>
              <div className="vision-actions__confirm-actions">
                <button
                  type="button"
                  className="vision-actions__button vision-actions__button--primary"
                  disabled={!effectiveSendGuard.ok || sending}
                  onClick={onConfirmSingleAction}
                >
                  <Check size={14} /> {sending ? '等待 ACK…' : '确认发送 1 次'}
                </button>
                <button
                  type="button"
                  className="vision-actions__button vision-actions__button--quiet"
                  onClick={onCancelConfirmation}
                  disabled={sending}
                >
                  <X size={14} /> 取消
                </button>
              </div>
              {!effectiveSendGuard.ok && (
                <p className="vision-actions__inline-error">{effectiveSendGuard.reason}</p>
              )}
            </div>
          )}
          {sendError && (
            <p className="vision-actions__inline-error" role="alert">
              <AlertTriangle size={14} /> {sendError}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
