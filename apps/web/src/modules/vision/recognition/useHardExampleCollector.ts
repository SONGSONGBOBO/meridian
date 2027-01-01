import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { isDuplicateImageError, isStaleConflict, visionApi } from '../api';
import type { Observation, Project, Sample } from '../types';
import type { AnalyzedFrame } from './capture';
import {
  hardExampleName,
  planHardExample,
  type RecognitionSource,
} from './logic';

interface HardExampleCollectorOptions {
  source: RecognitionSource;
  observation: Observation | null;
  frameId: number;
  confidence: number;
  error: string;
  analyzing: boolean;
  hasFrame: boolean;
  sample: Sample | null;
  classes: string[];
  videoName: string;
  lastFrameRef: MutableRefObject<AnalyzedFrame | null>;
  captureGroupRef: MutableRefObject<string>;
  pauseForCollection: () => Promise<() => void>;
  workingRef: MutableRefObject<Project>;
  commitProject: (project: Project) => void;
}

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

export function useHardExampleCollector({
  source,
  observation,
  frameId,
  confidence,
  error,
  analyzing,
  hasFrame,
  sample,
  classes,
  videoName,
  lastFrameRef,
  captureGroupRef,
  pauseForCollection,
  workingRef,
  commitProject,
}: HardExampleCollectorOptions) {
  const [collecting, setCollecting] = useState(false);
  const [collectMessage, setCollectMessage] = useState('');
  const [collectedId, setCollectedId] = useState('');
  const [collectedFrame, setCollectedFrame] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const attemptSequenceRef = useRef(0);
  const mountedRef = useRef(true);
  const failed = Boolean(error) && !analyzing;

  const collectPlan = useMemo(
    () =>
      planHardExample({
        source,
        observation,
        confidence,
        failed,
        hasFrame,
        sample,
        classes,
      }),
    [source, observation, confidence, failed, hasFrame, sample, classes],
  );

  const displayPlan = useMemo(() => {
    if (source !== 'sample' && collectedId && collectedFrame === frameId && collectPlan.eligible) {
      return {
        ...collectPlan,
        eligible: false,
        reason: '当前帧已收集；等待下一帧或重新开始后再收集。',
      };
    }
    return collectPlan;
  }, [collectedId, collectedFrame, frameId, collectPlan, source]);

  // Live results replace each other many times a second. Keep the last
  // successful save and its annotation link until the source changes.
  const sampleKey = source === 'sample' ? sample?.id : undefined;
  useEffect(() => {
    setCollectedId('');
    setCollectedFrame(null);
    setCollectMessage('');
  }, [sampleKey, source, videoName, error, observation?.blocked]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  function collect() {
    if (collecting || abortRef.current || !collectPlan.eligible) return;
    if (source !== 'sample' && collectedId && collectedFrame === frameId) {
      setCollectMessage('当前帧已收集；等待下一帧或重新开始后再收集。');
      return;
    }
    const expectedFrame = source === 'sample' ? null : lastFrameRef.current;
    if (source !== 'sample' && (!expectedFrame || expectedFrame.frameId !== frameId)) {
      setCollectMessage('当前帧与识别结果尚未同步，请稍后重试。');
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setCollecting(true);
    setCollectMessage('');
    setCollectedId('');
    void (async () => {
      let resume: (() => void) | undefined;
      try {
        if (source !== 'sample') resume = await pauseForCollection();
        if (controller.signal.aborted || !mountedRef.current) return;
        const currentProject = workingRef.current;
        if (source === 'sample') {
          if (!sample) throw new Error('未选择项目样本。');
          const fresh = currentProject.images.find((item) => item.id === sample.id);
          if (!fresh || fresh.reviewed || fresh.boxes.length > 0) {
            throw new Error('该样本已被审核或已有标注，未覆盖手工标注。');
          }
          if (collectPlan.boxes.length === 0) {
            throw new Error('没有可写入的检测框；样本保持待审。');
          }
          const response = await visionApi.saveImage(
            currentProject.id,
            fresh.id,
            currentProject.revision,
            collectPlan.boxes,
            false,
            controller.signal,
          );
          const nextProject: Project = {
            ...currentProject,
            revision: response.revision,
            images: currentProject.images.map((item) =>
              item.id === response.image.id ? response.image : item,
            ),
          };
          commitProject(nextProject);
          setCollectedId(response.image.id);
          setCollectMessage('已写入待审框，样本仍为待审状态；未覆盖任何人工标注。');
          return;
        }

        const frame = expectedFrame;
        if (!frame) throw new Error('当前没有可保存的视频帧，请重新开始后再试。');
        const group = captureGroupRef.current;
        if (!group) throw new Error('缺少当前录像分组标识，请重新选择视频或开始共享。');
        const sequence = ++attemptSequenceRef.current;
        const name = hardExampleName(
          source === 'display' ? 'display' : 'video',
          source === 'display' ? 'window' : videoName || 'video',
          sequence,
          group,
        );
        const response = await visionApi.addImage(
          currentProject.id,
          currentProject.revision,
          frame.blob,
          name,
          group,
          controller.signal,
        );
        const addedProject: Project = {
          ...currentProject,
          revision: response.revision,
          images: [...currentProject.images, response.image],
        };
        commitProject(addedProject);
        if (collectPlan.boxes.length > 0) {
          try {
            const saved = await visionApi.saveImage(
              currentProject.id,
              response.image.id,
              response.revision,
              collectPlan.boxes,
              false,
              controller.signal,
            );
            commitProject({
              ...addedProject,
              revision: saved.revision,
              images: addedProject.images.map((item) =>
                item.id === saved.image.id ? saved.image : item,
              ),
            });
          } catch (boxError) {
            if (controller.signal.aborted) return;
            setCollectedFrame(frameId);
            setCollectedId(response.image.id);
            if (isStaleConflict(boxError)) {
              setCollectMessage(
                '图片已加入待审，但项目同时更新，检测框未写入；请在标注页复核或补充。',
              );
            } else if (isAbortError(boxError)) {
              setCollectMessage(
                '图片已加入待审，但检测框写入被中止；请在标注页补充。',
              );
            } else {
              setCollectMessage(
                '图片已加入待审，但检测框写入失败；请刷新后在标注页补充。',
              );
            }
            return;
          }
        }
        setCollectedFrame(frameId);
        setCollectedId(response.image.id);
        setCollectMessage(`第 ${frameId} 帧已加入待审样本，可在标注页复核。`);
      } catch (reason) {
        if (controller.signal.aborted || isAbortError(reason)) return;
        if (isDuplicateImageError(reason)) {
          setCollectMessage('该帧已存在于项目（可能重复收集），未覆盖现有标注。');
        } else if (isStaleConflict(reason)) {
          setCollectMessage('项目版本已变化，未写入；请刷新项目后再试。');
        } else {
          setCollectMessage(errorText(reason, '收集难例失败'));
        }
      } finally {
        resume?.();
        if (abortRef.current === controller) {
          abortRef.current = null;
          if (mountedRef.current) setCollecting(false);
        }
      }
    })();
  }

  return {
    collectPlan: displayPlan,
    collecting,
    collectMessage,
    collectedId,
    collect,
  };
}
