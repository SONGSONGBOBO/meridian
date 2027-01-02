import { useEventsOnline } from '../../../hooks/useServerEvents';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Download,
  Link2,
  ListVideo,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { api, duplicateReportFromError, errorMessage } from '../../../lib/api';
import { kindFromName, normalizeDownloadDir, parentRel, validateDownloadDir } from '../../../lib/files';
import { usePreferences } from '../../../lib/store';
import type {
  DownloadAction,
  DownloadTask,
  DuplicateReport,
  ParseHistoryItem,
  ParseItem,
  SystemInfo,
} from '../../../lib/types';
import { extractShareUrls, formatBytes } from '../../../lib/utils';
import { useDebouncedValue, useNow } from '../../../hooks/useNow';
import { PageHeader } from '../../../components/ui/page-header';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { EmptyState } from '../../../components/ui/empty-state';
import { ErrorState } from '../../../components/ui/error-state';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs';
import { StatusPill } from '../../../components/ui/status-pill';
import { Composer } from './Composer';
import { ParseCard } from './ParseCard';
import { canPause, canResume, hasCheckpoint, isRunning } from './downloadPolicy';
import { JobCard } from './JobCard';
import { HistoryPanel, type HistorySectionState } from './HistoryPanel';
import { DownloadSettingsPopover } from './DownloadSettingsPopover';
import { DuplicateDialog } from './DuplicateDialog';
import { titleFromVideoPath, useOpenVideo } from '../../videos/navigation';
import type { VideoItem } from '../../videos/model';

type Tab = 'current' | 'history';
type ParseAction = 'cancel' | 'retry' | 'remove';
const HISTORY_PAGE_SIZE = 30;

type DuplicateState =
  | {
      kind: 'parse';
      parseId: string;
      formatKey: string;
      dir: string;
      threads: number;
      report: DuplicateReport;
    }
  | {
      kind: 'retry';
      historyId: string;
      dir: string;
      threads: number;
      report: DuplicateReport;
    };

function ParseSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" role="status" aria-label="正在加载解析结果">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex gap-3 rounded-lg border border-border bg-card p-3.5">
          <div className="aspect-video w-32 shrink-0 animate-pulse rounded-md bg-muted" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-3/4 animate-pulse rounded-md bg-muted" />
            <div className="h-2.5 w-1/2 animate-pulse rounded-md bg-muted" />
            <div className="h-8 w-full animate-pulse rounded-md bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );
}

function QueueSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" role="status" aria-label="正在加载下载队列">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="flex gap-3 rounded-lg border border-border bg-card p-3.5">
          <div className="aspect-video w-20 shrink-0 animate-pulse rounded-md bg-muted" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-2/3 animate-pulse rounded-md bg-muted" />
            <div className="h-2.5 w-1/2 animate-pulse rounded-md bg-muted" />
            <div className="h-1.5 w-full animate-pulse rounded-full bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function DownloadsPage() {
  const system = useOutletContext<SystemInfo>();
  const navigate = useNavigate();
  const openVideo = useOpenVideo();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const downloadDir = usePreferences((state) => state.downloadDir);
  const maxConcurrent = usePreferences((state) => state.maxConcurrent);
  const fragmentThreads = usePreferences((state) => state.fragmentThreads);

  const [tab, setTab] = useState<Tab>('current');
  const [composerText, setComposerText] = useState(() => searchParams.get('url') ?? '');
  const [enqueueing, setEnqueueing] = useState(false);
  const [formatChoices, setFormatChoices] = useState<Record<string, string>>({});
  const [pendingStartId, setPendingStartId] = useState<string | null>(null);
  const [pendingParseActions, setPendingParseActions] = useState<Record<string, ParseAction>>({});
  const [dup, setDup] = useState<DuplicateState | null>(null);
  const [dupBusy, setDupBusy] = useState(false);
  const [clearing, setClearing] = useState<'parse' | 'downloads' | 'current' | null>(null);
  const [pendingHistoryAction, setPendingHistoryAction] = useState<string | null>(null);
  const [pendingRetryId, setPendingRetryId] = useState<string | null>(null);
  const [controlling, setControlling] = useState(false);
  const [pendingCancelId, setPendingCancelId] = useState<string | null>(null);
  const [parseOffset, setParseOffset] = useState(0);
  const [downloadOffset, setDownloadOffset] = useState(0);
  const online = useEventsOnline();

  // A prefilled URL (from the library detail sheet) is consumed once.
  useEffect(() => {
    if (searchParams.has('url')) {
      const next = new URLSearchParams(searchParams);
      next.delete('url');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const parseQ = useQuery({
    queryKey: ['parse'],
    queryFn: api.parse.list,
    refetchInterval: online ? false : 5_000,
    staleTime: 1000,
  });
  const downloadsQ = useQuery({
    queryKey: ['downloads'],
    queryFn: api.downloads.list,
    refetchInterval: online ? false : 4_000,
    staleTime: 500,
  });
  const parseHistoryQ = useQuery({
    queryKey: ['history', 'parse', parseOffset],
    queryFn: () => api.history.parse({ limit: HISTORY_PAGE_SIZE, offset: parseOffset }),
    enabled: tab === 'history',
    refetchInterval: online ? false : 15_000,
    staleTime: 3000,
    placeholderData: keepPreviousData,
  });
  const historyQ = useQuery({
    queryKey: ['history', 'downloads', downloadOffset],
    queryFn: () => api.history.downloads({ limit: HISTORY_PAGE_SIZE, offset: downloadOffset }),
    enabled: tab === 'history',
    refetchInterval: online ? false : 15_000,
    staleTime: 3000,
    placeholderData: keepPreviousData,
  });

  // Clamp page offsets when removals shrink the result set.
  useEffect(() => {
    const data = parseHistoryQ.data;
    if (!data) return;
    if (data.items.length === 0 && data.total > 0 && parseOffset > 0) {
      setParseOffset(Math.max(0, Math.floor((data.total - 1) / HISTORY_PAGE_SIZE) * HISTORY_PAGE_SIZE));
    }
  }, [parseHistoryQ.data, parseOffset]);
  useEffect(() => {
    const data = historyQ.data;
    if (!data) return;
    if (data.items.length === 0 && data.total > 0 && downloadOffset > 0) {
      setDownloadOffset(
        Math.max(0, Math.floor((data.total - 1) / HISTORY_PAGE_SIZE) * HISTORY_PAGE_SIZE),
      );
    }
  }, [historyQ.data, downloadOffset]);

  const dirError = validateDownloadDir(downloadDir);
  const normalizedDir = normalizeDownloadDir(downloadDir);
  const debouncedDir = useDebouncedValue(normalizedDir, 350);

  const invalidate = (keys: string[][]) => {
    for (const queryKey of keys) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };
  const refreshQueues = () =>
    invalidate([['parse'], ['downloads'], ['history'], ['overview']]);

  const parseItems = parseQ.data?.items ?? [];
  const jobs = downloadsQ.data?.items ?? [];
  const pausable = jobs.filter(canPause);
  const resumable = jobs.filter(canResume);
  const checkpoints = jobs.filter(hasCheckpoint);
  const parseHistoryItems = parseHistoryQ.data?.items ?? [];
  const historyItems = historyQ.data?.items ?? [];
  const parseHistoryTotal = parseHistoryQ.data?.total ?? 0;
  const historyTotal = historyQ.data?.total ?? 0;
  const currentCount = parseItems.length + jobs.length;
  const historyCount = parseHistoryTotal + historyTotal;
  const readyCount = parseQ.data?.counts.ready ?? 0;
  const activeCount =
    (parseQ.data?.counts.parsing ?? 0) +
    (parseQ.data?.counts.queued ?? 0) +
    (parseQ.data?.counts.retryWait ?? 0) +
    jobs.filter(isRunning).length;
  const now = useNow(activeCount > 0 ? 1000 : 0);
  const canClearList = parseItems.some((item) =>
    ['ready', 'error', 'canceled'].includes(item.status),
  );

  const queuedPositions = useMemo(() => {
    const positions = new Map<string, number>();
    let queued = 0;
    for (const job of jobs) {
      if (job.status === 'queued') {
        queued += 1;
        positions.set(job.id, queued);
      }
    }
    return positions;
  }, [jobs]);

  // Event-driven duplicate refresh for queue membership changes. Progress ticks
  // keep the same id/status signature, so they do not invalidate check queries.
  const queueSignature = useMemo(
    () => jobs.map((job) => `${job.id}:${job.status}`).join('|'),
    [jobs],
  );
  const lastQueueSignature = useRef<string | null>(null);
  useEffect(() => {
    if (lastQueueSignature.current === null) {
      lastQueueSignature.current = queueSignature;
      return;
    }
    if (lastQueueSignature.current === queueSignature) return;
    lastQueueSignature.current = queueSignature;
    const timer = window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: ['downloads', 'check'] });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [queueSignature, queryClient]);

  const submitComposer = async (rawText?: string) => {
    const urls = extractShareUrls(rawText ?? composerText);
    if (urls.length === 0) {
      toast.error('请先粘贴至少一个视频链接', {
        description: '需要包含以 http:// 或 https:// 开头的链接。',
      });
      return;
    }
    setEnqueueing(true);
    try {
      const items = await api.parse.enqueue(urls);
      setComposerText('');
      toast.success(
        items.length > 1 ? `已提交 ${items.length} 条链接到解析队列` : '已加入解析队列',
        { description: '解析完成后会留在列表里，可以继续粘贴下一条。' },
      );
      refreshQueues();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setEnqueueing(false);
    }
  };

  const runParseAction = async (id: string, action: ParseAction) => {
    setPendingParseActions((current) => ({ ...current, [id]: action }));
    try {
      if (action === 'cancel') {
        await api.parse.cancel(id);
        toast.success('已取消解析');
      } else if (action === 'retry') {
        await api.parse.retry(id);
        toast.success('已重新加入解析队列');
      } else {
        await api.parse.remove(id);
      }
      invalidate([['parse'], ['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPendingParseActions((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  const clearFinished = async () => {
    if (!canClearList || clearing) return;
    setClearing('current');
    try {
      const result = await api.parse.clearFinished();
      toast.success(
        result.removed > 0 ? `已清理 ${result.removed} 条已结束的解析记录` : '没有可清理的记录',
        { description: '媒体资料档案与已下载文件不会受到影响。' },
      );
      invalidate([['parse'], ['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setClearing(null);
    }
  };

  const startParseDownload = async (
    parseId: string,
    formatKey: string,
    dir: string,
    threads: number,
    duplicateToken?: string,
  ) => {
    setPendingStartId(parseId);
    try {
      await api.downloads.start({
        parseId,
        formatKey,
        downloadDir: dir,
        fragmentThreads: threads,
        duplicateToken,
      });
      toast.success('已加入下载队列', {
        description: '下载结束后会归档到「历史队列」，你可以继续添加其他任务。',
      });
      setDup(null);
      setFormatChoices((current) => {
        const next = { ...current };
        delete next[parseId];
        return next;
      });
      refreshQueues();
    } catch (error) {
      const report = duplicateReportFromError(error);
      if (report) {
        setDup({ kind: 'parse', parseId, formatKey, dir, threads, report });
        if (dup) toast.info('重复项有变化，请重新确认。');
      } else {
        setDup(null);
        toast.error(errorMessage(error));
      }
    } finally {
      setPendingStartId(null);
    }
  };

  const handleStartClick = (item: ParseItem) => {
    if (dirError) {
      toast.error(dirError);
      return;
    }
    const formatKey = formatChoices[item.id] ?? item.info?.formats[0]?.key ?? 'best-mp4';
    void startParseDownload(item.id, formatKey, normalizedDir, fragmentThreads);
  };

  const retryHistoryDownload = async (
    historyId: string,
    dir: string,
    threads: number,
    duplicateToken?: string,
  ) => {
    setPendingRetryId(historyId);
    try {
      await api.downloads.retry(historyId, {
        downloadDir: dir,
        fragmentThreads: threads,
        duplicateToken,
      });
      toast.success('已重新加入下载队列');
      setDup(null);
      setTab('current');
      refreshQueues();
    } catch (error) {
      const report = duplicateReportFromError(error);
      if (report) {
        setDup({ kind: 'retry', historyId, dir, threads, report });
        if (dup) toast.info('重复项有变化，请重新确认。');
      } else {
        setDup(null);
        toast.error(errorMessage(error));
      }
    } finally {
      setPendingRetryId(null);
    }
  };

  const handleRetryClick = (task: DownloadTask) => {
    if (dirError) {
      toast.error(dirError);
      return;
    }
    void retryHistoryDownload(task.id, normalizedDir, fragmentThreads);
  };

  const handleDuplicateFile = async (action: 'refresh' | 'replace', path: string) => {
    if (!dup || dupBusy) return;
    setDupBusy(true);
    const body = {
      ...(dup.kind === 'parse' ? { parseId: dup.parseId, formatKey: dup.formatKey } : { historyId: dup.historyId }),
      downloadDir: dup.dir,
      fragmentThreads: dup.threads,
      duplicateToken: dup.report.token,
      path,
    };
    try {
      if (action === 'refresh') {
        await api.downloads.refreshDuplicate(body);
        toast.success('已刷新文件信息', { description: `已关联资料库，原文件未改动 · ${path}` });
        invalidate([['library'], ['files'], ['parse'], ['overview']]);
      } else {
        await api.downloads.replaceDuplicate(body);
        toast.success('已加入替换队列', { description: `下载成功后将按原文件名替换 · ${path}` });
        if (dup.kind === 'parse') {
          setFormatChoices(current => {
            const next = { ...current };
            delete next[dup.parseId];
            return next;
          });
        }
        setTab('current');
        refreshQueues();
      }
      setDup(null);
    } catch (error) {
      const report = duplicateReportFromError(error);
      if (report) {
        setDup({ ...dup, report });
        toast.info('文件或队列已变化，请重新确认。');
      } else {
        setDup(null);
        toast.error(errorMessage(error));
        void queryClient.invalidateQueries({ queryKey: ['downloads', 'check'] });
      }
    } finally {
      setDupBusy(false);
    }
  };

  const confirmDuplicate = () => {
    if (!dup || dupBusy) return;
    setDupBusy(true);
    const action =
      dup.kind === 'parse'
        ? startParseDownload(dup.parseId, dup.formatKey, dup.dir, dup.threads, dup.report.token)
        : retryHistoryDownload(dup.historyId, dup.dir, dup.threads, dup.report.token);
    void action.finally(() => setDupBusy(false));
  };

  const controlJobs = async (tasks: DownloadTask[], action: DownloadAction) => {
    if (controlling || !tasks.length) return;
    if (action === 'restart' && !window.confirm('从头下载会丢弃此任务的已有进度。确认继续吗？')) return;
    if (action === 'remove' && !window.confirm('将删除此任务和断点，已归档的文件不受影响。确认删除吗？')) return;
    setControlling(true);
    try {
      let failures = 0;
      // Stop queued jobs first so freed slots cannot start them mid-batch.
      const ordered = action === 'pause' ? [...tasks].sort((a,b) => Number(isRunning(a)) - Number(isRunning(b))) : tasks;
      for (const job of ordered) {
        try { await api.downloads.control(job.id, action); }
        catch (err) { failures++; if (tasks.length === 1) toast.error(errorMessage(err)); }
      }
      if (tasks.length > 1) {
        if (failures) toast.warning(`${failures} 个任务操作未成功，请查看最新队列`);
        else toast.success(`已提交 ${tasks.length} 个任务的${action === 'pause' ? '暂停' : '继续'}请求`);
      }
      refreshQueues();
    } finally { setControlling(false); }
  };

  const retryFailed = async () => {
    const failed = historyItems.filter(task => task.status === 'error');
    if (pendingRetryId || !failed.length || !window.confirm(`按原目录和格式重新下载本页 ${failed.length} 个失败任务？疑似重复的任务将跳过。`)) return;
    setPendingRetryId('batch');
    let success = 0;
    try {
      for (const task of failed) {
        try {
          await api.downloads.retry(task.id, {downloadDir: task.downloadDir, fragmentThreads: task.fragmentThreads});
          success++;
        } catch (error) {
          if (!duplicateReportFromError(error)) toast.error(errorMessage(error));
        }
      }
      toast.info(`已重新入队 ${success} 个，跳过 ${failed.length - success} 个`);
      refreshQueues();
    } finally { setPendingRetryId(null); }
  };

  const cancelJob = async (job: DownloadTask) => {
    if (job.downloadedBytes && !window.confirm('取消后将删除断点。若想稍后继续，请选择暂停。确认取消下载吗？')) return;
    if (pendingCancelId) return;
    setPendingCancelId(job.id);
    try {
      await api.downloads.cancel(job.id);
      toast.success('已取消下载');
      refreshQueues();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPendingCancelId(null);
    }
  };

  const removeParseHistory = async (id: string) => {
    setPendingHistoryAction(`parse:${id}`);
    try {
      await api.history.removeParse(id);
      invalidate([['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPendingHistoryAction(null);
    }
  };

  const removeDownloadHistory = async (id: string) => {
    setPendingHistoryAction(`download:${id}`);
    try {
      await api.history.removeDownload(id);
      invalidate([['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPendingHistoryAction(null);
    }
  };

  const clearParseHistory = async () => {
    if (clearing) return;
    setClearing('parse');
    try {
      const result = await api.history.clearParse();
      toast.success(`已清空 ${result.removed} 条历史解析`, {
        description: '已下载的文件、标签与媒体档案都保持不变。',
      });
      setParseOffset(0);
      invalidate([['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setClearing(null);
    }
  };

  const clearDownloadHistory = async () => {
    if (clearing) return;
    setClearing('downloads');
    try {
      const result = await api.history.clearDownloads();
      toast.success(`已清空 ${result.removed} 条历史下载`, {
        description: '已下载的文件、标签与媒体档案都保持不变。',
      });
      setDownloadOffset(0);
      invalidate([['history'], ['overview']]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setClearing(null);
    }
  };

  const openFile = (task: DownloadTask) => {
    if (!task.fileRel) return;
    if (__VIDEOS__ && kindFromName(task.fileRel) === 'video') {
      const item: VideoItem = {
        path: task.fileRel,
        title: task.title.trim() || titleFromVideoPath(task.fileRel),
      };
      if (typeof task.fileSize === 'number' && Number.isFinite(task.fileSize)) {
        item.size = task.fileSize;
      }
      if (
        typeof task.durationSecs === 'number' &&
        Number.isFinite(task.durationSecs) &&
        task.durationSecs > 0
      ) {
        item.duration = task.durationSecs;
      }
      openVideo(item);
      return;
    }
    navigate(
      `/?${new URLSearchParams({ path: parentRel(task.fileRel), preview: task.fileRel }).toString()}`,
    );
  };
  const openDir = (task: DownloadTask) => {
    if (!task.fileRel) return;
    navigate(`/?${new URLSearchParams({ path: parentRel(task.fileRel) }).toString()}`);
  };

  const missingTools = [
    !system.tools.ytDlp.available ? 'yt-dlp' : null,
    !system.tools.ffmpeg.available ? 'ffmpeg' : null,
    !system.tools.ffprobe.available ? 'ffprobe' : null,
  ].filter(Boolean);

  const parseHistoryState: HistorySectionState<ParseHistoryItem> = {
    items: parseHistoryItems,
    total: parseHistoryTotal,
    offset: parseOffset,
    limit: HISTORY_PAGE_SIZE,
    isLoading: parseHistoryQ.isPending,
    isFetching: parseHistoryQ.isFetching,
    isError: parseHistoryQ.isError,
    error: parseHistoryQ.error,
    onPrev: () => setParseOffset(Math.max(0, parseOffset - HISTORY_PAGE_SIZE)),
    onNext: () => setParseOffset(parseOffset + HISTORY_PAGE_SIZE),
    onRetry: () => void parseHistoryQ.refetch(),
  };
  const downloadHistoryState: HistorySectionState<DownloadTask> = {
    items: historyItems,
    total: historyTotal,
    offset: downloadOffset,
    limit: HISTORY_PAGE_SIZE,
    isLoading: historyQ.isPending,
    isFetching: historyQ.isFetching,
    isError: historyQ.isError,
    error: historyQ.error,
    onPrev: () => setDownloadOffset(Math.max(0, downloadOffset - HISTORY_PAGE_SIZE)),
    onNext: () => setDownloadOffset(downloadOffset + HISTORY_PAGE_SIZE),
    onRetry: () => void historyQ.refetch(),
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="下载"
        description="解析链接、选择格式并管理下载队列；历史记录分页回看，不会删除文件与资料库。"
        actions={
          <>
            <div className="hidden items-center gap-1.5 sm:flex">
              <StatusPill tone={system.tools.ytDlp.available ? 'success' : 'warning'} dot>
                yt-dlp {system.tools.ytDlp.available ? system.tools.ytDlp.version ?? (system.tools.ytDlp.probe === 'timeout' ? '检测超时' : '已发现') : '未找到'}
              </StatusPill>
              <StatusPill tone={system.tools.ffmpeg.available ? 'success' : 'warning'} dot>
                ffmpeg {system.tools.ffmpeg.available ? '就绪' : '未找到'}
              </StatusPill>
            </div>
            {__MUSIC__ && (
              <Button size="sm" variant="secondary" onClick={() => navigate('/music?downloads')}>
                音乐下载
              </Button>
            )}
            <DownloadSettingsPopover />
          </>
        }
      />

      {missingTools.length > 0 ? (
        <div
          className="flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs"
          role="status"
        >
          <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0 leading-relaxed text-muted-foreground">
            <strong className="font-medium text-foreground">
              部分媒体工具尚未就绪：{missingTools.join('、')}
            </strong>
            <span className="hidden sm:inline">
              {' '}
              缺少 yt-dlp 时无法解析或下载；缺少 ffmpeg 时无法合并音视频和执行完整性校验。请在{' '}
            </span>
            <button
              type="button"
              className="ml-1 font-medium text-accent underline-offset-2 hover:underline"
              onClick={() => navigate('/settings#tools')}
            >
              设置 · 媒体工具
            </button>
            <span className="hidden sm:inline"> 查看工具路径与状态。</span>
          </div>
        </div>
      ) : null}

      <Composer
        value={composerText}
        onChange={setComposerText}
        onSubmit={submitComposer}
        submitting={enqueueing}
      />

      <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList aria-label="队列视图切换">
            <TabsTrigger value="current">
              当前队列
              <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums">
                {currentCount}
              </span>
            </TabsTrigger>
            <TabsTrigger value="history">
              历史队列
              {historyQ.data && parseHistoryQ.data && (
                <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums">{historyCount}</span>
              )}
            </TabsTrigger>
          </TabsList>
          <div className="text-[11px] text-muted-foreground">
            {tab === 'current'
              ? activeCount > 0
                ? `${activeCount} 个解析或下载任务正在进行`
                : '当前没有正在运行的任务'
              : '移除或清空历史不会删除磁盘文件与资料库档案'}
          </div>
        </div>

        <TabsContent value="current">
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <Card className="min-w-0 overflow-hidden">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
                <div className="flex items-start gap-3">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                    <ListVideo size={15} aria-hidden="true" />
                  </span>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-foreground">解析结果</h2>
                      {readyCount > 0 ? <Badge variant="accent">{readyCount} 条待下载</Badge> : null}
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                      同时解析 {parseQ.data?.counts.parsing ?? 0} / {system.parseConcurrency} · 同站点最多 {Math.min(system.parseSiteConcurrency, system.parseConcurrency)} 条
                    </p>
                    <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground" role="status">
                      <span>排队 {parseQ.data?.counts.queued ?? 0}</span>
                      <span className={parseQ.data?.counts.retryWait ? 'text-warning' : ''}>等待重试 {parseQ.data?.counts.retryWait ?? 0}</span>
                      <span>成功 {readyCount}</span>
                      <span className={parseQ.data?.counts.failed ? 'text-danger' : ''}>失败 {parseQ.data?.counts.failed ?? 0}</span>
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void clearFinished()}
                  disabled={!canClearList}
                  loading={clearing === 'current'}
                  title="移除已就绪、失败和已取消的解析结果，不会删除资料库档案"
                >
                  {clearing !== 'current' ? <Trash2 size={13} aria-hidden="true" /> : null}
                  清理列表
                </Button>
              </div>
              <div className="p-3 sm:p-4">
                {parseQ.isPending ? (
                  <ParseSkeleton rows={2} />
                ) : parseQ.isError ? (
                  <ErrorState
                    compact
                    message={errorMessage(parseQ.error)}
                    onRetry={() => void parseQ.refetch()}
                  />
                ) : parseItems.length === 0 ? (
                  <EmptyState
                    icon={<Link2 size={22} aria-hidden="true" />}
                    title="还没有解析任务"
                    description="把链接粘贴到上方输入框，解析结果会出现在这里。你可以一次添加很多条，剩下的交给队列。"
                    action={
                      <Button
                        variant="soft"
                        size="sm"
                        onClick={() => document.getElementById('downloads-composer')?.focus()}
                      >
                        粘贴第一条链接
                      </Button>
                    }
                  />
                ) : (
                  <div className="space-y-2.5">
                    {parseItems.map((item) => (
                      <ParseCard
                        key={item.id}
                        item={item}
                        now={now}
                        retries={system.parseRetries}
                        formatKey={formatChoices[item.id] ?? item.info?.formats[0]?.key ?? 'best-mp4'}
                        onFormatChange={(key) =>
                          setFormatChoices((current) => ({ ...current, [item.id]: key }))
                        }
                        downloadDir={debouncedDir}
                        dirError={dirError}
                        onDownload={() => handleStartClick(item)}
                        onCancel={() => void runParseAction(item.id, 'cancel')}
                        onRetry={() => void runParseAction(item.id, 'retry')}
                        onRemove={() => void runParseAction(item.id, 'remove')}
                        busyStarting={pendingStartId === item.id}
                        pendingAction={pendingParseActions[item.id] ?? null}
                      />
                    ))}
                  </div>
                )}
              </div>
            </Card>

            <Card className="min-w-0 overflow-hidden xl:self-start">
              <div className="flex items-start gap-3 border-b border-border px-4 py-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                  <Download size={15} aria-hidden="true" />
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">下载队列</h2>
                    {jobs.length > 0 ? <Badge variant="accent">{jobs.length} 个任务</Badge> : null}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                    {jobs.length > 0
                      ? `最多同时处理 ${maxConcurrent} 个任务，其余任务会自动排队。`
                      : '任务进度、速度与剩余时间都会在这里实时更新。'}
                  </p>
                </div>
              </div>
              <div className="p-3 sm:p-4">
                {jobs.length > 0 && <div className="mb-3 flex flex-wrap items-center gap-1.5">
                  {pausable.length > 0 && <Button size="sm" disabled={controlling} onClick={() => void controlJobs(pausable,'pause')}>全部暂停</Button>}
                  {resumable.length > 0 && <Button size="sm" disabled={controlling} onClick={() => void controlJobs(resumable,'resume')}>全部继续</Button>}
                  {checkpoints.length > 0 && checkpoints.length < resumable.length && <Button size="sm" variant="ghost" disabled={controlling} onClick={() => void controlJobs(checkpoints,'resume')}>仅继续有断点的任务</Button>}
                  {resumable.length > 0 && <span className="ml-1 text-[11px] text-muted-foreground">{resumable.length} 个待继续 · 已保留 {formatBytes(resumable.reduce((sum,job) => sum + job.downloadedBytes,0))}</span>}
                </div>}
                {downloadsQ.isPending ? (
                  <QueueSkeleton rows={2} />
                ) : downloadsQ.isError ? (
                  <ErrorState
                    compact
                    message={errorMessage(downloadsQ.error)}
                    onRetry={() => void downloadsQ.refetch()}
                  />
                ) : jobs.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Download size={22} aria-hidden="true" />}
                    title="下载队列是空的"
                    description="从解析结果里挑一条，选好格式点击下载，它就会出现在这里。"
                  />
                ) : (
                  <div className="space-y-2.5">
                    {jobs.map((job) => (
                      <JobCard
                        key={job.id}
                        job={job}
                        position={queuedPositions.get(job.id) ?? null}
                        now={now}
                        onControl={action => void controlJobs([job],action)}
                        canceling={controlling || pendingCancelId === job.id}
                        onCancel={() => void cancelJob(job)}
                      />
                    ))}
                  </div>
                )}
              </div>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="history">
          <HistoryPanel
            parse={parseHistoryState}
            downloads={downloadHistoryState}
            clearing={clearing === 'parse' || clearing === 'downloads' ? clearing : null}
            pendingHistoryAction={pendingHistoryAction}
            pendingRetryId={pendingRetryId}
            onClearParse={() => void clearParseHistory()}
            onClearDownloads={() => void clearDownloadHistory()}
            onRemoveParse={(id) => void removeParseHistory(id)}
            onRemoveDownload={(id) => void removeDownloadHistory(id)}
            onRetryFailed={() => void retryFailed()}
            onRetryDownload={handleRetryClick}
            onOpenFile={openFile}
            onOpenDir={openDir}
            onGoCurrent={() => setTab('current')}
          />
        </TabsContent>
      </Tabs>

      <DuplicateDialog
        open={Boolean(dup)}
        onOpenChange={(open) => {
          if (!open && !dupBusy) setDup(null);
        }}
        report={dup?.report ?? null}
        targetDir={dup?.dir}
        busy={dupBusy}
        key={dup?.report.token}
        actionLabel={dup?.kind === 'retry' ? '保留原件并重试' : '保留原件并下载'}
        canRefresh={system.permissions?.write !== false && system.permissions?.downloads !== false}
        canReplace={system.permissions?.write !== false && system.permissions?.delete !== false && system.permissions?.downloads !== false}
        onFileAction={(action, path) => void handleDuplicateFile(action, path)}
        onConfirm={confirmDuplicate}
      />
    </div>
  );
}
