import { useCallback, useState } from 'react';
import { PLAYBACK_RATES } from './WatchUtils';
import { usePersonal } from '../groups/personal/usePersonal';
import { prefKey } from '../groups/personal/protocol';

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
  const { data, local } = usePersonal();
  const [autoNext, setAutoNextState] = useState(() => readBoolean(AUTO_NEXT_KEY, true));
  const [rate, setRateState] = useState(readRate);
  const key = prefKey('video');
  const saved = data?.get('preference', key)?.value;
  const personal = saved && 'autoNext' in saved ? saved : undefined;
  const selectedRate = local ? rate : personal && isPlaybackRate(personal.rate) ? personal.rate : 1;
  const selectedAuto = local ? autoNext : personal?.autoNext ?? true;

  const setAutoNext = useCallback((value: boolean) => {
    if (!local) {
      data?.put('preference', key, { rate: selectedRate, autoNext: value });
      return;
    }
    setAutoNextState(value);
    writeStorage(AUTO_NEXT_KEY, value ? 'true' : 'false');
  }, [local, data, selectedRate, key]);

  const setRate = useCallback((value: number) => {
    if (!isPlaybackRate(value)) return;
    if (!local) {
      data?.put('preference', key, { rate: value, autoNext: selectedAuto });
      return;
    }
    setRateState(value);
    writeStorage(PLAYBACK_RATE_KEY, String(value));
  }, [local, data, selectedAuto, key]);

  return { autoNext: selectedAuto, rate: selectedRate, setAutoNext, setRate };
}
