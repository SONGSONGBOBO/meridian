import { useCallback, useEffect, useRef, useState } from 'react';
import { visionApi } from '../api';
import type { WarmupInput, WarmupResult } from '../types';

export const WARMUP_RESULT_TTL_MS = 30_000;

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

export function useRecognitionWarmup(projectId: string, contextKey: string) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<WarmupResult | null>(null);
  const [error, setError] = useState('');
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const expiryRef = useRef<number | null>(null);

  const clearExpiry = useCallback(() => {
    if (expiryRef.current !== null) {
      window.clearTimeout(expiryRef.current);
      expiryRef.current = null;
    }
  }, []);

  const cancel = useCallback(
    (clearResult = true) => {
      abortRef.current?.abort();
      abortRef.current = null;
      generationRef.current += 1;
      clearExpiry();
      setRunning(false);
      if (clearResult) {
        setResult(null);
        setError('');
      }
    },
    [clearExpiry],
  );

  useEffect(() => {
    cancel(true);
  }, [projectId, contextKey, cancel]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') cancel(true);
    };
    const onPageHide = () => cancel(true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      cancel(false);
    };
  }, [cancel]);

  const run = useCallback(
    async (input: WarmupInput) => {
      abortRef.current?.abort();
      clearExpiry();
      const controller = new AbortController();
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      abortRef.current = controller;
      setRunning(true);
      setResult(null);
      setError('');
      try {
        const response = await visionApi.warmup(projectId, input, controller.signal);
        if (
          controller.signal.aborted ||
          generation !== generationRef.current ||
          abortRef.current !== controller
        ) {
          return;
        }
        setResult(response);
        setRunning(false);
        expiryRef.current = window.setTimeout(() => {
          expiryRef.current = null;
          if (generation !== generationRef.current) return;
          setResult(null);
        }, WARMUP_RESULT_TTL_MS);
      } catch (reason) {
        if (
          controller.signal.aborted ||
          isAbortError(reason) ||
          generation !== generationRef.current ||
          abortRef.current !== controller
        ) {
          return;
        }
        setError(errorText(reason, '预热失败'));
        setRunning(false);
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [clearExpiry, projectId],
  );

  return {
    running,
    result,
    error,
    run,
    cancel: () => cancel(true),
  };
}
