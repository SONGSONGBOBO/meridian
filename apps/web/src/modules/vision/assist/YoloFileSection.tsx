import { LoaderCircle, Upload } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { Project } from '../types';
import { MAX_LABEL_FILE_BYTES, MAX_YOLO_FILES } from './assist-types.ts';
import { formatBytes } from './assist-utils.ts';
import { AssistAlert, AssistProgress, AssistSectionHeading } from './AssistDialogParts';
import type { YoloImportController } from './useYoloImport';

interface YoloFileSectionProps {
  project: Project;
  yolo: YoloImportController;
  disabled: boolean;
  locked: boolean;
}

export function YoloFileSection({
  project,
  yolo,
  disabled,
  locked,
}: YoloFileSectionProps) {
  const {
    fileInputRef,
    yoloReading,
    yoloReadProgress,
    importProgress,
    usedClassIds,
    yoloNotice,
    yoloError,
    yoloMessage,
  } = yolo;

  return (
    <section className="va-section">
      <AssistSectionHeading
        title="YOLO detection 类别顺序"
        description={`classId 按项目类别下标（0 起），类别仅追加。每批最多 ${MAX_YOLO_FILES} 个 .txt，单文件不超过 ${formatBytes(MAX_LABEL_FILE_BYTES)}。`}
        badge={`${project.classes.length} 类`}
      />
      <div className="va-class-order" aria-label="YOLO 类别编号顺序">
        {project.classes.map((className, index) => (
          <span
            key={`${index}:${className}`}
            className={`va-class-chip${usedClassIds.has(index) ? ' used' : ''}`}
          >
            <code>{index}</code>
            <span>{className}</span>
          </span>
        ))}
      </div>
      <div className="va-inline-hint">
        每行严格 5 列：classId cx cy w h（中心坐标，0..1）；任一行非法，该文件整份跳过。
      </div>

      <div className="va-file-pick">
        <input
          ref={fileInputRef}
          className="va-file-input"
          type="file"
          accept=".txt,text/plain"
          multiple
          tabIndex={-1}
          onChange={(event) => void yolo.handleYoloFiles(event.target.files)}
          aria-label="选择 YOLO detection .txt 文件"
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || locked}
        >
          {yoloReading ? (
            <LoaderCircle size={14} className="va-spin" aria-hidden="true" />
          ) : (
            <Upload size={14} aria-hidden="true" />
          )}
          {yoloReading && yoloReadProgress
            ? `读取中 ${yoloReadProgress.done}/${yoloReadProgress.total}`
            : '选择 YOLO .txt 文件'}
        </Button>
        <span>
          仅读取所选 .txt，不递归扫描目录；按同名图像映射（忽略扩展名与大小写）。
        </span>
      </div>

      {yoloNotice ? <AssistAlert kind="warning">{yoloNotice}</AssistAlert> : null}
      {yoloError ? <AssistAlert kind="danger">{yoloError}</AssistAlert> : null}
      {yoloMessage ? (
        <AssistAlert kind="info" live>
          {yoloMessage}
        </AssistAlert>
      ) : null}
      {importProgress ? (
        <AssistProgress
          label={`串行导入 ${importProgress.done}/${importProgress.total} 个样本`}
          detail="每个响应更新 rev"
          done={importProgress.done}
          total={importProgress.total}
        />
      ) : null}
      {yoloReadProgress && !importProgress ? (
        <AssistProgress
          label={`后台校验 ${yoloReadProgress.done}/${yoloReadProgress.total} 个文件`}
          detail="解析在 Worker 中执行"
          done={yoloReadProgress.done}
          total={yoloReadProgress.total}
        />
      ) : null}
    </section>
  );
}
