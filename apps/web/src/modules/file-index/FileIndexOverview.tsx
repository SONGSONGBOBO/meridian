import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.ts';
import { Progress } from '../../components/ui/progress';
import { StatusPill } from '../../components/ui/status-pill';
import type { FileIndexStatus, SystemInfo } from '../../lib/types.ts';
import { formatBytes, formatDateTime } from '../../lib/utils.ts';
import {
  describeFileIndexLocation,
  fileIndexStatusBadge,
} from './model.ts';

function countLabel(value: number): string {
  return Number.isFinite(value) ? Math.max(0, value).toLocaleString('zh-CN') : '—';
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 bg-card px-3 py-2.5 sm:px-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate text-lg font-semibold tabular-nums tracking-tight text-foreground sm:text-xl">
        {value}
      </dd>
    </div>
  );
}

export function FileIndexOverview({
  status,
  system,
}: {
  status: FileIndexStatus;
  system: SystemInfo;
}) {
  const [coverCacheRequested, setCoverCacheRequested] = useState(false);
  const coverCacheQ = useQuery({
    queryKey: ['file-index', 'cover-cache', system.workspaceId],
    queryFn: ({ signal }) => api.fileIndex.coverCache(signal),
    enabled: coverCacheRequested,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: false,
  });

  if (!status.ready && !status.running) return null;

  const badge = fileIndexStatusBadge(status);
  const location = describeFileIndexLocation(status.path, system);
  const hasMetrics =
    status.ready ||
    status.files > 0 ||
    status.directories > 0 ||
    status.memoryBytes > 0 ||
    status.diskBytes > 0;
  const loadCoverCache = () => {
    if (!coverCacheRequested) {
      setCoverCacheRequested(true);
      return;
    }
    void coverCacheQ.refetch();
  };

  return (
    <section
      aria-label="文件索引状态"
      className="overflow-hidden rounded-lg border border-border bg-card"
    >
      <div className="space-y-2 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={badge.tone} dot>
              {badge.label}
            </StatusPill>
            {status.running ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                已访问 {countLabel(status.visited)} 条
              </span>
            ) : null}
          </div>
        </div>

        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-foreground">{location.label}</p>
          <code
            className="mt-0.5 block break-all font-mono text-xs text-muted-foreground"
            title={location.detail}
          >
            {location.detail || system.shareRoot}
          </code>
        </div>

        {status.running ? (
          <div className="space-y-1.5" role="status">
            <Progress
              value={null}
              indeterminate
              aria-label="文件索引进度"
              indicatorClassName={status.paused ? 'animate-none opacity-50' : undefined}
            />
            <p className="text-xs text-muted-foreground">
              当前可查：{countLabel(status.files)} 个文件，{countLabel(status.directories)} 个文件夹。
            </p>
          </div>
        ) : null}

        {status.error ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger"
          >
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{status.error}</span>
          </div>
        ) : null}
      </div>

      {hasMetrics ? (
        <dl className="grid grid-cols-2 gap-px border-t border-border bg-border sm:grid-cols-4">
          <Metric label="文件" value={countLabel(status.files)} />
          <Metric label="文件夹" value={countLabel(status.directories)} />
          <Metric label="内存占用" value={formatBytes(status.memoryBytes)} />
          <Metric label="磁盘快照" value={formatBytes(status.diskBytes)} />
        </dl>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-3 py-2 text-xs text-muted-foreground sm:px-4">
        {status.builtAt ? <span>最近建立：{formatDateTime(status.builtAt)}</span> : null}
        {status.skipped > 0 ? <span>已跳过 {countLabel(status.skipped)} 项</span> : null}
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 sm:ml-auto">
          {coverCacheRequested && coverCacheQ.data ? (
            <span>
              封面缓存：{formatBytes(coverCacheQ.data.bytes)} ·{' '}
              {countLabel(coverCacheQ.data.files)} 个文件
            </span>
          ) : null}
          {coverCacheRequested && coverCacheQ.isError ? (
            <span className="text-danger" role="alert" title={errorMessage(coverCacheQ.error)}>
              封面缓存统计失败
            </span>
          ) : null}
          <button
            type="button"
            disabled={coverCacheQ.isFetching}
            onClick={loadCoverCache}
            title={
              coverCacheQ.data
                ? '再次点击刷新封面缓存统计'
                : '统计此服务所有工作区共用的封面缓存'
            }
            className="rounded-sm text-xs font-medium text-muted-foreground underline-offset-4 outline-none transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-60"
          >
            {coverCacheQ.isFetching ? '统计中…' : '统计封面缓存'}
          </button>
        </span>
      </div>
    </section>
  );
}
