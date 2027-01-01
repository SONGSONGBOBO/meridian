import type { Project } from '../types';
import type { YoloImportController } from './useYoloImport';
import { YoloFileSection } from './YoloFileSection';
import { YoloPreflightSection } from './YoloPreflightSection';
import './YoloImportPanel.css';

interface YoloImportPanelProps {
  project: Project;
  yolo: YoloImportController;
  disabled: boolean;
  locked: boolean;
  onLocate: (id: string) => void;
}

export function YoloImportPanel({
  project,
  yolo,
  disabled,
  locked,
  onLocate,
}: YoloImportPanelProps) {
  return (
    <div
      id="va-panel-yolo"
      role="tabpanel"
      aria-labelledby="va-tab-yolo"
      className="va-yolo-layout"
    >
      <YoloFileSection project={project} yolo={yolo} disabled={disabled} locked={locked} />
      <YoloPreflightSection
        project={project}
        yolo={yolo}
        disabled={disabled}
        locked={locked}
        onLocate={onLocate}
      />
    </div>
  );
}
