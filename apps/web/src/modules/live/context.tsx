import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { problem } from './api';
import type { Catalog, Channel, Program } from './types';

export interface RecordingDraft {
  channel?: Channel;
  lineId?: string;
  program?: Program;
}

export const LiveContext = createContext<{
  catalog: Catalog;
  refresh: () => Promise<void>;
  schedule: (draft: RecordingDraft) => void;
} | null>(null);

export function useLive() {
  const live = useContext(LiveContext);
  if (!live) throw new Error('找不到直播工作区');
  return live;
}

export function useAdminAction() {
  const { catalog, refresh } = useLive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function run<T>(
    action: (workspaceId: string, signal: AbortSignal) => Promise<T>,
    success: string | ((value: T) => string), close?: () => void, reload = true,
  ) {
    if (pending.current || !catalog.admin) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await action(catalog.workspaceId, controller.signal);
      if (controller.signal.aborted) return;
      if (reload) await refresh();
      if (controller.signal.aborted) return;
      toast.success(typeof success === 'string' ? success : success(result));
      close?.();
    } catch (cause) {
      if (!controller.signal.aborted) setError(problem(cause));
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, error, setError, run };
}
