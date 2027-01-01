import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { errorMessage } from '../../../lib/http';
import type { Project } from '../types';
import {
  classifyYoloPreflightFile,
  completeYoloPreflightItem,
  createYoloPreflightContext,
  summarizeYoloPreflight,
} from './assist-yolo.ts';
import {
  formatBytes,
  isAbortError,
  waitForBrowserTurn,
} from './assist-utils.ts';
import {
  MAX_LABEL_FILE_BYTES,
  MAX_YOLO_FILES,
  type CountProgress,
  type PendingSaveItem,
  type SaveSummary,
  type YoloPreflightItem,
  type YoloPreflightResult,
} from './assist-types.ts';
import type { AssistPersistence } from './useAssistPersistence';
import type { AssistWorkerClient } from './assist-worker-client';

interface UseYoloImportOptions {
  project: Project;
  disabled: boolean;
  persistence: AssistPersistence;
  worker: AssistWorkerClient;
  onCloseNow: () => void;
  operationFlagsRef: MutableRefObject<{ hud: boolean; yolo: boolean }>;
}

export function useYoloImport({
  project,
  disabled,
  persistence,
  worker,
  onCloseNow,
  operationFlagsRef,
}: UseYoloImportOptions) {
  const { latestProjectRef, mountedRef, mutationBusyRef } = persistence;
  const [preflight, setPreflight] = useState<YoloPreflightResult | null>(null);
  const [yoloReading, setYoloReading] = useState(false);
  const [yoloReadProgress, setYoloReadProgress] = useState<CountProgress | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importProgress, setImportProgress] = useState<CountProgress | null>(null);
  const [appliedImportKeys, setAppliedImportKeys] = useState<Set<string>>(new Set());
  const [yoloNotice, setYoloNotice] = useState('');
  const [yoloMessage, setYoloMessage] = useState('');
  const [yoloError, setYoloError] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const readAbortRef = useRef<AbortController | null>(null);
  const readIdRef = useRef(0);
  const applyIdRef = useRef(0);

  useEffect(() => {
    operationFlagsRef.current.yolo = yoloReading || importBusy;
  }, [yoloReading, importBusy, operationFlagsRef]);

  useEffect(
    () => () => {
      readAbortRef.current?.abort();
      readIdRef.current += 1;
    },
    [],
  );

  const usedClassIds = useMemo(
    () => new Set(preflight?.usedClassIds ?? []),
    [preflight],
  );
  const remainingReadyItems = useMemo(
    () =>
      (preflight?.readyItems ?? []).filter((item) => !appliedImportKeys.has(item.key)),
    [preflight, appliedImportKeys],
  );
  const remainingImportBoxes = remainingReadyItems.reduce(
    (total, item) => total + item.boxes.length,
    0,
  );

  const resetAll = () => {
    readAbortRef.current?.abort();
    readAbortRef.current = null;
    readIdRef.current += 1;
    applyIdRef.current += 1;
    operationFlagsRef.current.yolo = false;
    if (fileInputRef.current) fileInputRef.current.value = '';
    setPreflight(null);
    setYoloReading(false);
    setYoloReadProgress(null);
    setImportBusy(false);
    setImportProgress(null);
    setAppliedImportKeys(new Set());
    setYoloNotice('');
    setYoloMessage('');
    setYoloError('');
  };

  const clearGenerated = () => {
    setPreflight(null);
    setYoloNotice('');
    setYoloMessage('');
    setYoloError('');
    setAppliedImportKeys(new Set());
  };

  const handleYoloFiles = async (fileList: FileList | null) => {
    if (
      !fileList ||
      disabled ||
      yoloReading ||
      importBusy ||
      mutationBusyRef.current ||
      operationFlagsRef.current.hud
    ) {
      return;
    }
    const allFiles = Array.from(fileList);
    if (fileInputRef.current) fileInputRef.current.value = '';
    readAbortRef.current?.abort();
    const controller = new AbortController();
    readAbortRef.current = controller;
    const readId = ++readIdRef.current;
    const isSession = () => mountedRef.current && readIdRef.current === readId;

    const textFiles = allFiles.filter((file) => /\.txt$/i.test(file.name));
    const ignoredCount = allFiles.length - textFiles.length;
    const limitedFiles = textFiles.slice(0, MAX_YOLO_FILES);
    const truncatedCount = textFiles.length - limitedFiles.length;
    const noticeParts: string[] = [];
    if (ignoredCount > 0) noticeParts.push(`忽略 ${ignoredCount} 个非 .txt 文件`);
    if (truncatedCount > 0) {
      noticeParts.push(
        `单批最多读取 ${MAX_YOLO_FILES} 个 .txt，其余 ${truncatedCount} 个未读取`,
      );
    }
    setYoloNotice(noticeParts.join('；'));
    setYoloMessage('');
    setYoloError('');
    setPreflight(null);
    setAppliedImportKeys(new Set());
    if (limitedFiles.length === 0) {
      if (readAbortRef.current === controller) readAbortRef.current = null;
      if (isSession()) setYoloError('请选择 YOLO detection 的 .txt 标签文件。');
      return;
    }

    setYoloReading(true);
    operationFlagsRef.current.yolo = true;
    setYoloReadProgress({ done: 0, total: limitedFiles.length });
    const currentProject = latestProjectRef.current;
    const projectId = currentProject.id;
    const context = createYoloPreflightContext(
      limitedFiles.map((file) => file.name),
      currentProject.images,
      currentProject.classes,
    );
    const items: YoloPreflightItem[] = [];
    try {
      for (let index = 0; index < limitedFiles.length; index += 1) {
        if (controller.signal.aborted || !isSession()) return;
        const file = limitedFiles[index];
        const decision = classifyYoloPreflightFile(context, file.name, index);
        if (decision.finalItem) {
          items.push(decision.finalItem);
        } else if (file.size > MAX_LABEL_FILE_BYTES) {
          items.push(
            completeYoloPreflightItem(context, decision.base, {
              readError: `文件 ${formatBytes(file.size)} 超过 ${formatBytes(MAX_LABEL_FILE_BYTES)} 限制`,
            }),
          );
        } else {
          try {
            const text = await file.text();
            if (controller.signal.aborted || !isSession()) return;
            const parsed = await worker.parseYolo(
              text,
              context.classes.length,
              controller.signal,
            );
            if (controller.signal.aborted || !isSession()) return;
            items.push(completeYoloPreflightItem(context, decision.base, { parsed }));
          } catch (error) {
            if (isAbortError(error)) throw error;
            items.push(
              completeYoloPreflightItem(context, decision.base, {
                readError: `读取或解析失败：${errorMessage(error)}`,
              }),
            );
          }
        }
        if (isSession()) {
          setYoloReadProgress({ done: index + 1, total: limitedFiles.length });
        }
        await waitForBrowserTurn(controller.signal);
      }
      if (
        controller.signal.aborted ||
        !isSession() ||
        latestProjectRef.current.id !== projectId
      ) {
        return;
      }
      const result = summarizeYoloPreflight(items);
      if (isSession()) {
        setPreflight(result);
        setYoloMessage(
          `预检完成：${result.readySampleCount} 个样本可导入（${result.readyBoxCount} 框），跳过 ${result.skippedCount} 个，错误 ${result.errorCount} 个。尚未写入。`,
        );
      }
    } catch (error) {
      if (!isAbortError(error) && isSession()) setYoloError(errorMessage(error));
    } finally {
      if (mountedRef.current && readIdRef.current === readId) {
        operationFlagsRef.current.yolo = false;
        setYoloReading(false);
        setYoloReadProgress(null);
      }
      if (readAbortRef.current === controller) readAbortRef.current = null;
    }
  };

  const applyYoloImport = async () => {
    if (
      disabled ||
      yoloReading ||
      importBusy ||
      mutationBusyRef.current ||
      operationFlagsRef.current.hud ||
      !preflight
    ) {
      return;
    }
    const items: PendingSaveItem[] = remainingReadyItems
      .filter((item) => item.sampleId && item.boxes.length > 0)
      .map((item) => ({
        key: item.key,
        sampleId: item.sampleId as string,
        boxes: item.boxes,
      }));
    if (items.length === 0) {
      setYoloError('预检中没有可导入的样本。');
      return;
    }
    const runId = ++applyIdRef.current;
    setImportBusy(true);
    operationFlagsRef.current.yolo = true;
    setYoloError('');
    setYoloMessage(`正在串行导入 ${remainingImportBoxes} 个待审框…`);
    setImportProgress({ done: 0, total: items.length });
    let summary: SaveSummary;
    try {
      summary = await persistence.saveSequentially(
        latestProjectRef.current.id,
        items,
        runId,
        applyIdRef,
        (done, skipped, total) => {
          if (mountedRef.current && applyIdRef.current === runId) {
            setImportProgress({ done: done + skipped, total });
          }
        },
      );
    } catch (error) {
      mutationBusyRef.current = false;
      operationFlagsRef.current.yolo = false;
      if (persistence.closeAfterMutationRef.current) {
        onCloseNow();
        return;
      }
      if (mountedRef.current && applyIdRef.current === runId) {
        setImportBusy(false);
        setImportProgress(null);
        setYoloError(`导入流程中断：${errorMessage(error)}`);
        setYoloMessage('此前已成功保存的待审框仍保留；请刷新项目后继续。');
      }
      return;
    }
    mutationBusyRef.current = false;
    operationFlagsRef.current.yolo = false;
    if (persistence.closeAfterMutationRef.current) {
      onCloseNow();
      return;
    }
    if (mountedRef.current && applyIdRef.current === runId) {
      setImportBusy(false);
      setImportProgress(null);
      setAppliedImportKeys((previous) => {
        const next = new Set(previous);
        for (const key of summary.savedKeys) next.add(key);
        return next;
      });
      if (summary.stopReason) {
        setYoloError(
          `${summary.stopReason}。此前已导入 ${summary.saved} 个样本，跳过 ${summary.skipped} 个；已保存项均保持待审。`,
        );
      } else if (summary.cancelled) {
        setYoloMessage(
          `已取消：导入 ${summary.saved} 个样本，跳过 ${summary.skipped} 个，后续未写入；已保存项均为待审框。`,
        );
      } else {
        setYoloMessage(
          `导入完成：写入 ${summary.saved} 个样本，跳过 ${summary.skipped} 个；全部为待审框，未自动确认。`,
        );
      }
    }
  };

  const cancelMutation = () => {
    persistence.requestCancelMutation();
    if (importBusy) setYoloMessage('正在取消：当前样本保存完成后停止后续导入…');
  };

  return {
    fileInputRef,
    preflight,
    yoloReading,
    yoloReadProgress,
    importBusy,
    importProgress,
    appliedImportKeys,
    yoloNotice,
    yoloMessage,
    yoloError,
    usedClassIds,
    remainingReadyItems,
    remainingImportBoxes,
    busy: yoloReading || importBusy,
    resetAll,
    clearGenerated,
    handleYoloFiles,
    applyYoloImport,
    cancelMutation,
  };
}

export type YoloImportController = ReturnType<typeof useYoloImport>;
