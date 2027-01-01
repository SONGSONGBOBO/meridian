import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from 'react';
import {
  Check,
  Copy,
  Film,
  Hand,
  ImagePlus,
  LoaderCircle,
  MousePointer2,
  Redo2,
  Save,
  Square,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { errorMessage } from '../../../lib/http';
import { isStaleConflict, visionApi } from '../api';
import type { Box, Project, Sample } from '../types';
import { AssistTools } from '../assist/AssistTools';
import { CanvasStage } from './CanvasStage';
import { ImportDialog } from './ImportDialog';
import { Inspector } from './Inspector';
import { SampleRail } from './SampleRail';
import {
  adjacentSample,
  boxesEqual,
  cloneBoxes,
  filterSamples,
  moveBox,
  previousInGroup,
  recordHistory,
  redoHistory,
  undoHistory,
  type BoxHistory,
  type CanvasTool,
  type SampleFilter,
} from './model';

const EMPTY_HISTORY: BoxHistory = { past: [], future: [] };

export interface AnnotationWorkspaceHandle {
  saveAllDirty: () => Promise<boolean>;
  discardAll: () => void;
  hasDirty: () => boolean;
}

interface AnnotationWorkspaceProps {
  project: Project;
  selectedId?: string | null;
  onSelectedChange?: (id: string | null) => void;
  onProject: (project: Project) => void;
  onDirtyChange: (dirty: boolean) => void;
  onManageProject: () => void;
}

function dirtyEntries(project: Project, drafts: Record<string, Box[]>) {
  return Object.entries(drafts).filter(([id, boxes]) => {
    const image = project.images.find((sample) => sample.id === id);
    return Boolean(image && !boxesEqual(boxes, image.boxes));
  });
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
  );
}

function saveErrorMessage(error: unknown) {
  if (isStaleConflict(error)) {
    return '项目版本已更新，本次修改尚未保存。请重新载入项目后重试。';
  }
  return errorMessage(error);
}

export const AnnotationWorkspace = forwardRef<
  AnnotationWorkspaceHandle,
  AnnotationWorkspaceProps
>(function AnnotationWorkspace(
  {
    project,
    selectedId: controlledSelectedId,
    onSelectedChange,
    onProject,
    onDirtyChange,
    onManageProject,
  },
  ref,
) {
  const [selectedId, setSelectedId] = useState<string | null>(
    controlledSelectedId &&
      project.images.some((sample) => sample.id === controlledSelectedId)
      ? controlledSelectedId
      : project.images[0]?.id ?? null,
  );
  const [filter, setFilter] = useState<SampleFilter>('all');
  const [query, setQuery] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Box[]>>({});
  const [histories, setHistories] = useState<Record<string, BoxHistory>>({});
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [activeClassId, setActiveClassId] = useState(0);
  const [tool, setTool] = useState<CanvasTool>('draw');
  const [saving, setSaving] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importInitialFiles, setImportInitialFiles] = useState<File[] | undefined>(undefined);
  const [importInitialTab, setImportInitialTab] = useState<'images' | 'videos'>('images');
  const [dropActive, setDropActive] = useState(false);

  const projectRef = useRef(project);
  const onProjectRef = useRef(onProject);
  const onSelectedChangeRef = useRef(onSelectedChange);
  const draftsRef = useRef(drafts);
  const historiesRef = useRef(histories);
  const selectedIdRef = useRef(selectedId);
  const selectedIndexRef = useRef(selectedIndex);
  const currentBoxesRef = useRef<Box[]>([]);
  const savingRef = useRef(false);
  const importOpenRef = useRef(importOpen);
  const filteredRef = useRef<Sample[]>([]);

  projectRef.current = project;
  onProjectRef.current = onProject;
  onSelectedChangeRef.current = onSelectedChange;
  draftsRef.current = drafts;
  historiesRef.current = histories;
  selectedIdRef.current = selectedId;
  selectedIndexRef.current = selectedIndex;
  importOpenRef.current = importOpen;

  const selectedImage = useMemo(
    () => project.images.find((sample) => sample.id === selectedId) ?? null,
    [project.images, selectedId],
  );
  const currentBoxes = selectedImage
    ? drafts[selectedImage.id] ?? selectedImage.boxes
    : [];
  currentBoxesRef.current = currentBoxes;

  const filtered = useMemo(
    () => filterSamples(project.images, filter, query),
    [project.images, filter, query],
  );
  filteredRef.current = filtered;

  const dirtyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, boxes] of Object.entries(drafts)) {
      const image = project.images.find((sample) => sample.id === id);
      if (image && !boxesEqual(boxes, image.boxes)) ids.add(id);
    }
    return ids;
  }, [drafts, project.images]);
  const dirty = dirtyIds.size > 0;
  const currentDirty = Boolean(selectedImage && dirtyIds.has(selectedImage.id));

  const previousSample = useMemo(
    () => (selectedImage ? previousInGroup(project.images, selectedImage.id) : null),
    [project.images, selectedImage],
  );
  const currentHistory = selectedImage
    ? histories[selectedImage.id] ?? EMPTY_HISTORY
    : EMPTY_HISTORY;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (selectedId && project.images.some((sample) => sample.id === selectedId)) return;
    const first = project.images[0]?.id ?? null;
    selectedIdRef.current = first;
    setSelectedId(first);
  }, [project.images, selectedId]);

  useEffect(() => {
    setSelectedIndex(null);
  }, [selectedId]);

  useEffect(() => {
    onSelectedChangeRef.current?.(selectedId);
  }, [selectedId]);

  useEffect(() => {
    if (selectedIndex !== null && selectedIndex >= currentBoxes.length) {
      setSelectedIndex(null);
    }
  }, [currentBoxes.length, selectedIndex]);

  useEffect(() => {
    if (!project.classes.length) {
      setActiveClassId(0);
      if (tool === 'draw') setTool('select');
    } else if (activeClassId >= project.classes.length) {
      setActiveClassId(project.classes.length - 1);
    }
  }, [activeClassId, project.classes.length, tool]);

  const applyProject = useCallback((updated: Project) => {
    projectRef.current = updated;
    onProjectRef.current(updated);
  }, []);

  const updateDraft = useCallback((id: string, boxes: Box[]) => {
    const image = projectRef.current.images.find((sample) => sample.id === id);
    const next = { ...draftsRef.current };
    if (image && boxesEqual(boxes, image.boxes)) {
      delete next[id];
    } else {
      next[id] = cloneBoxes(boxes);
    }
    draftsRef.current = next;
    if (id === selectedIdRef.current) currentBoxesRef.current = cloneBoxes(boxes);
    setDrafts(next);
  }, []);

  const setHistoryFor = useCallback((id: string, history: BoxHistory) => {
    const next = { ...historiesRef.current, [id]: history };
    historiesRef.current = next;
    setHistories(next);
  }, []);

  const pushHistory = useCallback(
    (id: string, before: Box[]) => {
      const previous = historiesRef.current[id] ?? EMPTY_HISTORY;
      setHistoryFor(id, recordHistory(previous, before));
    },
    [setHistoryFor],
  );

  const selectSample = useCallback((id: string) => {
    selectedIdRef.current = id;
    setSelectedId(id);
    setSelectedIndex(null);
  }, []);

  useEffect(() => {
    if (
      controlledSelectedId &&
      controlledSelectedId !== selectedIdRef.current &&
      project.images.some((sample) => sample.id === controlledSelectedId)
    ) {
      selectSample(controlledSelectedId);
    }
  }, [controlledSelectedId, project.images, selectSample]);

  const liveBoxes = useCallback(
    (next: Box[]) => {
      const id = selectedIdRef.current;
      if (!id) return;
      const image = projectRef.current.images.find((sample) => sample.id === id);
      if (!image) return;
      const nextDrafts = { ...draftsRef.current };
      if (boxesEqual(next, image.boxes)) delete nextDrafts[id];
      else nextDrafts[id] = cloneBoxes(next);
      draftsRef.current = nextDrafts;
      currentBoxesRef.current = cloneBoxes(next);
      setDrafts(nextDrafts);
    },
    [],
  );

  const commitInteraction = useCallback(
    (before: Box[]) => {
      const id = selectedIdRef.current;
      if (id) pushHistory(id, before);
    },
    [pushHistory],
  );

  const mutateCurrent = useCallback(
    (next: Box[]) => {
      const id = selectedIdRef.current;
      if (!id) return;
      const before = cloneBoxes(currentBoxesRef.current);
      if (boxesEqual(before, next)) return;
      pushHistory(id, before);
      updateDraft(id, next);
    },
    [pushHistory, updateDraft],
  );

  const addBox = useCallback(
    (box: Box) => {
      if (!projectRef.current.classes.length) {
        toast.error('请先追加一个标注类别');
        return;
      }
      const before = cloneBoxes(currentBoxesRef.current);
      mutateCurrent([...before, box]);
      setSelectedIndex(before.length);
    },
    [mutateCurrent],
  );

  const deleteBox = useCallback(
    (index: number) => {
      const before = currentBoxesRef.current;
      if (index < 0 || index >= before.length) return;
      const next = before.filter((_, boxIndex) => boxIndex !== index);
      mutateCurrent(next);
      setSelectedIndex((current) => {
        if (current === null) return null;
        if (current === index) return null;
        return current > index ? current - 1 : current;
      });
    },
    [mutateCurrent],
  );

  const changeSelectedClass = useCallback(
    (classId: number) => {
      const index = selectedIndexRef.current;
      if (index === null || !projectRef.current.classes[classId]) return;
      const next = currentBoxesRef.current.map((box, boxIndex) =>
        boxIndex === index ? { ...box, classId } : { ...box },
      );
      mutateCurrent(next);
    },
    [mutateCurrent],
  );

  const clearBoxes = useCallback(() => {
    mutateCurrent([]);
    setSelectedIndex(null);
  }, [mutateCurrent]);

  const undo = useCallback(() => {
    const id = selectedIdRef.current;
    if (!id) return;
    const result = undoHistory(historiesRef.current[id] ?? EMPTY_HISTORY, currentBoxesRef.current);
    if (!result) return;
    setHistoryFor(id, result.history);
    updateDraft(id, result.boxes);
    setSelectedIndex((current) =>
      current !== null && current >= result.boxes.length ? null : current,
    );
  }, [setHistoryFor, updateDraft]);

  const redo = useCallback(() => {
    const id = selectedIdRef.current;
    if (!id) return;
    const result = redoHistory(historiesRef.current[id] ?? EMPTY_HISTORY, currentBoxesRef.current);
    if (!result) return;
    setHistoryFor(id, result.history);
    updateDraft(id, result.boxes);
    setSelectedIndex((current) =>
      current !== null && current >= result.boxes.length ? null : current,
    );
  }, [setHistoryFor, updateDraft]);

  const copyPrevious = useCallback(() => {
    const currentId = selectedIdRef.current;
    if (!currentId) return;
    const samples = projectRef.current.images;
    const previous = previousInGroup(samples, currentId);
    if (!previous) {
      toast.info('上一帧不在同一个视频分组中');
      return;
    }
    const source = draftsRef.current[previous.id] ?? previous.boxes;
    const next = cloneBoxes(source);
    const before = cloneBoxes(currentBoxesRef.current);
    if (boxesEqual(before, next)) {
      toast.info('与上一帧的标注一致');
      return;
    }
    pushHistory(currentId, before);
    updateDraft(currentId, next);
    setSelectedIndex(null);
    toast.success(
      next.length ? `已复制上一帧的 ${next.length} 个框` : '已复制上一帧的空框',
    );
  }, [pushHistory, updateDraft]);

  const saveSingle = useCallback(
    async (
      reviewed: boolean,
      kind: 'pending' | 'positive' | 'negative',
    ): Promise<boolean> => {
      if (savingRef.current) return false;
      const id = selectedIdRef.current;
      if (!id) {
        toast.error('请先选择样本');
        return false;
      }
      const base = projectRef.current;
      const image = base.images.find((sample) => sample.id === id);
      if (!image) return false;
      const boxes = cloneBoxes(currentBoxesRef.current);
      if (kind === 'positive' && boxes.length === 0) {
        toast.error('请先绘制至少一个标注框');
        return false;
      }
      if (kind === 'negative' && boxes.length > 0) {
        toast.error('确认负样本前请先清空本帧标注框');
        return false;
      }
      savingRef.current = true;
      setSaving(true);
      try {
        const response = await visionApi.saveImage(base.id, id, base.revision, boxes, reviewed);
        const updated: Project = {
          ...base,
          revision: response.revision,
          images: base.images.map((sample) =>
            sample.id === id ? response.image : sample,
          ),
        };
        applyProject(updated);
        const latestDraft = draftsRef.current[id];
        if (latestDraft && boxesEqual(latestDraft, boxes)) {
          const next = { ...draftsRef.current };
          delete next[id];
          draftsRef.current = next;
          setDrafts(next);
        }
        toast.success(
          kind === 'pending'
            ? '已保存为待审'
            : kind === 'positive'
              ? '已人工确认为正样本'
              : '已人工确认为负样本',
        );
        return true;
      } catch (error) {
        toast.error(saveErrorMessage(error));
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [applyProject],
  );

  const saveAllDirty = useCallback(async (): Promise<boolean> => {
    if (savingRef.current) return false;
    const base = projectRef.current;
    const entries = dirtyEntries(base, draftsRef.current);
    if (!entries.length) return true;
    savingRef.current = true;
    setSaving(true);
    let local = base;
    let failed = false;
    for (const [id, boxes] of entries) {
      const image = local.images.find((sample) => sample.id === id);
      if (!image) continue;
      const snapshot = cloneBoxes(boxes);
      try {
        const response = await visionApi.saveImage(
          local.id,
          id,
          local.revision,
          snapshot,
          image.reviewed,
        );
        local = {
          ...local,
          revision: response.revision,
          images: local.images.map((sample) =>
            sample.id === id ? response.image : sample,
          ),
        };
        applyProject(local);
        const latestDraft = draftsRef.current[id];
        if (latestDraft && boxesEqual(latestDraft, snapshot)) {
          const next = { ...draftsRef.current };
          delete next[id];
          draftsRef.current = next;
          setDrafts(next);
        }
      } catch (error) {
        toast.error(saveErrorMessage(error));
        failed = true;
        break;
      }
    }
    savingRef.current = false;
    setSaving(false);
    return !failed;
  }, [applyProject]);

  const discardAll = useCallback(() => {
    draftsRef.current = {};
    historiesRef.current = {};
    setDrafts({});
    setHistories({});
    setSelectedIndex(null);
  }, []);

  const hasDirty = useCallback(
    () => dirtyEntries(projectRef.current, draftsRef.current).length > 0,
    [],
  );

  useImperativeHandle(
    ref,
    () => ({ saveAllDirty, discardAll, hasDirty }),
    [discardAll, hasDirty, saveAllDirty],
  );

  const appendClass = useCallback(
    async (rawName: string): Promise<string | null> => {
      const name = rawName.trim();
      if (!name) return '类别名称不能为空';
      if (name.length > 64) return '类别名称不能超过 64 个字符';
      const base = projectRef.current;
      if (base.classes.includes(name)) return '已存在同名类别';
      try {
        const updated = await visionApi.updateProject(base.id, {
          revision: base.revision,
          name: base.name,
          classes: [...base.classes, name],
        });
        applyProject(updated);
        setActiveClassId(base.classes.length);
        toast.success(`已追加类别「${name}」`);
        return null;
      } catch (error) {
        const message = saveErrorMessage(error);
        toast.error(message);
        return message;
      }
    },
    [applyProject],
  );

  const changeFilter = useCallback(
    (nextFilter: SampleFilter) => {
      setFilter(nextFilter);
      const nextList = filterSamples(projectRef.current.images, nextFilter, query);
      if (
        nextList.length &&
        (!selectedIdRef.current ||
          !nextList.some((sample) => sample.id === selectedIdRef.current))
      ) {
        selectSample(nextList[0].id);
      }
    },
    [query, selectSample],
  );

  const navigateSample = useCallback(
    (direction: -1 | 1) => {
      const next = adjacentSample(filteredRef.current, selectedIdRef.current ?? '', direction);
      if (next) selectSample(next.id);
    },
    [selectSample],
  );

  const openImport = useCallback(
    (tab: 'images' | 'videos' = 'images', files?: File[]) => {
      setImportInitialTab(tab);
      setImportInitialFiles(files);
      setImportOpen(true);
    },
    [],
  );

  const handleImported = useCallback(
    (firstId: string) => {
      if (!selectedIdRef.current) selectSample(firstId);
    },
    [selectSample],
  );

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (importOpenRef.current) return;
      if (document.querySelector('[role="dialog"]')) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === 's') {
        event.preventDefault();
        void saveSingle(false, 'pending');
        return;
      }
      if (isEditableTarget(event.target)) return;
      if (mod && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        redo();
        return;
      }
      if (event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault();
        navigateSample(-1);
        return;
      }
      if (event.altKey && event.key === 'ArrowRight') {
        event.preventDefault();
        navigateSample(1);
        return;
      }
      if (mod || event.altKey) return;
      if (key === 'v') {
        setTool('select');
      } else if (key === 'b' || key === 'r') {
        if (projectRef.current.classes.length) setTool('draw');
        else toast.error('请先追加一个标注类别');
      } else if (key === 'h') {
        setTool('hand');
      } else if (key === 'c') {
        copyPrevious();
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedIndexRef.current !== null) {
          event.preventDefault();
          deleteBox(selectedIndexRef.current);
        }
      } else if (event.key === 'Escape') {
        setSelectedIndex(null);
      } else if (event.key === '[') {
        navigateSample(-1);
      } else if (event.key === ']') {
        navigateSample(1);
      } else if (/^[1-9]$/.test(event.key)) {
        const classId = Number(event.key) - 1;
        if (projectRef.current.classes[classId]) {
          setActiveClassId(classId);
          if (selectedIndexRef.current !== null) changeSelectedClass(classId);
        }
      } else if (
        selectedIndexRef.current !== null &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        event.preventDefault();
        const step = event.shiftKey ? 0.01 : 0.002;
        const dx =
          event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        const index = selectedIndexRef.current;
        const next = currentBoxesRef.current.map((box, boxIndex) =>
          boxIndex === index ? moveBox(box, dx, dy) : { ...box },
        );
        mutateCurrent(next);
      }
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, [changeSelectedClass, copyPrevious, deleteBox, navigateSample, redo, saveSingle, undo]);

  const canSavePending = Boolean(
    selectedImage && !saving && (currentDirty || selectedImage.reviewed),
  );
  const canConfirmPositive = Boolean(
    selectedImage &&
      !saving &&
      currentBoxes.length > 0 &&
      (currentDirty || !selectedImage.reviewed),
  );
  const canConfirmNegative = Boolean(
    selectedImage &&
      !saving &&
      currentBoxes.length === 0 &&
      (currentDirty || !selectedImage.reviewed),
  );
  const statusLabel = currentDirty
    ? '未保存'
    : selectedImage?.reviewed
      ? currentBoxes.length
        ? '人工已确认'
        : '已确认负样本'
      : '待审';

  function onWorkspaceDrop(event: ReactDragEvent<HTMLElement>) {
    event.preventDefault();
    setDropActive(false);
    if (event.dataTransfer.files.length) {
      openImport('images', Array.from(event.dataTransfer.files));
    }
  }

  return (
    <section
      className="vision-workspace"
      aria-label="标注工作区"
      onDragOver={(event) => {
        if (!importOpen && event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          setDropActive(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropActive(false);
      }}
      onDrop={onWorkspaceDrop}
    >
      {dropActive && (
        <div className="vision-drop-overlay" aria-hidden="true">
          <Upload size={28} />
          <strong>松开以导入本机素材</strong>
        </div>
      )}

      <div className="vision-workbench-grid">
        <SampleRail
          projectId={project.id}
          samples={filtered}
          allSamples={project.images}
          selectedId={selectedId}
          filter={filter}
          query={query}
          dirtyIds={dirtyIds}
          onFilterChange={changeFilter}
          onQueryChange={setQuery}
          onSelect={selectSample}
        />

        <div className="vision-canvas-column">
          {selectedImage ? (
            <CanvasStage
              projectId={project.id}
              sample={selectedImage}
              boxes={currentBoxes}
              classes={project.classes}
              selectedIndex={selectedIndex}
              tool={tool}
              activeClassId={activeClassId}
              onSelectBox={setSelectedIndex}
              onLiveBoxes={liveBoxes}
              onCommitInteraction={commitInteraction}
              onAddBox={addBox}
            />
          ) : (
            <div className="vision-canvas-empty">
              <div className="vision-empty-mark">
                <ImagePlus size={34} aria-hidden="true" />
              </div>
              <h2>导入素材开始标注</h2>
              <p>
                选择本机图片批量规范化导入，或按间隔从视频抽取去重帧。
                也可以直接把图片、视频拖到此处。
              </p>
              <div className="vision-empty-actions">
                <button
                  type="button"
                  className="vision-primary-button"
                  onClick={() => openImport('images')}
                >
                  <Upload size={15} />
                  选择图片
                </button>
                <button
                  type="button"
                  className="vision-secondary-button"
                  onClick={() => openImport('videos')}
                >
                  <Film size={15} />
                  视频抽帧
                </button>
              </div>
              <small>所有图片与视频只在本机处理，不会上传到外部 AI 服务。</small>
            </div>
          )}
        </div>

        <Inspector
          classes={project.classes}
          boxes={currentBoxes}
          selectedIndex={selectedIndex}
          activeClassId={activeClassId}
          dirty={Boolean(selectedImage && dirtyIds.has(selectedImage.id))}
          disabled={saving || importOpen}
          onSelectBox={setSelectedIndex}
          onSetActiveClass={setActiveClassId}
          onChangeSelectedClass={changeSelectedClass}
          onDeleteBox={deleteBox}
          onClearBoxes={clearBoxes}
          onAppendClass={appendClass}
          onManageProject={onManageProject}
        />
      </div>

      {selectedImage && (
        <div className="vision-action-bar">
          <div className="vision-tool-group" role="group" aria-label="画布工具">
            <button
              type="button"
              className="vision-tool-button"
              aria-pressed={tool === 'select'}
              title="选择、移动和缩放（V）"
              onClick={() => setTool('select')}
            >
              <MousePointer2 size={15} />
              <span>选择</span>
              <kbd>V</kbd>
            </button>
            <button
              type="button"
              className="vision-tool-button"
              aria-pressed={tool === 'draw'}
              title="绘制标注框（B）"
              disabled={project.classes.length === 0}
              onClick={() => setTool('draw')}
            >
              <Square size={15} />
              <span>画框</span>
              <kbd>B</kbd>
            </button>
            <button
              type="button"
              className="vision-tool-button"
              aria-pressed={tool === 'hand'}
              title="拖动画布（H 或按住空格）"
              onClick={() => setTool('hand')}
            >
              <Hand size={15} />
              <span>抓手</span>
              <kbd>H</kbd>
            </button>
          </div>

          <div className="vision-action-divider" aria-hidden="true" />

          <div className="vision-action-group">
            <button
              type="button"
              className="vision-icon-button"
              aria-label="撤销"
              title="撤销（Ctrl+Z）"
              disabled={!currentHistory.past.length}
              onClick={undo}
            >
              <Undo2 size={16} />
            </button>
            <button
              type="button"
              className="vision-icon-button"
              aria-label="重做"
              title="重做（Ctrl+Shift+Z）"
              disabled={!currentHistory.future.length}
              onClick={redo}
            >
              <Redo2 size={16} />
            </button>
            <button
              type="button"
              className="vision-secondary-button vision-compact-button"
              title={
                previousSample
                  ? `复制 ${previousSample.name} 的全部框（C）`
                  : '上一帧不在同一个视频分组中'
              }
              disabled={!previousSample}
              onClick={copyPrevious}
            >
              <Copy size={14} />
              <span>复制上一帧</span>
              <kbd>C</kbd>
            </button>
            <button
              type="button"
              className="vision-secondary-button vision-compact-button vision-import-trigger"
              title="继续导入本机图片或视频"
              onClick={() => openImport('images')}
            >
              <Upload size={14} />
              <span>导入素材</span>
            </button>
            <AssistTools
              project={project}
              selectedId={selectedId}
              onProject={applyProject}
              onSelect={selectSample}
              disabled={saving || importOpen || dirty}
            />
          </div>

          <div className="vision-action-spacer" />

          <span
            className={`vision-work-status${
              currentDirty
                ? ' is-dirty'
                : selectedImage.reviewed
                  ? ' is-confirmed'
                  : ' is-pending'
            }`}
          >
            <i aria-hidden="true" />
            {statusLabel}
          </span>

          <div className="vision-save-group">
            <button
              type="button"
              className="vision-secondary-button vision-compact-button"
              title="保存当前框为待审（Ctrl+S）"
              disabled={!canSavePending}
              onClick={() => void saveSingle(false, 'pending')}
            >
              {saving ? (
                <LoaderCircle size={14} className="vision-spin" />
              ) : (
                <Save size={14} />
              )}
              保存待审
            </button>
            <button
              type="button"
              className="vision-confirm-button"
              title="当前框至少有一个，人工确认后参与训练"
              disabled={!canConfirmPositive}
              onClick={() => void saveSingle(true, 'positive')}
            >
              <Check size={14} />
              确认正样本
            </button>
            <button
              type="button"
              className="vision-confirm-button vision-confirm-button--negative"
              title="空框确认为负样本，人工确认后参与训练"
              disabled={!canConfirmNegative}
              onClick={() => void saveSingle(true, 'negative')}
            >
              <X size={14} />
              确认负样本
            </button>
          </div>
        </div>
      )}

      {importOpen && (
        <ImportDialog
          project={project}
          initialFiles={importInitialFiles}
          initialTab={importInitialTab}
          onProject={applyProject}
          onImported={handleImported}
          onClose={() => {
            setImportOpen(false);
            setImportInitialFiles(undefined);
          }}
        />
      )}
    </section>
  );
});
