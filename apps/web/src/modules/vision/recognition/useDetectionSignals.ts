import { useEffect, useRef, useState } from 'react';
import type { Observation } from '../types';
import { LatestSampler, MAX_SKILL_FPS } from './cadence';
import { FPS_WINDOW_SIZE, sampledRecognitionFps } from './logic';
import { SceneTracker, summarizeSkills, type SignalClasses, type SkillStatus } from './scene';

export interface SkillReading {
  id: number;
  statuses: SkillStatus[];
  fps: number;
  completed: number;
}

interface Input {
  frameId: number;
  detection: Observation;
}

/** Both signals are derived locally from one model pass. They are for
 * display and sampling only; action rules still consume actual observations. */
export function useDetectionSignals(classes: SignalClasses, skillHz: number) {
  const [skills, setSkills] = useState<SkillReading | null>(null);
  const [scene, setScene] = useState<number | null>(null);
  const sampler = useRef<LatestSampler<Input> | null>(null);
  const tracker = useRef(new SceneTracker());

  useEffect(() => {
    if (skillHz > 0) sampler.current?.updateRate(skillHz, MAX_SKILL_FPS);
  }, [skillHz]);

  function invalidate() {
    sampler.current?.discardPending();
    tracker.current = new SceneTracker();
    setSkills(null);
    setScene(null);
  }

  function stop() {
    sampler.current?.stop();
    sampler.current = null;
    invalidate();
  }

  function start(signal: AbortSignal, fail: (reason: unknown) => void) {
    stop();
    if (!skillHz) return;
    const stamps: number[] = [];
    let completed = 0;
    const lane = new LatestSampler<Input>(skillHz, ({ frameId, detection }) => {
      if (signal.aborted) return;
      stamps.push(performance.now());
      if (stamps.length > FPS_WINDOW_SIZE) stamps.shift();
      setSkills({
        id: frameId,
        statuses: summarizeSkills(detection.detections, classes.skills),
        fps: sampledRecognitionFps(stamps),
        completed: ++completed,
      });
    }, fail, undefined, MAX_SKILL_FPS);
    sampler.current = lane;
    signal.addEventListener('abort', () => lane.stop(), { once: true });
  }

  function observe(frameId: number, detection: Observation) {
    let changed = false;
    if (classes.scenes.size) {
      const next = tracker.current.observe(detection.detections, classes.scenes);
      changed = next.changed;
      if (next.changed) {
        sampler.current?.discardPending();
        setSkills(null);
      }
      setScene(next.id);
    }
    sampler.current?.offer({ frameId, detection });
    return changed;
  }

  return { start, observe, invalidate, stop, skills, scene, discardPending: () => sampler.current?.discardPending() };
}
