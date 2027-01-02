import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MAX_OBSERVATION_AGE_MS } from '../actions/model.ts';
import { FactoryRun, finished, inputError, programBudget, type Input, type Report } from './run.ts';
import type { CombatFrame } from './combat.ts';
import type { Recorder } from './review/journal.ts';
import type { Decision, Inspector, Program } from './workflow.ts';

export function useFactoryRun(
  program: Program | null, context: string, input: Input, onStop: () => void, previewIndex = 0, record?: Recorder,
) {
  const current = useRef<FactoryRun | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [stale, setStale] = useState(false);
  const active = !!report && !finished(report);
  const hasEvidence = !!input.observation;
  const preview = useMemo(() => program?.openStream(), [program, context, input.running, active, hasEvidence, previewIndex]);
  const lastPreview = useRef<{ inspect: Inspector; frameId: number } | null>(null);
  const [reading, setReading] = useState<{
    frameId: number; decision: Decision; combat?: CombatFrame;
  } | null>(null);

  function stop(message?: string) {
    current.current?.stop(message);
  }

  function emergency() {
    stop('急停，已解除本轮授权');
    onStop();
  }

  useLayoutEffect(() => {
    setReport(null);
    return () => {
      const run = current.current;
      current.current = null;
      run?.stop();
    };
  }, [program]);

  // Preserve the reason and counters when the stream stops. Reject late
  // permission dialogs or ACKs before consuming the new context's frames.
  useLayoutEffect(() => {
    stop(input.observation?.blocked ? '需要人工接管' : '识别来源、场景或配置变化，已解除授权');
  }, [context]);

  useLayoutEffect(() => {
    setStale(false);
    if (!input.running || !input.observation?.capturedAt) return;
    const deadline = input.observation.capturedAt + MAX_OBSERVATION_AGE_MS + 1;
    const timer = window.setTimeout(() => setStale(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [input.running, input.observation]);

  useLayoutEffect(() => {
    const { frameId, observation, checkingText } = input;
    const onFrame = ({ view, decision }: ReturnType<Inspector>) =>
      setReading({ frameId, decision, combat: view.combat });
    if (document.visibilityState === 'hidden') {
      stop('页面隐藏，已解除授权');
      setReading(null);
      return;
    }
    if (current.current && !finished(current.current.report)) {
      // Display the actual decision made by this run, not a second tracker's guess.
      void current.current.observe(input, onFrame);
      return;
    }
    if (!preview || !observation) {
      setReading(null);
      lastPreview.current = null;
      return;
    }
    if (checkingText || (lastPreview.current?.inspect === preview && lastPreview.current.frameId === frameId)) return;
    lastPreview.current = { inspect: preview, frameId };
    onFrame(preview(observation, previewIndex));
  }, [preview, previewIndex, input.frameId, input.observation, input.live, input.running, input.checkingText,
    input.dimensions?.width, input.dimensions?.height]);

  useLayoutEffect(() => {
    if (!active) return;
    const leave = () => stop('页面已退出，已解除授权');
    const hide = () => { if (document.visibilityState === 'hidden') leave(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.repeat) emergency();
    };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('keydown', key, true);
    const timer = window.setInterval(() => current.current?.check(), 200);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('keydown', key, true);
    };
  }, [active, onStop]);

  async function connect(mode: 'pico' | 'mock') {
    if (!program || document.visibilityState === 'hidden' ||
        (current.current && !finished(current.current.report))) return;
    if (inputError(input, program, mode, Date.now())) return;
    const run = new FactoryRun(program, mode, (next) => {
      if (current.current === run) setReport(next);
    }, Date.now, record?.(program));
    current.current = run;
    await run.connect(input);
    if (current.current === run && mode === 'mock') {
      const budget = programBudget(program);
      arm(budget.limit, budget.durationMs);
    }
  }

  function arm(limit: number, durationMs?: number) {
    if (document.visibilityState !== 'hidden') {
      setReading(null);
      void current.current?.requestArm(limit, durationMs);
    }
  }

  const frame = reading?.frameId === input.frameId && !stale && !input.checkingText && input.observation
    ? reading : null;
  return { report, active, stale, frame, connect, arm, stop, emergency };
}
