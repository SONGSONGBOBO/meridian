import { FileText, LocateFixed } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { Project } from '../types';
import { MAX_VISIBLE_REASONS } from './assist-types.ts';
import { AssistEmpty, AssistSectionHeading } from './AssistDialogParts';
import type { YoloImportController } from './useYoloImport';

interface YoloPreflightSectionProps {
  project: Project;
  yolo: YoloImportController;
  disabled: boolean;
  locked: boolean;
  onLocate: (id: string) => void;
}

function reasonList(reasons: string[]) {
  return {
    visible: reasons.slice(0, MAX_VISIBLE_REASONS),
    remaining: Math.max(0, reasons.length - MAX_VISIBLE_REASONS),
  };
}

export function YoloPreflightSection({
  project,
  yolo,
  disabled,
  locked,
  onLocate,
}: YoloPreflightSectionProps) {
  const { preflight, appliedImportKeys } = yolo;
  return (
    <section className="va-section va-preflight" aria-labelledby="va-preflight-heading">
      <AssistSectionHeading
        id="va-preflight-heading"
        title="匹配预检"
        description="先核对映射与跳过原因；异常、重名、已审或有框的样本整份跳过，绝不覆写。"
        badge={preflight ? `${preflight.readySampleCount} 可导入` : undefined}
      />

      {!preflight ? (
        <AssistEmpty compact>
          选择 .txt 后显示映射、严格校验与跳过原因；预检阶段不写入。
        </AssistEmpty>
      ) : (
        <>
          <div className="va-preflight-summary">
            <span>
              <strong>{preflight.readySampleCount}</strong> 样本可导入
            </span>
            <span>
              <strong>{preflight.readyBoxCount}</strong> 个待审框
            </span>
            <span>
              <strong>{preflight.skippedCount}</strong> 跳过
            </span>
            <span>
              <strong>{preflight.errorCount}</strong> 错误
            </span>
          </div>
          <div className="va-preflight-list">
            {preflight.items.map((item) => {
              const reasons = reasonList(item.reasons);
              const applied = appliedImportKeys.has(item.key);
              const classSummary = [
                ...new Set(
                  item.classIds.map(
                    (classId) => `${classId} ${project.classes[classId] ?? ''}`.trim(),
                  ),
                ),
              ].join('、');
              return (
                <article
                  key={item.key}
                  className={`va-preflight-row ${item.status}${applied ? ' applied' : ''}`}
                >
                  <div className="va-preflight-file">
                    <FileText size={14} aria-hidden="true" />
                    <div>
                      <strong>{item.fileName}</strong>
                      <span>
                        {item.sampleName ? `→ ${item.sampleName}` : '未映射到空白未审样本'}
                      </span>
                    </div>
                  </div>
                  <div className="va-preflight-result">
                    <span className={`va-status-pill ${item.status}`}>
                      {applied
                        ? '已保存待审'
                        : item.status === 'ready'
                          ? '可导入'
                          : item.status === 'error'
                            ? '错误·整份跳过'
                            : '跳过'}
                    </span>
                    {item.status === 'ready' ? (
                      <span className="va-preflight-boxes">
                        {item.boxes.length} 框 · {classSummary}
                      </span>
                    ) : (
                      <div className="va-preflight-reasons">
                        {reasons.visible.map((reason) => (
                          <span key={reason}>{reason}</span>
                        ))}
                        {reasons.remaining > 0 ? (
                          <span>另有 {reasons.remaining} 条原因</span>
                        ) : null}
                      </div>
                    )}
                    {item.status === 'ready' && item.sampleId && !applied ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onLocate(item.sampleId as string)}
                        disabled={disabled || locked}
                      >
                        <LocateFixed size={13} aria-hidden="true" />
                        查看
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
