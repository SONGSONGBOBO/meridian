import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { point, type Point, type Snapshot } from './model';

type Frame = { data: Snapshot; history: Point[]; at: number };
const speeds = [500, 1000, 2000, 5000];
const preference = 'meridian.tasks.interval';

export function useMonitor() {
  const [frame, setFrame] = useState<Frame>();
  const [error, setError] = useState('');
  const [paused, setPaused] = useState(false);
  const [interval, setIntervalMs] = useState(() => {
    const saved = Number(localStorage.getItem(preference));
    return speeds.includes(saved) ? saved : 1000;
  });
  const [visible, setVisible] = useState(!document.hidden);
  const [manual, setManual] = useState(0);
  const handled = useRef(0);
  const busy = useRef(false);
  const reset = useRef(true);
  useEffect(() => {
    function update() {
      setVisible(!document.hidden);
    }
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    if (!visible || (paused && manual === handled.current)) {
      reset.current = true;
      return;
    }
    let disposed = false;
    let timer: number;
    async function tick() {
      if (disposed || document.hidden) return;
      if (busy.current) {
        timer = window.setTimeout(tick, 50);
        return;
      }
      const start = performance.now();
      busy.current = true;
      let delay = interval;
      const first = reset.current;
      try {
        const data = await invoke<Snapshot | null>('task_snapshot', { reset: first });
        if (disposed) return;
        handled.current = manual;
        if (!data) {
          reset.current = true;
          delay = 1500;
          return;
        }
        reset.current = paused;
        if (first) delay = Math.min(500, interval);
        setError('');
        setFrame((old) => ({
          data,
          at: Date.now(),
          history: [...(old && !first ? old.history.slice(-59) : []), point(data)],
        }));
      } catch (e) {
        if (!disposed) {
          reset.current = true;
          setError(String(e));
          delay = Math.max(2500, interval);
        }
      } finally {
        busy.current = false;
        if (!disposed && !paused)
          timer = window.setTimeout(tick, Math.max(100, delay - (performance.now() - start)));
      }
    }
    // Defer the initial pull so a StrictMode mount/unmount never duplicates it.
    timer = window.setTimeout(tick, 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [interval, manual, paused, visible]);
  return {
    frame,
    error,
    paused,
    speeds,
    interval,
    pause: () => setPaused((p) => !p),
    refresh: () => setManual((n) => n + 1),
    changeInterval: (ms: number) => {
      setIntervalMs(ms);
      localStorage.setItem(preference, String(ms));
    },
  };
}
