import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { errorMessage } from '../../../lib/http';
import { isStaleConflict, visionApi } from '../api';
import type { Project } from '../types';
import { persistPendingSamples } from './assist-persist.ts';
import type { PendingSaveItem, SaveSummary } from './assist-types.ts';

export interface AssistPersistence {
  latestProjectRef: MutableRefObject<Project>;
  mountedRef: MutableRefObject<boolean>;
  saveCancelRef: MutableRefObject<boolean>;
  mutationBusyRef: MutableRefObject<boolean>;
  closeAfterMutationRef: MutableRefObject<boolean>;
  mutationClosePending: boolean;
  saveSequentially: (
    projectId: string,
    items: PendingSaveItem[],
    runId: number,
    tokenRef: MutableRefObject<number>,
    onProgress: (done: number, skipped: number, total: number) => void,
  ) => Promise<SaveSummary>;
  requestCancelMutation: () => void;
  requestCloseDuringMutation: () => boolean;
  resetMutationSession: () => void;
}

export function useAssistPersistence(
  project: Project,
  onProject: (next: Project) => void,
): AssistPersistence {
  const latestProjectRef = useRef(project);
  const onProjectRef = useRef(onProject);
  const mountedRef = useRef(true);
  const saveCancelRef = useRef(false);
  const mutationBusyRef = useRef(false);
  const closeAfterMutationRef = useRef(false);
  const [mutationClosePending, setMutationClosePending] = useState(false);

  useEffect(() => {
    const current = latestProjectRef.current;
    if (current.id === project.id && project.revision < current.revision) return;
    latestProjectRef.current = project;
  }, [project]);

  useEffect(() => {
    onProjectRef.current = onProject;
  }, [onProject]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveCancelRef.current = true;
    };
  }, []);

  async function saveSequentially(
    projectId: string,
    items: PendingSaveItem[],
    runId: number,
    tokenRef: MutableRefObject<number>,
    onProgress: (done: number, skipped: number, total: number) => void,
  ): Promise<SaveSummary> {
    return persistPendingSamples(
      {
        latestProjectRef,
        saveCancelRef,
        mutationBusyRef,
        closeAfterMutationRef,
        isMounted: () => mountedRef.current,
        onProject: (next) => onProjectRef.current(next),
        saveImage: (id, sampleId, revision, boxes, reviewed) =>
          visionApi.saveImage(id, sampleId, revision, boxes, reviewed),
        isStale: isStaleConflict,
        errorText: errorMessage,
        pause: () =>
          new Promise<void>((resolve) => {
            window.setTimeout(resolve, 0);
          }),
        setClosePending: setMutationClosePending,
      },
      projectId,
      items,
      runId,
      tokenRef,
      onProgress,
    );
  }

  function requestCancelMutation() {
    saveCancelRef.current = true;
    closeAfterMutationRef.current = false;
    setMutationClosePending(false);
  }

  function requestCloseDuringMutation(): boolean {
    if (!mutationBusyRef.current) return false;
    saveCancelRef.current = true;
    closeAfterMutationRef.current = true;
    setMutationClosePending(true);
    return true;
  }

  function resetMutationSession() {
    saveCancelRef.current = true;
    closeAfterMutationRef.current = false;
    setMutationClosePending(false);
  }

  return {
    latestProjectRef,
    mountedRef,
    saveCancelRef,
    mutationBusyRef,
    closeAfterMutationRef,
    mutationClosePending,
    saveSequentially,
    requestCancelMutation,
    requestCloseDuringMutation,
    resetMutationSession,
  };
}
