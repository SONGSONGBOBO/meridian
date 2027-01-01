import './AssistTools.css';
import { useEffect, useRef, useState } from 'react';
import {
  Check,
  FileText,
  LoaderCircle,
  ScanSearch,
  ShieldCheck,
  Upload,
  WandSparkles,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import type { Project } from '../types';
import type { AssistMode } from './assist-types.ts';
import { HudMatchPanel } from './HudMatchPanel';
import { YoloImportPanel } from './YoloImportPanel';
import { useAssistPersistence } from './useAssistPersistence';
import { useHudMatch } from './useHudMatch';
import { useYoloImport } from './useYoloImport';
import { AssistWorkerClient } from './assist-worker-client';

interface AssistToolsProps {
  project: Project;
  selectedId: string | null;
  onProject: (next: Project) => void;
  onSelect: (id: string) => void;
  disabled: boolean;
}

export function AssistTools({
  project,
  selectedId,
  onProject,
  onSelect,
  disabled,
}: AssistToolsProps) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<AssistMode>('hud');
  const openProjectIdRef = useRef<string | null>(null);
  const operationFlagsRef = useRef({ hud: false, yolo: false });
  const closeNowRef = useRef<() => void>(() => undefined);
  const workerRef = useRef<AssistWorkerClient | null>(null);
  if (!workerRef.current) workerRef.current = new AssistWorkerClient();
  const worker = workerRef.current;

  const persistence = useAssistPersistence(project, onProject);
  const hud = useHudMatch({
    project,
    disabled,
    persistence,
    worker,
    onCloseNow: () => closeNowRef.current(),
    operationFlagsRef,
  });
  const yolo = useYoloImport({
    project,
    disabled,
    persistence,
    worker,
    onCloseNow: () => closeNowRef.current(),
    operationFlagsRef,
  });
  const anythingBusy = hud.busy || yolo.busy;
  const mutationBusy = hud.hudApplying || yolo.importBusy;

  useEffect(
    () => () => {
      workerRef.current?.terminate();
    },
    [],
  );

  const resetAllTransient = () => {
    hud.resetAll();
    yolo.resetAll();
    persistence.resetMutationSession();
  };

  const handleCloseNow = () => {
    resetAllTransient();
    setMode('hud');
    openProjectIdRef.current = null;
    setOpen(false);
  };
  closeNowRef.current = handleCloseNow;

  const handleOpenChange = (next: boolean) => {
    if (next) {
      if (disabled) return;
      resetAllTransient();
      persistence.saveCancelRef.current = false;
      const currentProject = persistence.latestProjectRef.current;
      hud.prepare(currentProject, selectedId);
      setMode('hud');
      openProjectIdRef.current = currentProject.id;
      setOpen(true);
      return;
    }
    if (persistence.requestCloseDuringMutation()) return;
    handleCloseNow();
  };

  useEffect(() => {
    if (!open || openProjectIdRef.current === project.id) return;
    resetAllTransient();
    persistence.saveCancelRef.current = false;
    const currentProject = persistence.latestProjectRef.current;
    openProjectIdRef.current = currentProject.id;
    hud.prepare(currentProject, selectedId);
    setMode('hud');
  }, [open, project.id]);

  const locateSample = (id: string) => {
    if (disabled || anythingBusy || persistence.mutationBusyRef.current) return;
    onSelect(id);
    handleCloseNow();
  };

  const switchMode = (nextMode: AssistMode) => {
    if (nextMode === mode || anythingBusy || persistence.mutationBusyRef.current) return;
    if (mode === 'hud') hud.clearGeneratedResults();
    else yolo.clearGenerated();
    setMode(nextMode);
  };

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => handleOpenChange(true)}
        aria-haspopup="dialog"
      >
        <WandSparkles size={14} aria-hidden="true" />
        辅助标注
      </Button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent size="xl" className="vision-assist va-dialog">
          <DialogHeader>
            <div>
              <DialogTitle className="va-title">
                <span className="va-title-icon" aria-hidden="true">
                  <WandSparkles size={16} />
                </span>
                辅助标注
              </DialogTitle>
              <DialogDescription className="va-description">
                首批无权重也能生成待审框：固定 HUD 图标本地匹配，或从 YOLO 标签导入；结果保持待审，不自动确认。
              </DialogDescription>
            </div>
          </DialogHeader>

          <DialogBody className="va-body">
            <div className="va-safety-note">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <strong>本机处理 · 安全类跳过</strong>
                <span>
                  只读取所选帧或 .txt，不递归扫描目录、不上传外部；验证/验证码/登录/安全挑战类交由人工处理。
                </span>
              </div>
            </div>

            <div className="va-tabs" role="tablist" aria-label="辅助标注方式">
              <button
                type="button"
                role="tab"
                id="va-tab-hud"
                aria-controls="va-panel-hud"
                aria-selected={mode === 'hud'}
                className="va-tab"
                onClick={() => switchMode('hud')}
                disabled={anythingBusy || persistence.mutationBusyRef.current}
              >
                <ScanSearch size={15} aria-hidden="true" />
                固定 HUD 匹配
              </button>
              <button
                type="button"
                role="tab"
                id="va-tab-yolo"
                aria-controls="va-panel-yolo"
                aria-selected={mode === 'yolo'}
                className="va-tab"
                onClick={() => switchMode('yolo')}
                disabled={anythingBusy || persistence.mutationBusyRef.current}
              >
                <FileText size={15} aria-hidden="true" />
                YOLO 文本导入
              </button>
            </div>

            {mode === 'hud' ? (
              <HudMatchPanel
                project={project}
                hud={hud}
                disabled={disabled}
                locked={anythingBusy}
                onLocate={locateSample}
              />
            ) : (
              <YoloImportPanel
                project={project}
                yolo={yolo}
                disabled={disabled}
                locked={anythingBusy}
                onLocate={locateSample}
              />
            )}
          </DialogBody>

          <DialogFooter className="va-footer">
            <div className="va-footer-status" aria-live="polite">
              {persistence.mutationClosePending ? (
                <span>当前样本保存完成后停止并关闭…</span>
              ) : hud.scanBusy ? (
                <span>正在本地匹配；取消不会保存任何框。</span>
              ) : yolo.yoloReading ? (
                <span>正在后台校验所选 .txt 文件；取消不会保存任何框。</span>
              ) : mutationBusy ? (
                <span>正在按 rev 串行保存；当前项完成后可安全取消后续。</span>
              ) : mode === 'hud' ? (
                <span>将应用 {hud.applyableHits.length} 个待审框。</span>
              ) : (
                <span>
                  {yolo.remainingReadyItems.length} 个样本、{yolo.remainingImportBoxes}{' '}
                  个框将作为待审导入。
                </span>
              )}
            </div>
            <div className="va-footer-actions">
              {hud.scanBusy ? (
                <Button variant="outline" size="sm" onClick={hud.cancelHudScan}>
                  取消扫描
                </Button>
              ) : null}
              {mutationBusy ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={mode === 'hud' ? hud.cancelMutation : yolo.cancelMutation}
                >
                  取消后续
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" onClick={() => handleOpenChange(false)}>
                关闭
              </Button>
              {mode === 'hud' ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void hud.applyHudMatches()}
                  disabled={
                    disabled ||
                    anythingBusy ||
                    persistence.mutationBusyRef.current ||
                    hud.applyableHits.length === 0
                  }
                >
                  {hud.hudApplying ? (
                    <LoaderCircle size={14} className="va-spin" aria-hidden="true" />
                  ) : (
                    <Check size={14} aria-hidden="true" />
                  )}
                  应用 {hud.applyableHits.length} 个待审框
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void yolo.applyYoloImport()}
                  disabled={
                    disabled ||
                    anythingBusy ||
                    persistence.mutationBusyRef.current ||
                    yolo.remainingReadyItems.length === 0
                  }
                >
                  {yolo.importBusy ? (
                    <LoaderCircle size={14} className="va-spin" aria-hidden="true" />
                  ) : (
                    <Upload size={14} aria-hidden="true" />
                  )}
                  导入 {yolo.remainingImportBoxes} 个待审框
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
