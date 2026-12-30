import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Database, Info, ScanSearch, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api, errorMessage } from '../../lib/api';
import type {
  MediaIndexAction,
  MediaSourceConfig,
  MediaSourceStatus,
  SystemInfo,
} from '../../lib/types';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { useBackgroundActive } from '../../platform/shell/AppShell';
import { Button } from '../../components/ui/button';
import { ErrorState } from '../../components/ui/error-state';
import { Skeleton } from '../../components/ui/skeleton';
import { StatusPill } from '../../components/ui/status-pill';
import {
  MEDIA_SOURCE_BUSY_LABELS,
  type MaintenanceAction,
  type MediaSourceBusyAction,
} from './actions';
import {
  applyMediaScopeChoice,
  buildMediaSourcePayload,
  initialMediaSourceDraft,
  mediaSourcePrimaryStatus,
  mediaSourceConfigsEqual,
  validateMediaSourceAdd,
  validateMediaSourceDraft,
  type MediaScopeChoice,
} from './model';
import {
  storeMediaSourceStatus,
  useMediaSourceStatus,
} from './useMediaSources';
import { MaintenancePanel } from './MaintenancePanel';
import { ScanControls } from './ScanControls';
import { CollectionSettingsPanel } from './CollectionSettingsPanel';
import { SourceDirectoryDialog } from './SourceDirectoryDialog';
import { SourceListPanel } from './SourceListPanel';

export function MediaSourceManager({ system }: { system: SystemInfo }) {
  const queryClient = useQueryClient();
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const pageVisible = backgroundActive && documentVisible;
  const statusQuery = useMediaSourceStatus(system.workspaceId, {
    enabled: pageVisible,
    pollWhenWatching: true,
    localAccess: system.localAccess === true,
  });
  const status = statusQuery.data;
  const serverDraft = useMemo(
    () => (status ? initialMediaSourceDraft(status) : null),
    [status],
  );
  const [draft, setDraft] = useState<MediaSourceConfig | null>(null);
  const [hasEdited, setHasEdited] = useState(false);
  const [busy, setBusy] = useState<MediaSourceBusyAction>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [maintenanceError, setMaintenanceError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const initializedServerKeyRef = useRef('');

  const serverKey =
    status && serverDraft
      ? `${status.configured ? 'configured' : 'unconfigured'}|${JSON.stringify(serverDraft)}`
      : '';

  useEffect(() => {
    if (!status || !serverDraft || !serverKey) return;
    if (initializedServerKeyRef.current === serverKey) return;
    if (hasEdited || busy) return;
    setDraft(serverDraft);
    setHasEdited(false);
    initializedServerKeyRef.current = serverKey;
  }, [busy, hasEdited, serverDraft, serverKey, status]);

  const applyStatus = (next: MediaSourceStatus) => {
    storeMediaSourceStatus(queryClient, system.workspaceId, next);
  };

  const syncSavedDraft = (saved: MediaSourceStatus) => {
    const normalized = initialMediaSourceDraft(saved);
    setDraft(normalized);
    setHasEdited(false);
    initializedServerKeyRef.current =
      `${saved.configured ? 'configured' : 'unconfigured'}|${JSON.stringify(normalized)}`;
  };

  const clearFeedback = () => {
    setActionError(null);
    setMaintenanceError(null);
    setNotice(null);
  };

  const updateDraft = (next: MediaSourceConfig) => {
    setDraft(next);
    setHasEdited(true);
    clearFeedback();
  };

  const patchDraft = (patch: Partial<MediaSourceConfig>) => {
    if (!draft) return;
    updateDraft({ ...draft, ...patch });
  };

  const changeScope = (choice: MediaScopeChoice) => {
    if (!draft) return;
    updateDraft(applyMediaScopeChoice(draft, choice));
  };

  const addSource = (path: string) => {
    if (!draft) return;
    const error = validateMediaSourceAdd(path, draft.paths, system);
    if (error) {
      setActionError(error);
      return;
    }
    updateDraft({ ...draft, paths: [...draft.paths, path] });
  };

  const removeSource = (index: number) => {
    if (!draft) return;
    updateDraft({
      ...draft,
      paths: draft.paths.filter((_, current) => current !== index),
    });
  };

  const validationError = draft ? validateMediaSourceDraft(draft, system) : null;
  const hasUnsavedChanges = Boolean(
    draft && serverDraft && !mediaSourceConfigsEqual(draft, serverDraft),
  );
  const scan = status?.scan;
  const scanning = Boolean(scan?.running);
  const pathsEmpty = !draft || draft.paths.length === 0;
  const formLocked = busy !== null;
  const canSave = !formLocked && !scanning && !validationError;
  const canSaveAndScan = canSave && !pathsEmpty;

  const runIndexAction = async (
    action: Extract<
      MediaIndexAction,
      'scan' | 'pause' | 'resume' | 'cancel' | 'clear' | 'compact'
    >,
    busyAction: Exclude<MediaSourceBusyAction, null>,
    successMessage: string,
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(busyAction);
    clearFeedback();
    try {
      const next = await api.mediaSources.index({ action });
      applyStatus(next);
      if (action === 'clear') {
        void queryClient.invalidateQueries(
          { queryKey: ['library'] },
          { cancelRefetch: false },
        );
      }
      setNotice(successMessage);
      toast.success(successMessage);
      return true;
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      if (action === 'clear' || action === 'compact') setMaintenanceError(message);
      toast.error('媒体索引操作失败', { description: message });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const saveConfig = async (scanAfter: boolean) => {
    if (!draft || busy) return;
    if (validationError) {
      setActionError(validationError);
      return;
    }
    if (scanAfter && pathsEmpty) {
      setActionError('没有媒体来源，无法开始扫描');
      return;
    }
    setBusy(scanAfter ? 'save-scan' : 'save');
    clearFeedback();
    let saved = false;
    try {
      const payload = buildMediaSourcePayload(draft, system);
      const next = await api.mediaSources.save(payload);
      saved = true;
      applyStatus(next);
      syncSavedDraft(next);
      if (scanAfter) {
        const started = await api.mediaSources.index({ action: 'scan' });
        applyStatus(started);
        setNotice('配置已保存，扫描已开始。');
        toast.success('已保存并开始扫描');
      } else {
        const message = next.config.paths.length > 0
          ? '配置已保存，可按需扫描。'
          : '配置已保存，媒体索引已停用；已有记录仍保留。';
        setNotice(message);
        toast.success('媒体来源配置已保存');
      }
    } catch (error) {
      const message = errorMessage(error);
      setActionError(saved ? `配置已保存，但未能开始扫描：${message}` : message);
      toast.error(saved ? '扫描未能开始' : '保存媒体来源失败', { description: message });
    } finally {
      setBusy(null);
    }
  };

  if (statusQuery.isPending && !status) {
    return (
      <div className="space-y-3" role="status" aria-label="正在读取媒体来源状态">
        <Skeleton className="h-20 w-full rounded-lg" />
        <Skeleton className="h-40 w-full rounded-lg" />
      </div>
    );
  }

  if (statusQuery.isError && !status) {
    return (
      <ErrorState
        title="无法读取媒体来源状态"
        message={errorMessage(statusQuery.error)}
        onRetry={() => void statusQuery.refetch()}
      />
    );
  }

  if (!status || !draft) return null;

  const indexEnabled = status.configured && status.config.paths.length > 0;
  const primaryStatus = mediaSourcePrimaryStatus({
    scanning,
    paused: status.paused,
    playbackPaused: status.playbackPaused,
    hasUnsavedChanges,
    configured: status.configured,
    indexEnabled,
  });
  const scanDisabledReason = scanning
    ? '正在扫描'
    : status.paused
      ? '请先继续索引'
      : pathsEmpty
        ? '请先添加并保存媒体来源'
        : hasUnsavedChanges
          ? '请先保存配置'
          : !status.configured
            ? '请先保存配置'
            : validationError ?? undefined;
  const canScan =
    !formLocked &&
    !scanning &&
    !status.paused &&
    !pathsEmpty &&
    !hasUnsavedChanges &&
    status.configured &&
    !validationError;
  const topError = maintenanceError ? null : actionError;

  return (
    <fieldset disabled={formLocked} className="min-w-0 space-y-3">
      <div className="space-y-2 border-b border-border pb-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5" aria-live="polite">
              <StatusPill tone={primaryStatus.tone} dot className="text-xs">
                {primaryStatus.label}
              </StatusPill>
              {status.dirty ? (
                <StatusPill tone="warning" className="text-xs">待重新扫描</StatusPill>
              ) : null}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {busy
                ? MEDIA_SOURCE_BUSY_LABELS[busy]
                : hasUnsavedChanges
                  ? '保存后生效，不会自动扫描。'
                  : '保存只更新配置，扫描需手动触发。'}
            </p>
          </div>
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:shrink-0">
            <Button
              variant="primary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              loading={busy === 'save'}
              disabled={!canSave}
              title={scanning ? '请先暂停或取消当前扫描' : validationError ?? undefined}
              onClick={() => void saveConfig(false)}
            >
              {busy !== 'save' ? <Database size={13} aria-hidden="true" /> : null}
              保存配置
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              loading={busy === 'save-scan'}
              disabled={!canSaveAndScan}
              title={
                scanning
                  ? '请先暂停或取消当前扫描'
                  : pathsEmpty
                    ? '没有媒体来源时无法扫描'
                    : validationError ?? undefined
              }
              onClick={() => void saveConfig(true)}
            >
              {busy !== 'save-scan' ? <ScanSearch size={13} aria-hidden="true" /> : null}
              保存并扫描
            </Button>
          </div>
        </div>

        {!status.configured && !hasUnsavedChanges && !scanning ? (
          <p className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <Info size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
            <span>添加媒体文件夹后，可按需扫描。已有索引会保留。</span>
          </p>
        ) : status.configured && !indexEnabled && !hasUnsavedChanges ? (
          <p className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <Info size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
            <span>已停止自动索引。已有记录可在下方清除。</span>
          </p>
        ) : null}

        {status.watchError ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-2.5 py-2 text-xs leading-relaxed text-warning">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>监听变化未运行：{status.watchError}</span>
          </div>
        ) : null}

        {validationError ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{validationError}</span>
          </div>
        ) : null}
        {topError ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{topError}</span>
          </div>
        ) : notice ? (
          <div role="status" className="rounded-md border border-success/25 bg-success-soft px-2.5 py-2 text-xs leading-relaxed text-success">
            {notice}
          </div>
        ) : null}
      </div>

      <div className="grid items-start gap-3 lg:grid-cols-2">
        <div className="grid min-w-0 gap-3">
          <SourceListPanel
            system={system}
            draft={draft}
            locked={formLocked}
            onOpenPicker={() => setPickerOpen(true)}
            onRemoveSource={removeSource}
          />
          <ScanControls
            scan={status.scan}
            paused={status.paused}
            busy={busy}
            canScan={canScan}
            scanDisabledReason={scanDisabledReason}
            onAction={(action) => {
              const messages = {
                scan: '扫描任务已开始。',
                pause: '索引已暂停。',
                resume: '索引已继续。',
                cancel: '当前扫描已取消。',
              } as const;
              void runIndexAction(action, action, messages[action]);
            }}
          />
        </div>
        <CollectionSettingsPanel
          draft={draft}
          locked={formLocked}
          watching={status.watching}
          onPatch={patchDraft}
          onScopeChange={changeScope}
        />
      </div>

      <div className="min-w-0">
        <MaintenancePanel
          status={status}
          busy={busy}
          scanning={scanning}
          error={maintenanceError}
          onRun={(action: MaintenanceAction) => {
            void runIndexAction(
              action,
              action,
              action === 'clear'
                ? '已清除当前工作区索引，共享文件和其他数据未受影响。'
                : '已完成整个索引库压缩。',
            );
          }}
        />
      </div>

      <SourceDirectoryDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        system={system}
        existingPaths={draft.paths}
        onSelect={addSource}
      />
    </fieldset>
  );
}
