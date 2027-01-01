import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { errorMessage } from '../../../lib/http';
import type { Box, Project, Sample } from '../types';
import {
  chooseInitialSource,
  DEFAULT_MATCH_OFFSET,
  DEFAULT_MATCH_THRESHOLD,
  getMatchableSamples,
  isSensitiveSample,
  MAX_MATCH_BATCH,
  validateBoxes,
  type MatchEvaluation,
  type PendingSaveItem,
  type SaveSummary,
  type ScanProgress,
} from './assist-core.ts';
import {
  deriveApplyableHits,
  deriveEvaluationBuckets,
  deriveHitEvaluations,
  filterCandidateSamples,
  reviewedSourcesFor,
} from './hud-view.ts';
import { executeHudScan } from './hud-scan';
import { isAbortError } from './assist-utils.ts';
import type { AssistPersistence } from './useAssistPersistence';
import type { AssistWorkerClient } from './assist-worker-client';

interface UseHudMatchOptions {
  project: Project;
  disabled: boolean;
  persistence: AssistPersistence;
  worker: AssistWorkerClient;
  onCloseNow: () => void;
  operationFlagsRef: MutableRefObject<{ hud: boolean; yolo: boolean }>;
}

export function useHudMatch({
  project,
  disabled,
  persistence,
  worker,
  onCloseNow,
  operationFlagsRef,
}: UseHudMatchOptions) {
  const { latestProjectRef, mountedRef, mutationBusyRef } = persistence;
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [boxIndex, setBoxIndex] = useState<number | null>(null);
  const [threshold, setThreshold] = useState(DEFAULT_MATCH_THRESHOLD);
  const [offsetPx, setOffsetPx] = useState(DEFAULT_MATCH_OFFSET);
  const [candidateFilter, setCandidateFilter] = useState('');
  const [visibleCandidateLimit, setVisibleCandidateLimit] = useState(60);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Set<string>>(new Set());
  const [evaluations, setEvaluations] = useState<MatchEvaluation[]>([]);
  const [excludedHitIds, setExcludedHitIds] = useState<Set<string>>(new Set());
  const [appliedHitIds, setAppliedHitIds] = useState<Set<string>>(new Set());
  const [scanBusy, setScanBusy] = useState(false);
  const [hudApplying, setHudApplying] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [hudMessage, setHudMessage] = useState('');
  const [hudError, setHudError] = useState('');

  const previewUrlsRef = useRef<Set<string>>(new Set());
  const matchAbortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const applyIdRef = useRef(0);

  const clearPreviewUrls = () => {
    for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    previewUrlsRef.current.clear();
  };

  useEffect(() => {
    operationFlagsRef.current.hud = scanBusy || hudApplying;
  }, [scanBusy, hudApplying, operationFlagsRef]);

  useEffect(
    () => () => {
      matchAbortRef.current?.abort();
      runIdRef.current += 1;
      clearPreviewUrls();
    },
    [],
  );

  useEffect(() => {
    setVisibleCandidateLimit(60);
  }, [sourceId, boxIndex, candidateFilter]);

  const reviewedSources = useMemo(
    () => reviewedSourcesFor(project.images, project.classes),
    [project.images, project.classes],
  );
  const sourceSample = sourceId
    ? project.images.find((sample) => sample.id === sourceId) ?? null
    : null;
  const sourceBox =
    sourceSample && boxIndex !== null ? sourceSample.boxes[boxIndex] ?? null : null;
  const compatibleSamples = useMemo(
    () =>
      sourceSample && sourceBox
        ? getMatchableSamples(project.images, project.classes, sourceSample, sourceBox)
        : [],
    [project.images, project.classes, sourceSample, sourceBox],
  );
  const compatibleIdSet = useMemo(
    () => new Set(compatibleSamples.map((sample) => sample.id)),
    [compatibleSamples],
  );
  const effectiveSelectedIds = useMemo(
    () =>
      new Set(
        [...selectedCandidateIds].filter((candidateId) => compatibleIdSet.has(candidateId)),
      ),
    [selectedCandidateIds, compatibleIdSet],
  );
  const normalizedCandidateFilter = candidateFilter.trim();
  const filteredCandidates = useMemo(
    () => filterCandidateSamples(compatibleSamples, candidateFilter),
    [compatibleSamples, candidateFilter],
  );
  const visibleCandidates = filteredCandidates.slice(0, visibleCandidateLimit);
  const hitEvaluations = useMemo(
    () => deriveHitEvaluations(evaluations, threshold),
    [evaluations, threshold],
  );
  const applyableHits = deriveApplyableHits(hitEvaluations, excludedHitIds, appliedHitIds);
  const { missedEvaluations, lowInfoEvaluations, errorEvaluations } = useMemo(
    () => deriveEvaluationBuckets(evaluations, threshold),
    [evaluations, threshold],
  );

  const clearGeneratedResults = () => {
    clearPreviewUrls();
    setEvaluations([]);
    setExcludedHitIds(new Set());
    setAppliedHitIds(new Set());
    setScanProgress(null);
    setHudMessage('');
    setHudError('');
  };

  const resetAll = () => {
    matchAbortRef.current?.abort();
    matchAbortRef.current = null;
    runIdRef.current += 1;
    applyIdRef.current += 1;
    operationFlagsRef.current.hud = false;
    clearPreviewUrls();
    setSourceId(null);
    setBoxIndex(null);
    setThreshold(DEFAULT_MATCH_THRESHOLD);
    setOffsetPx(DEFAULT_MATCH_OFFSET);
    setCandidateFilter('');
    setVisibleCandidateLimit(60);
    setSelectedCandidateIds(new Set());
    setEvaluations([]);
    setExcludedHitIds(new Set());
    setAppliedHitIds(new Set());
    setScanBusy(false);
    setHudApplying(false);
    setScanProgress(null);
    setHudMessage('');
    setHudError('');
  };

  const prepare = (currentProject: Project, preferredId: string | null) => {
    resetAll();
    setSourceId(chooseInitialSource(currentProject, preferredId));
  };

  const chooseSource = (nextSourceId: string) => {
    clearGeneratedResults();
    setSourceId(nextSourceId || null);
    setBoxIndex(null);
    setSelectedCandidateIds(new Set());
  };

  const chooseTemplateBox = (nextIndex: number) => {
    clearGeneratedResults();
    setBoxIndex(nextIndex);
    setSelectedCandidateIds(new Set());
  };

  const toggleCandidate = (id: string) => {
    setSelectedCandidateIds((previous) => {
      const next = new Set(
        [...previous].filter((candidateId) => compatibleIdSet.has(candidateId)),
      );
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_MATCH_BATCH) next.add(id);
      return next;
    });
  };

  const selectFirstBatch = () => {
    setSelectedCandidateIds((previous) => {
      const next = new Set(
        [...previous].filter((candidateId) => compatibleIdSet.has(candidateId)),
      );
      for (const sample of filteredCandidates) {
        if (next.size >= MAX_MATCH_BATCH) break;
        next.add(sample.id);
      }
      return next;
    });
  };

  const clearSelectedCandidates = () => setSelectedCandidateIds(new Set());

  const changeOffset = (value: number) => {
    setOffsetPx(value);
    if (evaluations.length > 0) {
      clearPreviewUrls();
      setEvaluations([]);
      setExcludedHitIds(new Set());
      setAppliedHitIds(new Set());
      setHudMessage('偏移范围已改变，请重新开始本地匹配。');
      setHudError('');
    }
  };

  const toggleHitExcluded = (sampleId: string) => {
    setExcludedHitIds((previous) => {
      const next = new Set(previous);
      if (next.has(sampleId)) next.delete(sampleId);
      else next.add(sampleId);
      return next;
    });
  };

  const cancelHudScan = () => {
    matchAbortRef.current?.abort();
    setHudMessage('正在取消扫描…');
  };

  const runHudMatch = async () => {
    const blocked =
      disabled || scanBusy || hudApplying || mutationBusyRef.current || operationFlagsRef.current.yolo;
    if (blocked) return;
    const currentProject = latestProjectRef.current;
    const currentSource = sourceId
      ? currentProject.images.find((sample) => sample.id === sourceId) ?? null
      : null;
    if (
      !currentSource ||
      !currentSource.reviewed ||
      isSensitiveSample(currentSource, currentProject.classes)
    ) {
      setHudError('请选择已审核且不带验证/登录类别的帧作为模板来源。');
      return;
    }
    const currentBox = boxIndex !== null ? currentSource.boxes[boxIndex] ?? null : null;
    if (!currentBox) {
      setHudError('请先从已审帧中选择一个固定 HUD 图标框。');
      return;
    }
    if (validateBoxes([currentBox], currentProject.classes.length).length > 0) {
      setHudError('模板框坐标或类别无效，请返回标注页检查。');
      return;
    }
    const compatible = getMatchableSamples(
      currentProject.images,
      currentProject.classes,
      currentSource,
      currentBox,
    );
    const compatibleIds = new Set(compatible.map((sample) => sample.id));
    const candidateIds = [...effectiveSelectedIds].filter((id) => compatibleIds.has(id));
    if (candidateIds.length === 0) {
      setHudError('请先勾选至少一个同分辨率/同比例的空白未审样本。');
      return;
    }
    if (candidateIds.length > MAX_MATCH_BATCH) {
      setHudError(`每批最多匹配 ${MAX_MATCH_BATCH} 帧，请减少勾选。`);
      return;
    }
    const candidateById = new Map(compatible.map((sample) => [sample.id, sample]));
    const candidates = candidateIds
      .map((id) => candidateById.get(id))
      .filter((sample): sample is Sample => Boolean(sample));

    clearPreviewUrls();
    setEvaluations([]);
    setExcludedHitIds(new Set());
    setAppliedHitIds(new Set());
    setHudMessage('');
    setHudError('');
    setScanBusy(true);
    operationFlagsRef.current.hud = true;
    const initialProgress: ScanProgress = {
      total: candidates.length,
      processed: 0,
      current: currentSource.name,
      lowInfo: 0,
      errors: 0,
    };
    setScanProgress(initialProgress);
    matchAbortRef.current?.abort();
    const controller = new AbortController();
    matchAbortRef.current = controller;
    const runId = ++runIdRef.current;
    const isSession = () => mountedRef.current && runIdRef.current === runId;

    try {
      const result = await executeHudScan({
        projectId: currentProject.id,
        source: currentSource,
        sourceBox: currentBox,
        candidates,
        offsetPx,
        signal: controller.signal,
        isSession,
        latestProjectRef,
        previewUrls: previewUrlsRef.current,
        worker,
        onProgress: (progress) => {
          if (isSession()) setScanProgress(progress);
        },
        onEvaluation: (evaluation) => {
          if (isSession()) setEvaluations((previous) => [...previous, evaluation]);
        },
      });
      if (result.templateLowInfo) {
        if (isSession()) {
          setEvaluations([]);
          clearPreviewUrls();
          setHudError(
            `模板框内纹理过少（对比度 ${result.templateLowInfo.stdDev.toFixed(1)}，边缘 ${result.templateLowInfo.gradient.toFixed(1)}）。请选择图标轮廓更清楚的 HUD 框。`,
          );
          setHudMessage('未扫描任何样本，也未写入标注。');
        }
        return;
      }
      if (isSession() && !controller.signal.aborted) {
        setScanProgress({
          total: result.total,
          processed: result.processed,
          current: '',
          lowInfo: result.lowInfo,
          errors: result.errors,
        });
        setHudMessage(
          `本地匹配完成：扫描 ${result.processed}/${result.total} 帧；低信息跳过 ${result.lowInfo} 帧，读取/条件失败 ${result.errors} 帧。未写入任何框，请先核对命中预览。`,
        );
      }
    } catch (error) {
      if (isAbortError(error)) {
        if (isSession()) {
          clearPreviewUrls();
          setEvaluations([]);
          setHudMessage('已取消本地匹配，未写入任何标注。');
        }
      } else if (isSession()) {
        setHudError(errorMessage(error));
        setHudMessage('本地匹配中止，未写入任何标注。');
      }
    } finally {
      if (matchAbortRef.current === controller) matchAbortRef.current = null;
      operationFlagsRef.current.hud = false;
      if (mountedRef.current && runIdRef.current === runId) setScanBusy(false);
    }
  };

  const applyHudMatches = async () => {
    const blocked =
      disabled || scanBusy || hudApplying || mutationBusyRef.current || operationFlagsRef.current.yolo;
    if (blocked) return;
    const items: PendingSaveItem[] = applyableHits
      .filter((evaluation): evaluation is MatchEvaluation & { predictedBox: Box } =>
        Boolean(evaluation.predictedBox),
      )
      .map((evaluation) => ({
        key: evaluation.sampleId,
        sampleId: evaluation.sampleId,
        boxes: [evaluation.predictedBox],
      }));
    if (items.length === 0) {
      setHudError('当前没有可应用的勾选命中。');
      return;
    }
    const runId = ++applyIdRef.current;
    setHudApplying(true);
    operationFlagsRef.current.hud = true;
    setHudError('');
    setHudMessage(`正在串行保存 ${items.length} 个待审样本…`);
    let summary: SaveSummary;
    try {
      summary = await persistence.saveSequentially(
        latestProjectRef.current.id,
        items,
        runId,
        applyIdRef,
        () => undefined,
      );
    } catch (error) {
      mutationBusyRef.current = false;
      operationFlagsRef.current.hud = false;
      if (persistence.closeAfterMutationRef.current) {
        onCloseNow();
        return;
      }
      if (mountedRef.current && applyIdRef.current === runId) {
        setHudApplying(false);
        setHudError(`保存流程中断：${errorMessage(error)}`);
        setHudMessage('此前已成功保存的待审框仍保留；请刷新项目后继续。');
      }
      return;
    }
    mutationBusyRef.current = false;
    operationFlagsRef.current.hud = false;
    if (persistence.closeAfterMutationRef.current) {
      onCloseNow();
      return;
    }
    if (mountedRef.current && applyIdRef.current === runId) {
      setHudApplying(false);
      setAppliedHitIds((previous) => {
        const next = new Set(previous);
        for (const key of summary.savedKeys) next.add(key);
        return next;
      });
      if (summary.stopReason) {
        setHudError(
          `${summary.stopReason}。此前已保存 ${summary.saved} 个待审样本，未自动确认。`,
        );
      } else if (summary.cancelled) {
        setHudMessage(
          `已取消：已保存 ${summary.saved} 个待审样本，跳过 ${summary.skipped} 个，后续未写入；均未自动确认。`,
        );
      } else {
        setHudMessage(
          `已保存 ${summary.saved} 个待审样本，跳过 ${summary.skipped} 个；全部保持未审状态，需人工确认。`,
        );
      }
    }
  };

  const cancelMutation = () => {
    persistence.requestCancelMutation();
    if (hudApplying) setHudMessage('正在取消：当前样本保存完成后停止后续写入…');
  };

  return {
    reviewedSources,
    sourceId,
    sourceSample,
    sourceBox,
    boxIndex,
    threshold,
    setThreshold,
    offsetPx,
    candidateFilter,
    setCandidateFilter,
    visibleCandidateLimit,
    setVisibleCandidateLimit,
    normalizedCandidateFilter,
    compatibleSamples,
    filteredCandidates,
    visibleCandidates,
    effectiveSelectedIds,
    evaluations,
    excludedHitIds,
    appliedHitIds,
    hitEvaluations,
    applyableHits,
    missedEvaluations,
    lowInfoEvaluations,
    errorEvaluations,
    scanBusy,
    hudApplying,
    scanProgress,
    hudMessage,
    hudError,
    busy: scanBusy || hudApplying,
    prepare,
    resetAll,
    clearGeneratedResults,
    chooseSource,
    chooseTemplateBox,
    toggleCandidate,
    selectFirstBatch,
    clearSelectedCandidates,
    changeOffset,
    toggleHitExcluded,
    runHudMatch,
    applyHudMatches,
    cancelHudScan,
    cancelMutation,
  };
}

export type HudMatchController = ReturnType<typeof useHudMatch>;
