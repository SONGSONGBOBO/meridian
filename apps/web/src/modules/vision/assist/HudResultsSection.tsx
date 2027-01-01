import { Check, LocateFixed } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { Project } from '../types';
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from './assist-types.ts';
import { AssistAlert, AssistEmpty, AssistProgress, AssistSectionHeading } from './AssistDialogParts';
import type { HudMatchController } from './useHudMatch';

interface HudResultsSectionProps {
  project: Project;
  hud: HudMatchController;
  disabled: boolean;
  locked: boolean;
  onLocate: (id: string) => void;
}

export function HudResultsSection({
  project,
  hud,
  disabled,
  locked,
  onLocate,
}: HudResultsSectionProps) {
  const {
    sourceBox,
    threshold,
    scanBusy,
    hudApplying,
    scanProgress,
    hudError,
    hudMessage,
    evaluations,
    excludedHitIds,
    appliedHitIds,
    hitEvaluations,
    missedEvaluations,
    lowInfoEvaluations,
    errorEvaluations,
  } = hud;

  return (
    <section className="va-section va-results" aria-labelledby="va-results-heading">
      <AssistSectionHeading
        id="va-results-heading"
        title="3. 核对命中并应用待审框"
        description="先核对缩略图与分数；应用时仅写入仍为空白未审的样本。"
        badge={`${hitEvaluations.length} 命中`}
      />

      {scanProgress ? (
        <AssistProgress
          label={
            <span>
              {scanBusy
                ? `正在扫描 ${Math.min(scanProgress.processed + 1, scanProgress.total)}/${scanProgress.total}`
                : `扫描结束 ${scanProgress.processed}/${scanProgress.total}`}
              ：{scanProgress.current || '完成'}
            </span>
          }
          detail={
            <span>
              低信息 {scanProgress.lowInfo} · 失败 {scanProgress.errors}
            </span>
          }
          done={scanProgress.processed}
          total={scanProgress.total}
        />
      ) : null}

      {hudError ? <AssistAlert kind="danger">{hudError}</AssistAlert> : null}
      {hudMessage ? (
        <AssistAlert kind="info" live>
          {hudMessage}
        </AssistAlert>
      ) : null}

      {evaluations.length === 0 ? (
        <AssistEmpty compact>尚无匹配结果。扫描后可在此核对命中缩略图并逐项勾选。</AssistEmpty>
      ) : hitEvaluations.length === 0 ? (
        <AssistEmpty compact>
          当前阈值 {threshold.toFixed(2)} 下没有命中；可降低阈值或调整偏移后重扫。
        </AssistEmpty>
      ) : (
        <div className="va-hit-list">
          {hitEvaluations.map((evaluation) => {
            const applied = appliedHitIds.has(evaluation.sampleId);
            const excluded = excludedHitIds.has(evaluation.sampleId);
            return (
              <article
                key={evaluation.sampleId}
                className={`va-hit-card${applied ? ' applied' : ''}`}
              >
                <label className="va-hit-check">
                  <input
                    type="checkbox"
                    checked={!excluded && !applied}
                    disabled={applied || hudApplying || locked}
                    onChange={() => hud.toggleHitExcluded(evaluation.sampleId)}
                    aria-label={`选择 ${evaluation.sampleName}`}
                  />
                </label>
                <div className="va-thumb-frame">
                  {evaluation.thumbnailUrl ? (
                    <img
                      src={evaluation.thumbnailUrl}
                      alt={`${evaluation.sampleName} 与预测待审框缩略图`}
                      width={THUMBNAIL_WIDTH}
                      height={THUMBNAIL_HEIGHT}
                      loading="lazy"
                      decoding="async"
                    />
                  ) : (
                    <span>缩略图不可用</span>
                  )}
                </div>
                <div className="va-hit-meta">
                  <div className="va-hit-title">
                    <strong>{evaluation.sampleName}</strong>
                    <span className="va-score">{Math.round(evaluation.score * 100)}%</span>
                  </div>
                  <span>
                    偏移 {evaluation.offsetX >= 0 ? '+' : ''}
                    {evaluation.offsetX},{evaluation.offsetY >= 0 ? '+' : ''}
                    {evaluation.offsetY} px · 像素一致度{' '}
                    {Math.round(evaluation.pixelScore * 100)}%
                  </span>
                  <span>
                    {sourceBox
                      ? project.classes[sourceBox.classId] ?? `class ${sourceBox.classId}`
                      : ''}{' '}
                    · 将写入待审框
                  </span>
                  <div className="va-hit-actions">
                    {applied ? (
                      <span className="va-applied-pill">
                        <Check size={12} aria-hidden="true" />
                        已保存为待审
                      </span>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onLocate(evaluation.sampleId)}
                      disabled={disabled || locked}
                    >
                      <LocateFixed size={13} aria-hidden="true" />
                      查看
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {evaluations.length > 0 &&
      (missedEvaluations.length > 0 ||
        lowInfoEvaluations.length > 0 ||
        errorEvaluations.length > 0) ? (
        <details className="va-details">
          <summary>
            未命中 {missedEvaluations.length} · 低信息 {lowInfoEvaluations.length} · 失败{' '}
            {errorEvaluations.length}
          </summary>
          <ul>
            {missedEvaluations.slice(0, 12).map((evaluation) => (
              <li key={`miss:${evaluation.sampleId}`}>
                {evaluation.sampleName}：{Math.round(evaluation.score * 100)}%，低于阈值{' '}
                {threshold.toFixed(2)}
              </li>
            ))}
            {lowInfoEvaluations.slice(0, 12).map((evaluation) => (
              <li key={`low:${evaluation.sampleId}`}>
                {evaluation.sampleName}：纹理/低信息过滤，不参与判定
              </li>
            ))}
            {errorEvaluations.slice(0, 12).map((evaluation) => (
              <li key={`err:${evaluation.sampleId}`}>
                {evaluation.sampleName}：{evaluation.error}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
