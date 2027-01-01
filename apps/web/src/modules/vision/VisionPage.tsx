import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  Cpu,
  Download,
  Eye,
  Factory,
  ContactRound,
  Video,
  Image as ImageIcon,
  LoaderCircle,
  Plus,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { errorMessage, getPinnedWorkspace } from '../../lib/http';
import { isStaleConflict, visionApi } from './api';
import { normalizeBackends } from './backends';
import type { AnnotationWorkspaceHandle } from './annotation/AnnotationWorkspace';
import { EmptyProjectArtwork } from './annotation/EmptyProjectArtwork';
import {
  CreateProjectDialog,
  DeleteProjectDialog,
  ProjectSettingsDialog,
  UnsavedGuardDialog,
  type GuardState,
} from './annotation/ProjectDialogs';
import { parseVisionProfile } from './profile';
import type {
  Project,
  Summary,
  VisionBackends,
  VisionPanelProps,
} from './types';
import './vision.css';

type VisionTab = 'annotate' | 'train' | 'recognize' | 'factory' | 'capture' | 'identity';

const COMPILED_PROFILE = parseVisionProfile(
  typeof __VISION_PROFILE__ === 'string' ? __VISION_PROFILE__ : 'legacy',
);
const ENABLE_ANNOTATE =
  typeof __VISION_ANNOTATE__ === 'undefined' ? true : __VISION_ANNOTATE__;
const ENABLE_TRAIN = typeof __VISION_TRAIN__ === 'undefined' ? true : __VISION_TRAIN__;
const ENABLE_RECOGNIZE =
  typeof __VISION_RECOGNIZE__ === 'undefined' ? true : __VISION_RECOGNIZE__;
const TABS: { id: VisionTab; label: string; icon: typeof ImageIcon }[] = [
  ...(ENABLE_ANNOTATE && ENABLE_RECOGNIZE
    ? [{ id: 'capture' as const, label: '数据采集', icon: Video }] : []),
  ...(ENABLE_ANNOTATE
    ? [{ id: 'annotate' as const, label: '标注', icon: ImageIcon }]
    : []),
  ...(ENABLE_TRAIN ? [{ id: 'train' as const, label: '训练', icon: Cpu }] : []),
  ...(ENABLE_RECOGNIZE
    ? [
        { id: 'recognize' as const, label: '识别与联动', icon: Eye },
        { id: 'identity' as const, label: '角色档案', icon: ContactRound },
        { id: 'factory' as const, label: '自动化工厂', icon: Factory },
      ]
    : []),
];
const DEFAULT_TAB: VisionTab = ENABLE_ANNOTATE ? 'annotate' : 'recognize';
const CapturePanel = ENABLE_ANNOTATE && ENABLE_RECOGNIZE
  ? lazy(() => import('./capture/CapturePanel').then((m) => ({ default: m.CapturePanel }))) : null;
const ProfilePanel = ENABLE_RECOGNIZE
  ? lazy(() => import('./identity/ProfilePanel').then((m) => ({ default: m.ProfilePanel }))) : null;

const AnnotationPanel = ENABLE_ANNOTATE
  ? lazy(() =>
      import('./annotation/AnnotationWorkspace').then((module) => ({
        default: module.AnnotationWorkspace,
      })),
    )
  : null;
const TrainingPanelComponent = ENABLE_TRAIN
  ? lazy(() =>
      import('./training/TrainingPanel').then((module) => ({
        default: module.TrainingPanel,
      })),
    )
  : null;
const RecognitionPanelComponent = ENABLE_RECOGNIZE
  ? lazy(() =>
      import('./recognition/RecognitionPanel').then((module) => ({
        default: module.RecognitionPanel,
      })),
    )
  : null;

function summaryOf(project: Project): Summary {
  return {
    id: project.id,
    name: project.name,
    revision: project.revision,
    count: project.images.length,
    reviewed: project.images.filter((sample) => sample.reviewed).length,
  };
}

export default function VisionPage() {
  const [summaries, setSummaries] = useState<Summary[]>([]);
  const [backends, setBackends] = useState<VisionBackends>(() =>
    normalizeBackends(undefined, { profile: COMPILED_PROFILE }),
  );
  const [jevConfigured, setJevConfigured] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [selectedSampleId, setSelectedSampleId] = useState<string | null>(null);
  const [tab, setTab] = useState<VisionTab>(DEFAULT_TAB);
  const [listLoading, setListLoading] = useState(true);
  const [projectLoading, setProjectLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [listReload, setListReload] = useState(0);
  const [projectReload, setProjectReload] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<{ code: string; message: string } | null>(null);
  const [guard, setGuard] = useState<GuardState | null>(null);
  const [guardSaving, setGuardSaving] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const workspaceRef = useRef<AnnotationWorkspaceHandle>(null);

  useEffect(() => {
    const controller = new AbortController();
    setListLoading(true);
    setListError(null);
    visionApi
      .projects(controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setSummaries(response.projects);
        setBackends(
          normalizeBackends(response.backends, {
            pythonConfigured: response.pythonConfigured,
            profile: COMPILED_PROFILE,
          }),
        );
        setJevConfigured(response.jevConfigured);
        setSelectedProjectId((current) => {
          if (current && response.projects.some((item) => item.id === current)) return current;
          return response.projects[0]?.id ?? null;
        });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setListError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setListLoading(false);
      });
    return () => controller.abort();
  }, [listReload]);

  useEffect(() => {
    if (!selectedProjectId) {
      setProject(null);
      setProjectError(null);
      setProjectLoading(false);
      setSelectedSampleId(null);
      return;
    }
    const controller = new AbortController();
    setProjectLoading(true);
    setProjectError(null);
    visionApi
      .project(selectedProjectId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setProject(loaded);
        setSelectedSampleId((current) =>
          current && loaded.images.some((sample) => sample.id === current)
            ? current
            : loaded.images[0]?.id ?? null,
        );
        setSummaries((current) =>
          current.map((item) => (item.id === loaded.id ? summaryOf(loaded) : item)),
        );
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setProjectError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setProjectLoading(false);
      });
    return () => controller.abort();
  }, [selectedProjectId, projectReload]);

  useEffect(() => {
    const onConflict = (event: Event) => {
      const detail = (event as CustomEvent<{ code?: string; message?: string }>).detail;
      setConflict({
        code: detail?.code ?? 'conflict',
        message:
          detail?.message ??
          '项目版本已更新，当前修改尚未写入。请重新载入项目后再操作。',
      });
    };
    window.addEventListener('meridian:vision-conflict', onConflict);
    return () => window.removeEventListener('meridian:vision-conflict', onConflict);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const onClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(target instanceof HTMLAnchorElement)) return;
      if (target.target === '_blank' || target.hasAttribute('download')) return;
      const url = new URL(target.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const next = `${url.pathname}${url.search}${url.hash}`;
      if (current === next) return;
      event.preventDefault();
      event.stopPropagation();
      runGuarded(
        () => {
          window.location.assign(next);
        },
        {
          title: '离开视觉工作台',
          description: '当前项目还有未保存的标注，离开页面会丢失本地修改。',
          allowSave: true,
          proceedLabel: '放弃更改并离开',
        },
      );
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [dirty]);

  const applyProject = useCallback((next: Project) => {
    setProject((current) => {
      if (current && current.id !== next.id) return current;
      return next;
    });
    setSelectedSampleId((current) =>
      current && next.images.some((sample) => sample.id === current)
        ? current
        : next.images[0]?.id ?? null,
    );
    setSummaries((current) => {
      const summary = summaryOf(next);
      if (current.some((item) => item.id === next.id)) {
        return current.map((item) => (item.id === next.id ? summary : item));
      }
      return [...current, summary];
    });
  }, []);

  function runGuarded(
    run: () => void | Promise<void>,
    options: Omit<GuardState, 'run'>,
  ) {
    if (workspaceRef.current?.hasDirty()) {
      setGuardError(null);
      setGuard({ run, ...options });
      return;
    }
    void run();
  }

  function switchTab(next: VisionTab) {
    if (next === tab || !project) return;
    runGuarded(
      () => {
        setTab(next);
      },
      {
        title: '切换工作页',
        description: '切换页面会卸载当前标注画布，请先保存或放弃未保存的修改。',
        allowSave: true,
        proceedLabel: '放弃更改并切换',
      },
    );
  }

  function switchProject(nextId: string) {
    if (!nextId || nextId === selectedProjectId) return;
    runGuarded(
      () => {
        setProject(null);
        setProjectError(null);
        setSelectedSampleId(null);
        setConflict(null);
        setSelectedProjectId(nextId);
      },
      {
        title: '切换项目',
        description: '当前项目还有未保存的标注，切换前请保存或放弃修改。',
        allowSave: true,
        proceedLabel: '放弃更改并切换',
      },
    );
  }

  function openCreateProject() {
    runGuarded(
      () => setCreateOpen(true),
      {
        title: '新建项目',
        description: '创建并进入新项目前，请先处理当前项目未保存的标注。',
        allowSave: true,
        proceedLabel: '放弃更改并新建',
      },
    );
  }

  function handleCreated(created: Project) {
    setSummaries((current) => [
      ...current.filter((item) => item.id !== created.id),
      summaryOf(created),
    ]);
    setSelectedProjectId(created.id);
    setProject(created);
    setSelectedSampleId(created.images[0]?.id ?? null);
    setTab(DEFAULT_TAB);
    setConflict(null);
    toast.success(`已创建项目「${created.name}」`);
  }

  function requestReloadProject() {
    if (!project) {
      setConflict(null);
      setListReload((value) => value + 1);
      return;
    }
    runGuarded(
      () => {
        setConflict(null);
        setProjectReload((value) => value + 1);
      },
      {
        title: '重新载入项目',
        description: '服务端项目版本已更新。重新载入会丢弃当前尚未保存的本地标注。',
        allowSave: false,
        proceedLabel: '放弃更改并重新载入',
      },
    );
  }

  function exportDataset() {
    if (!project || exporting) return;
    const target = project;
    runGuarded(
      async () => {
        setExporting(true);
        try {
          await visionApi.dataset(target.id);
          toast.success('已开始下载数据集 ZIP');
        } catch (error) {
          toast.error(
            isStaleConflict(error)
              ? '项目版本已更新，请重新载入后再导出。'
              : errorMessage(error),
          );
        } finally {
          setExporting(false);
        }
      },
      {
        title: '导出数据集',
        description: '导出只包含人工已确认的样本；请先保存或放弃未保存的修改。',
        allowSave: true,
        proceedLabel: '放弃更改并导出',
      },
    );
  }

  function confirmDeleteProject() {
    const target = project;
    if (!target || deleting) return;
    setDeleteOpen(false);
    runGuarded(
      async () => {
        setDeleting(true);
        try {
          const workspace = getPinnedWorkspace();
          await visionApi.deleteProject(target.id, target.revision);
          if (ENABLE_RECOGNIZE) {
            void import('./identity/profiles').then(({ clearProfiles }) =>
              clearProfiles(workspace, target.id),
            ).catch(() => toast.warning('未能清理本机角色档案'));
            void import('./factory/review/archive').then(({ removeProjectArchive }) =>
              removeProjectArchive(workspace, target.id),
            ).catch(() => toast.warning('项目已删除，未能清理这个浏览器中的运行记录'));
          }
          const remaining = summaries.filter((item) => item.id !== target.id);
          setSummaries(remaining);
          setConflict(null);
          if (selectedProjectId === target.id) {
            setProject(null);
            setSelectedSampleId(null);
            setSelectedProjectId(remaining[0]?.id ?? null);
          }
          toast.success(`已删除项目「${target.name}」`);
        } catch (error) {
          toast.error(
            isStaleConflict(error)
              ? '项目版本已更新，请重新载入后再删除。'
              : errorMessage(error),
          );
        } finally {
          setDeleting(false);
        }
      },
      {
        title: '删除项目',
        description: `将删除「${target.name}」及其全部图片、标注和训练记录。`,
        allowSave: false,
        proceedLabel: '放弃更改并删除',
      },
    );
  }

  async function saveAndContinue() {
    if (!guard || guardSaving) return;
    setGuardSaving(true);
    setGuardError(null);
    const ok = (await workspaceRef.current?.saveAllDirty()) ?? false;
    if (ok) {
      const action = guard.run;
      setGuard(null);
      setDirty(false);
      setGuardSaving(false);
      await action();
    } else {
      setGuardSaving(false);
      setGuardError('保存未完成，未执行后续操作。请处理错误后重试，或选择放弃修改。');
    }
  }

  function discardAndContinue() {
    if (!guard) return;
    const action = guard.run;
    workspaceRef.current?.discardAll();
    setDirty(false);
    setGuard(null);
    setGuardError(null);
    void action();
  }

  const panelProps: VisionPanelProps | null = project
    ? {
        project,
        selectedId: selectedSampleId,
        onSelect: setSelectedSampleId,
        onProject: applyProject,
        pythonConfigured: backends.python,
        backends,
        jevConfigured,
        onBackendsChange: setBackends,
        onAnnotate: (id: string) => {
          if (!ENABLE_ANNOTATE) {
            toast.info('当前配置档仅提供识别，未包含标注工具。');
            return;
          }
          setSelectedSampleId(id);
          setTab('annotate');
        },
      }
    : null;

  return (
    <div className={`vision-page vision-page--${project ? tab : 'empty'}`}>
      <header className="vision-header">
        <div className="vision-header-top">
          <div className="vision-heading">
            <h1>视觉工作台</h1>
            <span>本机离线</span>
          </div>
          {selectedProjectId && summaries.length > 0 && (
            <div className="vision-project-controls">
              <label className="vision-project-picker">
                <span>项目</span>
                <select
                  aria-label="切换项目"
                  value={selectedProjectId}
                  disabled={listLoading || deleting || !summaries.length}
                  onChange={(event) => switchProject(event.target.value)}
                >
                  {summaries.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.count} 图 / {item.reviewed} 已审
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="vision-secondary-button vision-header-button"
                disabled={deleting}
                onClick={openCreateProject}
              >
                <Plus size={15} />
                新建项目
              </button>
              <button
                type="button"
                className="vision-secondary-button vision-header-button"
                disabled={!project || deleting}
                onClick={() => setSettingsOpen(true)}
              >
                <Settings size={15} />
                项目设置
              </button>
              {ENABLE_ANNOTATE && (
                <button
                  type="button"
                  className="vision-secondary-button vision-header-button"
                  disabled={!project || exporting || deleting}
                  onClick={exportDataset}
                >
                  {exporting ? (
                    <LoaderCircle size={15} className="vision-spin" />
                  ) : (
                    <Download size={15} />
                  )}
                  导出 ZIP
                </button>
              )}
            </div>
          )}
        </div>

        {project && (
          <nav className="vision-tabs" role="tablist" aria-label="视觉工作页">
            {TABS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  disabled={deleting}
                  onClick={() => switchTab(item.id)}
                >
                  <Icon size={15} aria-hidden="true" />
                  {item.label}
                </button>
              );
            })}
          </nav>
        )}
      </header>

      {conflict && (
        <div className="vision-conflict-banner" role="alert">
          <AlertTriangle size={17} aria-hidden="true" />
          <div>
            <strong>项目版本已更新</strong>
            <span>{conflict.message}</span>
          </div>
          <button
            type="button"
            className="vision-secondary-button vision-compact-button"
            disabled={projectLoading}
            onClick={requestReloadProject}
          >
            <RefreshCw size={14} />
            重新载入
          </button>
          <button
            type="button"
            className="vision-icon-button vision-icon-button--tiny"
            aria-label="关闭冲突提示"
            onClick={() => setConflict(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {projectError && project && (
        <div className="vision-inline-error-banner" role="alert">
          <span>无法载入项目：{projectError}</span>
          <button
            type="button"
            className="vision-text-button"
            onClick={() => setProjectReload((value) => value + 1)}
          >
            重试
          </button>
        </div>
      )}

      <main className="vision-content">
        {listLoading && !summaries.length ? (
          <div className="vision-page-state" role="status">
            <LoaderCircle size={24} className="vision-spin" />
            <p>正在读取标注项目…</p>
          </div>
        ) : listError ? (
          <div className="vision-page-state" role="alert">
            <AlertTriangle size={26} />
            <h2>无法读取视觉项目</h2>
            <p>{listError}</p>
            <button
              type="button"
              className="vision-primary-button"
              onClick={() => setListReload((value) => value + 1)}
            >
              <RefreshCw size={15} />
              重试
            </button>
          </div>
        ) : !selectedProjectId ? (
          <div className="vision-page-state vision-page-state--empty">
            <EmptyProjectArtwork />
            <h2>{ENABLE_ANNOTATE ? '还没有视觉项目' : '还没有可用的识别项目'}</h2>
            <p>
              {ENABLE_ANNOTATE
                ? '新建项目后，导入图片或视频，按录制片段分组并确认标注。'
                : '将训练端导出的部署包解压到独立视觉数据目录，再重新打开应用。只识别文字时，可以直接新建项目并开启 OCR。'}
            </p>
            <button
              type="button"
              className="vision-primary-button"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={15} />
              新建项目
            </button>
          </div>
        ) : projectError && !project ? (
          <div className="vision-page-state" role="alert">
            <AlertTriangle size={26} />
            <h2>无法打开项目</h2>
            <p>{projectError}</p>
            <button
              type="button"
              className="vision-primary-button"
              onClick={() => setProjectReload((value) => value + 1)}
            >
              <RefreshCw size={15} />
              重试
            </button>
          </div>
        ) : projectLoading && !project ? (
          <div className="vision-page-state" role="status">
            <LoaderCircle size={24} className="vision-spin" />
            <p>正在打开项目…</p>
          </div>
        ) : project && panelProps ? (
          tab === 'annotate' && AnnotationPanel ? (
            <Suspense
              fallback={
                <div className="vision-page-state" role="status">
                  <LoaderCircle size={24} className="vision-spin" />
                  <p>正在打开标注工具…</p>
                </div>
              }
            >
              <AnnotationPanel
                key={`annotate-${project.id}`}
                ref={workspaceRef}
                project={project}
                selectedId={selectedSampleId}
                onSelectedChange={setSelectedSampleId}
                onProject={applyProject}
                onDirtyChange={setDirty}
                onManageProject={() => setSettingsOpen(true)}
              />
            </Suspense>
          ) : tab === 'capture' && CapturePanel ? (
            <Suspense fallback={<p role="status">正在打开采集工具…</p>}>
              <CapturePanel key={project.id} {...panelProps} />
            </Suspense>
          ) : tab === 'identity' && ProfilePanel ? (
            <Suspense fallback={<p role="status">正在打开角色档案…</p>}>
              <ProfilePanel key={project.id} {...panelProps} />
            </Suspense>
          ) : tab === 'train' && TrainingPanelComponent ? (
            <Suspense
              fallback={
                <div className="vision-page-state" role="status">
                  <LoaderCircle size={24} className="vision-spin" />
                  <p>正在打开训练工具…</p>
                </div>
              }
            >
              <TrainingPanelComponent key={`train-${project.id}`} {...panelProps} />
            </Suspense>
          ) : (tab === 'recognize' || tab === 'factory') && RecognitionPanelComponent ? (
            <Suspense
              fallback={
                <div className="vision-page-state" role="status">
                  <LoaderCircle size={24} className="vision-spin" />
                  <p>正在打开识别工具…</p>
                </div>
              }
            >
              <RecognitionPanelComponent
                key={`${tab}-${project.id}`}
                {...panelProps}
                factory={tab === 'factory'}
                suspended={createOpen || settingsOpen || deleteOpen || !!conflict || projectLoading}
              />
            </Suspense>
          ) : null
        ) : (
          <div className="vision-page-state" role="status">
            <LoaderCircle size={24} className="vision-spin" />
            <p>正在准备项目…</p>
          </div>
        )}
      </main>

      <CreateProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={handleCreated}
      />
      <ProjectSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        project={project}
        onUpdated={(updated) => {
          applyProject(updated);
          toast.success('项目设置已保存');
        }}
        onRequestDelete={() => setDeleteOpen(true)}
      />
      <DeleteProjectDialog
        open={deleteOpen}
        project={project}
        onOpenChange={setDeleteOpen}
        onConfirm={confirmDeleteProject}
      />
      <UnsavedGuardDialog
        guard={guard}
        saving={guardSaving}
        error={guardError}
        onCancel={() => {
          if (!guardSaving) {
            setGuard(null);
            setGuardError(null);
          }
        }}
        onSaveAndContinue={() => void saveAndContinue()}
        onDiscardAndContinue={discardAndContinue}
      />
    </div>
  );
}
