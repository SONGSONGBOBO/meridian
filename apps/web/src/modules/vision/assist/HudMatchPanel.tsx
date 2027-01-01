import type { Project } from '../types';
import { HudResultsSection } from './HudResultsSection';
import { HudTemplateSection } from './HudTemplateSection';
import type { HudMatchController } from './useHudMatch';
import './HudMatchPanel.css';

interface HudMatchPanelProps {
  project: Project;
  hud: HudMatchController;
  disabled: boolean;
  locked: boolean;
  onLocate: (id: string) => void;
}

export function HudMatchPanel({
  project,
  hud,
  disabled,
  locked,
  onLocate,
}: HudMatchPanelProps) {
  return (
    <div
      id="va-panel-hud"
      role="tabpanel"
      aria-labelledby="va-tab-hud"
      className="va-hud-layout"
    >
      <HudTemplateSection
        project={project}
        hud={hud}
        disabled={disabled}
        locked={locked}
      />
      <HudResultsSection
        project={project}
        hud={hud}
        disabled={disabled}
        locked={locked}
        onLocate={onLocate}
      />
    </div>
  );
}
