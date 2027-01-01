import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { isStaleConflict, visionApi } from '../api';
import type { Job, Project, Runtime } from '../types';
import {
  errorText,
  getActiveJob,
  getLatestSuccessfulModel,
  getLatestUsableModel,
  isAbortError,
  pseudoLabelCandidates,
  runPseudoLabelBatch,
  sortJobs,
  trainingModelJobs,
  type PseudoLabelProgress,
} from './model';

export function useTrainingJobs(projectId: string) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);

  const refreshJobs = useCallback(
    async (silent = false) => {
      if (loadingRef.current) return;
      const controller = new AbortController();
      abortRef.current = controller;
      loadingRef.current = true;
      if (!silent) setLoading(true);
      try {
        const response = await visionApi.jobs(projectId, controller.signal);
        if (controller.signal.aborted || !mountedRef.current) return;
        setJobs(sortJobs(response.jobs));
        setError('');
      } catch (reason) {
        if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
        setError(errorText(reason, '无法读取训练历史'));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          loadingRef.current = false;
        }
        if (mountedRef.current && !controller.signal.aborted && !silent) setLoading(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    mountedRef.current = true;
    setJobs([]);
    setSelectedJobId(null);
    setError('');
    void refreshJobs();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      loadingRef.current = false;
    };
  }, [projectId, refreshJobs]);

  const activeJob = useMemo(() => getActiveJob(jobs), [jobs]);
  const latestModel = useMemo(() => getLatestSuccessfulModel(jobs), [jobs]);
  const latestUsableModel = useMemo(() => getLatestUsableModel(jobs), [jobs]);
  const modelJobs = useMemo(() => trainingModelJobs(jobs), [jobs]);
  const selectedJob = useMemo(
    () => jobs.find((job) => job.id === selectedJobId) ?? jobs[0] ?? null,
    [jobs, selectedJobId],
  );

  useEffect(() => {
    if (!activeJob) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshJobs(true);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [activeJob, refreshJobs]);

  return {
    jobs,
    setJobs,
    loading,
    error,
    setError,
    selectedJobId,
    setSelectedJobId,
    selectedJob,
    activeJob,
    latestModel,
    latestUsableModel,
    modelJobs,
    refreshJobs,
  };
}

export function useRuntimeCheck(canCheck: boolean) {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      loadingRef.current = false;
    };
  }, []);

  const checkRuntime = useCallback(async () => {
    if (!canCheck) {
      setError(
        '尚未配置可检查的视觉后端。请配置 MERIDIAN_VISION_PYTHON，或启用 Burn / ONNX / Rust OCR 后重试。',
      );
      return;
    }
    if (loadingRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    loadingRef.current = true;
    setLoading(true);
    setError('');
    try {
      const result = await visionApi.runtime(controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setRuntime(result);
    } catch (reason) {
      if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
      setError(errorText(reason, '本机环境检查失败'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        loadingRef.current = false;
      }
      if (mountedRef.current && !controller.signal.aborted) setLoading(false);
    }
  }, [canCheck]);

  return { runtime, loading, error, checkRuntime };
}

export interface PseudoLabelStartOptions {
  modelId: string;
  confidence: number;
  limit: number;
}

export function usePseudoLabel(
  projectId: string,
  workingRef: MutableRefObject<Project>,
  commitProject: (project: Project) => void,
) {
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<PseudoLabelProgress | null>(null);
  const [notice, setNotice] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [projectId]);

  const abort = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const start = useCallback(
    async ({ modelId, confidence, limit }: PseudoLabelStartOptions) => {
      if (!modelId.trim()) {
        setNotice('请先明确选择一个成功且带模型文件的版本。');
        return;
      }
      if (!Number.isFinite(confidence) || confidence <= 0 || confidence > 1) {
        setNotice('置信度阈值需在 0 到 1 之间。');
        return;
      }
      const initialProject = workingRef.current;
      const candidates = pseudoLabelCandidates(initialProject, limit);
      if (candidates.length === 0) {
        setNotice('没有“未审核且空框”的样本可预标注。');
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setRunning(true);
      setProgress(null);
      setNotice('');
      try {
        const result = await runPseudoLabelBatch({
          candidates,
          classes: initialProject.classes,
          signal: controller.signal,
          infer: (sample, signal) =>
            visionApi.infer(
              projectId,
              {
                backend: 'auto',
                modelId,
                imageId: sample.id,
                ocr: false,
                confidence,
              },
              signal,
            ),
          canWrite: (sample) => {
            const current = workingRef.current.images.find((item) => item.id === sample.id);
            return Boolean(current && !current.reviewed && current.boxes.length === 0);
          },
          save: async (sample, boxes, signal) => {
            const currentProject = workingRef.current;
            const current = currentProject.images.find((item) => item.id === sample.id);
            if (!current || current.reviewed || current.boxes.length > 0) return null;
            const response = await visionApi.saveImage(
              projectId,
              sample.id,
              currentProject.revision,
              boxes,
              false,
              signal,
            );
            const nextProject: Project = {
              ...currentProject,
              revision: response.revision,
              images: currentProject.images.map((item) =>
                item.id === response.image.id ? response.image : item,
              ),
            };
            commitProject(nextProject);
            return response.image;
          },
          isFatalError: (reason) => isStaleConflict(reason),
          onProgress: (next) => {
            if (mountedRef.current && abortRef.current === controller) setProgress(next);
          },
        });
        if (!mountedRef.current || abortRef.current !== controller) return;
        setProgress(result);
        if (result.blocked) {
          setNotice('检测到验证或安全挑战，已停止预标注并保持样本待审。请人工接管。');
        } else if (result.stopped) {
          setNotice(
            result.messages.at(-1) || '项目版本已变化，预标注已停止；请刷新项目后重试。',
          );
        } else if (result.cancelled) {
          setNotice(`已中止：${result.saved} 张已写入待审，其余未处理。`);
        } else {
          setNotice(
            `本次完成：写入 ${result.saved} 张待审框，未命中 ${result.noHit} 张，跳过 ${result.skipped} 张，错误 ${result.errors} 张。`,
          );
        }
      } catch (reason) {
        if (!mountedRef.current || abortRef.current !== controller) return;
        if (isAbortError(reason)) setNotice('已中止批量预标注。');
        else setNotice(errorText(reason, '批量预标注失败'));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          if (mountedRef.current) setRunning(false);
        }
      }
    },
    [commitProject, projectId, workingRef],
  );

  return { running, progress, notice, start, abort };
}
