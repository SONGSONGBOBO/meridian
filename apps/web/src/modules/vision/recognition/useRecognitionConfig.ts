import { useEffect, useMemo, useState } from 'react';
import { normalizeInferBackend } from '../backends';
import type { InferBackend, Job } from '../types';
import { streamRates } from './cadence';
import { signalClasses } from './scene';
import {
  normalizeRoi,
  validateRecognitionSettings,
  type NormalizedRoi,
  type RecognitionSettings,
} from './logic';

export const DEFAULT_ROI: NormalizedRoi = { x: 0.5, y: 0.5, w: 0.5, h: 0.3 };

export function useRecognitionConfig(modelJobs: Job[], classes: readonly string[]) {
  const [backend, setBackendState] = useState<InferBackend>('auto');
  const [modelId, setModelId] = useState('');
  const [ocr, setOcr] = useState(false);
  const [confidence, setConfidenceState] = useState(0.3);
  const [detectionHz, setDetectionHz] = useState(3);
  const [textHz, setTextHz] = useState(1);
  const [skillPreference, setSkillHz] = useState(4);
  const [readOnScene, setReadOnScene] = useState(true);
  const channels = useMemo(() => signalClasses(classes), [classes]);
  const [roi, setRoiState] = useState<NormalizedRoi | null>(null);
  const [roiEditing, setRoiEditing] = useState(false);

  useEffect(() => {
    if (modelId && !modelJobs.some((job) => job.id === modelId)) setModelId('');
  }, [modelJobs, modelId]);

  // A temporary cap should not overwrite either user preference.
  const rates = useMemo(
    () => streamRates(Boolean(modelId), ocr, detectionHz, textHz),
    [modelId, ocr, detectionHz, textHz],
  );
  const skillHz = modelId && channels.skills.size ? Math.min(rates.capture, skillPreference) : 0;
  const settings = useMemo<RecognitionSettings>(
    () => ({ backend, modelId, ocr, confidence, roi }),
    [backend, modelId, ocr, confidence, roi],
  );
  const settingsErrors = useMemo(() => validateRecognitionSettings(settings), [settings]);
  const roiBase = roi ?? DEFAULT_ROI;

  function setModelIdValue(next: string) {
    setModelId(next);
  }

  function setBackend(next: InferBackend) {
    setBackendState(normalizeInferBackend(next));
  }

  function setConfidence(next: number) {
    if (Number.isFinite(next)) setConfidenceState(next);
  }

  function setRoi(next: NormalizedRoi | null) {
    setRoiState(next);
  }

  function setRoiField(key: keyof NormalizedRoi, rawValue: string): boolean {
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return false;
    const normalized = normalizeRoi({ ...roiBase, [key]: value });
    if (!normalized) return false;
    setRoiState(normalized);
    return true;
  }

  return {
    backend,
    modelId,
    ocr,
    confidence,
    rates,
    channels,
    skillHz,
    readOnScene,
    roi,
    roiEditing,
    settings,
    settingsErrors,
    roiBase,
    setBackend,
    setModelId: setModelIdValue,
    setOcr,
    setConfidence,
    setDetectionHz,
    setTextHz,
    setSkillHz,
    setReadOnScene,
    setRoi,
    setRoiField,
    setRoiEditing,
  };
}
