import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { visionApi } from '../api';
import { jobHasUsableModel } from '../backends';
import type { Job } from '../types';

function errorText(reason: unknown, fallback: string): string {
  if (
    reason &&
    typeof reason === 'object' &&
    'message' in reason &&
    typeof reason.message === 'string' &&
    reason.message.trim()
  ) {
    return reason.message;
  }
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

function isAbortError(reason: unknown): boolean {
  return (
    (reason instanceof Error && reason.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      reason instanceof DOMException &&
      reason.name === 'AbortError')
  );
}

export function useRecognitionModels(projectId: string) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const mountedRef = useRef(true);

  const loadModels = useCallback(async () => {
    if (loadingRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    loadingRef.current = true;
    setLoading(true);
    try {
      const response = await visionApi.jobs(projectId, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setJobs(response.jobs);
      setError('');
    } catch (reason) {
      if (isAbortError(reason) || controller.signal.aborted || !mountedRef.current) return;
      setError(errorText(reason, '无法读取成功训练模型'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        loadingRef.current = false;
      }
      if (mountedRef.current && !controller.signal.aborted) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    mountedRef.current = true;
    setJobs([]);
    setError('');
    void loadModels();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      loadingRef.current = false;
    };
  }, [loadModels, projectId]);

  const modelJobs = useMemo(
    () =>
      jobs
        .filter(jobHasUsableModel)
        .sort((left, right) => right.createdAt - left.createdAt),
    [jobs],
  );

  return { modelJobs, loading, error, loadModels };
}
