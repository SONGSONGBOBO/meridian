import { useCallback, useState } from 'react';
import { PLAYBACK_RATES } from './WatchUtils';

const AUTO_NEXT_KEY = 'meridian.videos.watch.autoNext';
const PLAYBACK_RATE_KEY = 'meridian.videos.watch.playbackRate';

function readBoolean(key: string, fallback: boolean): boolean {
  try {
    const stored = window.localStorage.getItem(key);
    if (stored === 'true') return true;
    if (stored === 'false') return false;
  } catch {
    return fallback;
  }
  return fallback;
}

function isPlaybackRate(value: number): boolean {
  return PLAYBACK_RATES.some((rate) => rate === value);
}

function readRate(): number {
  try {
    const stored = Number(window.localStorage.getItem(PLAYBACK_RATE_KEY));
    if (isPlaybackRate(stored)) return stored;
  } catch {
    return 1;
  }
  return 1;
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    return;
  }
}

export interface PlayerPreferences {
  autoNext: boolean;
  rate: number;
  setAutoNext: (value: boolean) => void;
  setRate: (value: number) => void;
}

export function usePlayerPreferences(): PlayerPreferences {
  const [autoNext, setAutoNextState] = useState(() => readBoolean(AUTO_NEXT_KEY, true));
  const [rate, setRateState] = useState(readRate);

  const setAutoNext = useCallback((value: boolean) => {
    setAutoNextState(value);
    writeStorage(AUTO_NEXT_KEY, value ? 'true' : 'false');
  }, []);

  const setRate = useCallback((value: number) => {
    if (!isPlaybackRate(value)) return;
    setRateState(value);
    writeStorage(PLAYBACK_RATE_KEY, String(value));
  }, []);

  return { autoNext, rate, setAutoNext, setRate };
}
