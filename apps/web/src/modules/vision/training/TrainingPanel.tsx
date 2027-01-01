import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { visionApi } from '../api';
import {
  hasAnyConfiguredBackend,
  mergeRuntimeBackends,
  normalizeBackends,
  normalizeJobBackend,
  preferredTrainingBackend,
  sameBackends,
  trainingBackendChoices,
} from '../backends';
import { parseVisionProfile } from '../profile';
import type { Job, Project, VisionPanelProps } from '../types';
import { JobHistory } from './JobHistory';
import { PrelabelSection } from './PrelabelSection';
import { TrainingControls } from './TrainingControls';
import {
  buildDatasetPrecheck,
  errorText,
  isAbortError,
  latestNativeModelForBackend,
  recommendTrainingOptions,
  sortJobs,
  switchTrainingBackend,
  validateTrainingOptions,
  type TrainOptions,
} from './model';
import {
  usePseudoLabel,
  useRuntimeCheck,
  useTrainingJobs,
} from './useTrainingRequests';
import './training.css';

export function TrainingPanel({
  project,
  onProject,
  pythonConfigured,
  backends,
  onBackendsChange,
  onSelect,
  onAnnotate,
}: VisionPanelProps) {
  const initialBackends = normalizeBackends(backends, { pythonConfigured });
  const initialProfile = parseVisionProfile(initialBackends.profile);
  const [workingProject, setWorkingProject] = useState<Project>(project);
  const [options, setOptions] = useState<TrainOptions>(() =>
    recommendTrainingOptions(
      buildDatasetPrecheck(project),
      null,
      null,
      preferredTrainingBackend(initialBackends, initialProfile),
      initialBackends,
    ),
  );
  const [starting, setStarting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');

  const mountedRef = useRef(true);
  const workingRef = useRef(project);
  const onProjectRef = useRef(onProject);
  const trainAbortRef = useRef<AbortController | null>(null);
  const cancelAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    onProjectRef.current = onProject;
  }, [onProject]);

  useEffect(() => {
    const current = workingRef.current;
    if (
      project.id !== current.id ||
      project.revision > current.revision ||
      (project.revision === current.revision && project.images !== current.images)
    ) {
      workingRef.current = project;
      setWorkingProject(project);
    }
  }, [project]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      trainAbortRef.current?.abort();
      cancelAbortRef.current?.abort();
    };
  }, []);

  const commitProject = useCallback((next: Project) => {
    workingRef.current = next;
    setWorkingProject(next);
    onProjectRef.current(next);
  }, []);

  const jobsState = useTrainingJobs(project.id);
  const projectBackends = useMemo(
    () => normalizeBackends(backends, { pythonConfigured }),
    [backends, pythonConfigured],
  );
  const runtimeState = useRuntimeCheck(hasAnyConfiguredBackend(projectBackends));
  const effectiveBackends = useMemo(
    () => mergeRuntimeBackends(projectBackends, runtimeState.runtime),
    [projectBackends, runtimeState.runtime],
  );
  const activeProfile = parseVisionProfile(effectiveBackends.profile);
  const pseudo = usePseudoLabel(project.id, workingRef, commitProject);

  useEffect(() => {
    const reported = runtimeState.runtime?.backends;
    if (!reported || !onBackendsChange) return;
    const next = normalizeBackends(reported, {
      pythonConfigured: projectBackends.python,
      profile: projectBackends.profile,
    });
    if (!sameBackends(next, projectBackends)) onBackendsChange(next);
  }, [runtimeState.runtime, projectBackends, onBackendsChange]);

  const previousModel = useMemo(
    () => latestNativeModelForBackend(jobsState.jobs, options.backend),
    [jobsState.jobs, options.backend],
  );
  const precheck = useMemo(() => buildDatasetPrecheck(workingProject), [workingProject]);
  const optionErrors = useMemo(
    () => {
      const errors = validateTrainingOptions(
        options,
        precheck,
        runtimeState.runtime,
        previousModel,
        effectiveBackends,
      );
      const choices = trainingBackendChoices(effectiveBackends, activeProfile);
      if (!choices.some((choice) => choice.value === options.backend)) {
        errors.push('当前配置档不支持所选训练后端。');
      }
      return Array.from(new Set(errors));
    },
    [
      options,
      precheck,
      runtimeState.runtime,
      previousModel,
      effectiveBackends,
      activeProfile,
    ],
  );

  useEffect(() => {
    const choices = trainingBackendChoices(effectiveBackends, activeProfile);
    const selected = choices.find((choice) => choice.value === options.backend);
    if (selected?.available) return;
    const fallback = preferredTrainingBackend(effectiveBackends, activeProfile);
    const fallbackChoice = choices.find(
      (choice) => choice.value === fallback && choice.available,
    );
    if (!fallbackChoice || fallback === options.backend) return;
    setOptions((current) =>
      switchTrainingBackend(
        current,
        fallback,
        runtimeState.runtime,
        jobsState.jobs,
        effectiveBackends,
      ),
    );
  }, [
    effectiveBackends,
    activeProfile,
    options.backend,
    runtimeState.runtime,
    jobsState.jobs,
  ]);

  function updateOption<K extends keyof TrainOptions>(key: K, value: TrainOptions[K]) {
    setOptions((current) =>
      key === 'backend'
        ? switchTrainingBackend(
            current,
            normalizeJobBackend(value),
            runtimeState.runtime,
            jobsState.jobs,
            effectiveBackends,
          )
        : { ...current, [key]: value },
    );
    setActionError('');
    setActionMessage('');
  }

  function applyRecommendation() {
    setOptions(
      recommendTrainingOptions(
        precheck,
        runtimeState.runtime,
        previousModel,
        options.backend,
        effectiveBackends,
      ),
    );
    setActionError('');
    setActionMessage('已应用推荐参数；可在启动前继续调整。');
  }

  async function startTraining() {
    const errors = optionErrors.length
      ? optionErrors
      : validateTrainingOptions(
          options,
          precheck,
          runtimeState.runtime,
          previousModel,
          effectiveBackends,
        );
    if (errors.length > 0) {
      setActionError(errors.join(' '));
      return;
    }
    if (jobsState.activeJob) {
      setActionError('已有训练任务进行中，请等待完成或先取消。');
      return;
    }
    trainAbortRef.current?.abort();
    const controller = new AbortController();
    trainAbortRef.current = controller;
    setStarting(true);
    setActionError('');
    setActionMessage('');
    try {
      const job = await visionApi.train(
        project.id,
        {
          revision: workingRef.current.revision,
          backend: options.backend,
          epochs: options.epochs,
          imgsz: options.imgsz,
          batch: options.batch,
          device: options.device,
          base: options.base,
        },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      jobsState.setJobs((current) => sortJobs([job, ...current.filter((item) => item.id !== job.id)]));
      jobsState.setSelectedJobId(job.id);
      jobsState.setError('');
      setActionMessage('训练任务已提交，本次训练已固定使用当前已审样本。');
      void jobsState.refreshJobs(true);
    } catch (reason) {
      if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
      setActionError(errorText(reason, '无法开始训练'));
    } finally {
      if (mountedRef.current && trainAbortRef.current === controller) {
        trainAbortRef.current = null;
        setStarting(false);
      }
    }
  }

  async function cancelJob(job: Job) {
    cancelAbortRef.current?.abort();
    const controller = new AbortController();
    cancelAbortRef.current = controller;
    setCancellingId(job.id);
    setActionError('');
    setActionMessage('');
    try {
      const updated = await visionApi.cancel(project.id, job.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      jobsState.setJobs((current) =>
        sortJobs(current.map((item) => (item.id === updated.id ? updated : item))),
      );
      setActionMessage('已请求取消训练任务。');
    } catch (reason) {
      if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
      setActionError(errorText(reason, '取消失败'));
      void jobsState.refreshJobs(true);
    } finally {
      if (mountedRef.current && cancelAbortRef.current === controller) {
        cancelAbortRef.current = null;
        setCancellingId(null);
      }
    }
  }

  async function downloadModel(
    job: Job,
    format: 'model' | 'onnx' | 'runtime' = 'model',
  ) {
    const key = `${job.id}:${format}`;
    setDownloadingKey(key);
    setActionError('');
    setActionMessage('');
    try {
      const backend = normalizeJobBackend(job.backend);
      await visionApi.downloadModel(project.id, job.id, { backend, format });
      if (!mountedRef.current) return;
      const filename =
        format === 'runtime'
          ? `vision-deploy-${job.id}.zip`
          : format === 'onnx'
            ? `best-${job.id}.onnx`
            : `best-${job.id}.${backend === 'burn' ? 'bpk' : 'pt'}`;
      setActionMessage(`已下载版本 ${job.id.slice(0, 8)} 的 ${filename}。`);
    } catch (reason) {
      if (!mountedRef.current) return;
      setActionError(errorText(reason, '模型下载失败'));
    } finally {
      if (mountedRef.current) setDownloadingKey(null);
    }
  }

  function jumpToAnnotation(sampleId: string) {
    if (!sampleId) return;
    onSelect(sampleId);
    onAnnotate(sampleId);
  }

  const startDisabled = starting || Boolean(jobsState.activeJob) || optionErrors.length > 0;

  return (
    <section className="vt-root" aria-label="训练与预标注">
      <aside className="vt-side">
        <TrainingControls
          precheck={precheck}
          options={options}
          onOption={updateOption}
          onApplyRecommended={applyRecommendation}
          runtime={runtimeState.runtime}
          runtimeLoading={runtimeState.loading}
          runtimeError={runtimeState.error}
          backends={effectiveBackends}
          profile={activeProfile}
          canCheckRuntime={hasAnyConfiguredBackend(projectBackends)}
          onCheckRuntime={() => void runtimeState.checkRuntime()}
          optionErrors={optionErrors}
          actionError={actionError}
          actionMessage={actionMessage}
          starting={starting}
          activeJob={jobsState.activeJob}
          latestModel={previousModel}
          projectRevision={workingProject.revision}
          startDisabled={startDisabled}
          onStart={() => void startTraining()}
        />
      </aside>

      <main className="vt-main">
        <JobHistory
          jobs={jobsState.jobs}
          selectedJob={jobsState.selectedJob}
          selectedJobId={jobsState.selectedJobId}
          loading={jobsState.loading}
          error={jobsState.error}
          cancellingId={cancellingId}
          downloadingKey={downloadingKey}
          onSelectJob={jobsState.setSelectedJobId}
          onRefresh={() => void jobsState.refreshJobs()}
          onCancel={(job) => void cancelJob(job)}
          onDownload={(job, format) => void downloadModel(job, format)}
        />
        <PrelabelSection
          workingProject={workingProject}
          modelJobs={jobsState.modelJobs}
          latestModel={jobsState.latestUsableModel}
          backends={effectiveBackends}
          profile={activeProfile}
          running={pseudo.running}
          progress={pseudo.progress}
          notice={pseudo.notice}
          onStart={(config) => void pseudo.start(config)}
          onAbort={pseudo.abort}
          onJumpToAnnotate={jumpToAnnotation}
        />
      </main>
    </section>
  );
}
