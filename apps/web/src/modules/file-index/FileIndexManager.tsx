import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { TriangleAlert } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.ts';
import type {
  FileIndexAction,
  FileIndexCommand,
  FileIndexKind,
  SystemInfo,
} from '../../lib/types.ts';
import { useDocumentVisible } from '../../hooks/useDocumentVisible.ts';
import { useBackgroundActive } from '../../platform/shell/AppShell.tsx';
import { ErrorState } from '../../components/ui/error-state';
import { Skeleton } from '../../components/ui/skeleton';
import { useFileSearchEngine } from '../file-search/useFileSearchEngine.ts';
import { SearchEngineSettings } from './SearchEngineSettings.tsx';
import { FileIndexOverview } from './FileIndexOverview.tsx';
import { FileIndexTargetForm } from './FileIndexTargetForm.tsx';
import { FileIndexRuntimeControls } from './FileIndexRuntimeControls.tsx';
import { FileIndexPickerDialog } from './FileIndexPickerDialog.tsx';
import { FileIndexClearDialog } from './FileIndexClearDialog.tsx';
import {
  buildFileIndexCommand,
  canClearFileIndex,
  describeFileIndexTarget,
  fileIndexControlCommand,
  initialFileIndexBuildOptions,
  normalizeFileIndexKinds,
  readFileIndexDeepLink,
} from './model.ts';
import {
  storeFileIndexStatus,
  useFileIndexStatus,
} from './useFileIndex.ts';

const SUCCESS_MESSAGES: Record<FileIndexAction, string> = {
  build: '已开始建立文件索引。',
  pause: '文件索引已暂停。',
  resume: '文件索引已继续。',
  cancel: '文件索引任务已取消。',
  clear: '已清除文件索引与当前工作区的持久快照。',
};

const TOAST_TITLES: Record<FileIndexAction, string> = {
  build: '已开始建立索引',
  pause: '索引已暂停',
  resume: '索引已继续',
  cancel: '索引已取消',
  clear: '已清除文件索引',
};

export function FileIndexManager({ system }: { system: SystemInfo }) {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const backgroundActive = useBackgroundActive();
  const documentVisible = useDocumentVisible();
  const pageVisible = backgroundActive && documentVisible;
  const localAccess = system.localAccess === true;
  const [initialSearch] = useState(location.search);
  const [deepLink] = useState(() => readFileIndexDeepLink(initialSearch));
  const optionsInitialized = useRef(false);

  const preference = useFileSearchEngine({
    workspaceId: system.workspaceId,
    localAccess,
  });
  const statusQuery = useFileIndexStatus({
    workspaceId: system.workspaceId,
    localAccess,
    enabled: pageVisible,
    poll: true,
  });
  const status = statusQuery.data;
  const [selectedPath, setSelectedPath] = useState<string | null>(() => {
    if (!deepLink.present) return null;
    try {
      return describeFileIndexTarget(deepLink.raw ?? '', system).path;
    } catch {
      return null;
    }
  });
  const [deepLinkError, setDeepLinkError] = useState<string | null>(() => {
    if (!deepLink.present) return null;
    try {
      describeFileIndexTarget(deepLink.raw ?? '', system);
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  });
  const [persistent, setPersistent] = useState(false);
  const [watch, setWatch] = useState(false);
  const [kinds, setKinds] = useState<FileIndexKind[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [busy, setBusy] = useState<FileIndexAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!deepLink.present) return;
    const params = new URLSearchParams(initialSearch);
    params.delete('indexPath');
    const search = params.toString();
    navigate(
      {
        pathname: location.pathname,
        search: search ? `?${search}` : '',
        hash: location.hash || '#file-index',
      },
      { replace: true },
    );
    // The deep link is consumed once; later edits must not be overwritten.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const effectivePath = selectedPath ?? status?.path ?? '';
  const targetResult = useMemo(() => {
    try {
      return { target: describeFileIndexTarget(effectivePath, system), error: null };
    } catch (error) {
      return { target: null, error: errorMessage(error) };
    }
  }, [effectivePath, system]);
  const target = targetResult.target;
  const targetError = deepLinkError ?? targetResult.error;

  useEffect(() => {
    if (!status || optionsInitialized.current) return;
    optionsInitialized.current = true;
    const initial = initialFileIndexBuildOptions(status);
    setPersistent(initial.persistent);
    setWatch(initial.watch);
    setKinds(initial.kinds);
  }, [status]);

  useEffect(() => {
    if (target && !target.watchAllowed) setWatch(false);
  }, [target?.watchAllowed]);

  const chooseTarget = (path: string) => {
    try {
      const next = describeFileIndexTarget(path, system);
      setSelectedPath(next.path);
      setConfirmed(false);
      if (!next.watchAllowed) setWatch(false);
      setDeepLinkError(null);
      setActionError(null);
    } catch (error) {
      setDeepLinkError(errorMessage(error));
    }
  };

  const runCommand = async (command: FileIndexCommand): Promise<boolean> => {
    if (busy) return false;
    setBusy(command.action);
    setActionError(null);
    try {
      const next = await api.fileIndex.command(command);
      storeFileIndexStatus(queryClient, system.workspaceId, next);
      if (command.action === 'clear') {
        setKinds(normalizeFileIndexKinds(next.kinds));
        void queryClient.invalidateQueries({ queryKey: ['files', 'search'] });
      }
      const message = SUCCESS_MESSAGES[command.action];
      toast.success(TOAST_TITLES[command.action], { description: message });
      return true;
    } catch (error) {
      const message = errorMessage(error);
      setActionError(message);
      toast.error('文件索引操作失败', { description: message });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleStart = () => {
    if (!target || busy) return;
    let command: FileIndexCommand;
    try {
      command = buildFileIndexCommand({ target, persistent, watch, confirmed, kinds });
    } catch (error) {
      setActionError(errorMessage(error));
      return;
    }
    void runCommand(command);
  };

  if (!localAccess) return null;

  if (statusQuery.isPending && !status) {
    return (
      <div className="space-y-3" role="status" aria-label="正在读取文件索引状态">
        <Skeleton className="h-28 w-full rounded-lg" />
        <Skeleton className="h-44 w-full rounded-lg" />
      </div>
    );
  }

  if (statusQuery.isError && !status) {
    return (
      <ErrorState
        title="无法读取文件索引状态"
        message={errorMessage(statusQuery.error)}
        onRetry={() => void statusQuery.refetch()}
      />
    );
  }

  if (!status) return null;

  const running = status.running;
  const showTarget = !status.ready || !target || target.path !== status.path;
  const canClear = canClearFileIndex(status);

  return (
    <div className="min-w-0 space-y-3">
      {actionError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger"
        >
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {status.error && !status.ready && !running ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger"
        >
          <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{status.error}</span>
        </div>
      ) : null}

      <FileIndexOverview status={status} system={system} />
      <FileIndexRuntimeControls
        status={status}
        busy={busy !== null}
        onAction={(action) => {
          void runCommand(fileIndexControlCommand(action));
        }}
      />

      {!running ? (
        <FileIndexTargetForm
          target={target}
          targetError={targetError}
          status={status}
          persistent={persistent}
          watch={watch}
          kinds={kinds}
          confirmed={confirmed}
          showTarget={showTarget}
          canClear={canClear}
          locked={busy !== null}
          building={busy === 'build'}
          onOpenPicker={() => setPickerOpen(true)}
          onPersistentChange={(value) => {
            setPersistent(value);
            if (!value) setWatch(false);
            setActionError(null);
          }}
          onWatchChange={(value) => {
            if (!value || (persistent && target?.watchAllowed && status.watchSupported)) {
              setWatch(value);
            }
            setActionError(null);
          }}
          onKindsChange={(value) => {
            setKinds(value);
            setActionError(null);
          }}
          onConfirmedChange={(value) => {
            setConfirmed(value);
            setActionError(null);
          }}
          onStart={handleStart}
          onOpenClear={() => setClearOpen(true)}
        />
      ) : null}

      <SearchEngineSettings
        engine={preference.engine}
        status={status}
        onEngineChange={preference.setEngine}
      />

      <FileIndexPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        system={system}
        initialPath={target?.path ?? ''}
        onSelect={chooseTarget}
      />
      <FileIndexClearDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        busy={busy === 'clear'}
        onConfirm={() => {
          void runCommand(fileIndexControlCommand('clear')).then((ok) => {
            if (ok) setClearOpen(false);
          });
        }}
      />
    </div>
  );
}
