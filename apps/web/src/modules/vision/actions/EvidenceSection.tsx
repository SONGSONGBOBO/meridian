import { MAX_EVIDENCE_ENTRIES } from './model.ts';
import type { EvidenceEntry } from './model.ts';
import { evidenceLabel, formatClock } from './ui.ts';

export interface EvidenceSectionProps {
  entries: EvidenceEntry[];
  onClear: () => void;
}

export function EvidenceSection({ entries, onClear }: EvidenceSectionProps) {
  return (
    <section
      className="vision-actions__section vision-actions__evidence"
      aria-labelledby="vision-evidence-title"
    >
      <div className="vision-actions__section-head">
        <div>
          <h4 id="vision-evidence-title">脱敏证据日志</h4>
          <p>
            仅当前页面会话最近 {MAX_EVIDENCE_ENTRIES} 条；不持久化，不记录 OCR 原文、图片或令牌。
          </p>
        </div>
        <button
          type="button"
          className="vision-actions__button vision-actions__button--quiet"
          onClick={onClear}
          disabled={entries.length === 0}
        >
          清空本次日志
        </button>
      </div>
      {entries.length === 0 ? (
        <div className="vision-actions__empty is-compact">
          <p>尚无证据。仅记录类别、置信度、文字条件是否满足和处置结果。</p>
        </div>
      ) : (
        <ol className="vision-actions__evidence-list">
          {[...entries].reverse().slice(0, 30).map((entry) => (
            <li key={entry.id}>
              <div className="vision-actions__evidence-head">
                <span className={`vision-actions__evidence-status is-${entry.status}`}>
                  {evidenceLabel(entry.status)}
                </span>
                <time>{formatClock(entry.at)}</time>
                <span>帧 #{entry.frameId}</span>
                {entry.confidence !== undefined && (
                  <span>置信 {Math.round(entry.confidence * 100)}%</span>
                )}
              </div>
              <p>{entry.detail}</p>
              {(entry.ruleName || entry.actionLabel) && (
                <p className="vision-actions__evidence-meta">
                  {entry.ruleName}
                  {entry.actionLabel ? ` → ${entry.actionLabel}` : ''}
                </p>
              )}
              {entry.classNames && entry.classNames.length > 0 && (
                <p className="vision-actions__evidence-meta">
                  类别：{entry.classNames.join(' + ')}
                  {entry.textConditionMet === true
                    ? ' · 文字条件满足'
                    : entry.textConditionMet === false
                      ? ' · 文字条件未满足'
                      : ' · 无文字条件'}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
