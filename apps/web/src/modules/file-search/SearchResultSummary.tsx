import type { ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import type {
  FileSearchEngine,
  SearchResponse,
  SystemInfo,
} from '../../lib/types.ts';
import { StatusPill } from '../../components/ui/status-pill';
import { cn } from '../../lib/utils';
import {
  searchCompactScope,
  searchIncompleteText,
  searchNoticeText,
  type SearchPathContext,
} from './presentation.ts';

interface SearchResultSummaryProps {
  response?: SearchResponse | null;
  requestedEngine?: FileSearchEngine | null;
  configuredEngine?: FileSearchEngine;
  global?: boolean;
  path?: string;
  system?: SearchPathContext | Pick<SystemInfo, 'shareRootName' | 'shareRoot' | 'remoteRoots'>;
  loading?: boolean;
  notice?: string | null;
  hideNotice?: boolean;
  compact?: boolean;
  actions?: ReactNode;
  className?: string;
}

export function SearchResultSummary({
  response,
  requestedEngine,
  configuredEngine,
  global = false,
  path,
  system,
  loading = false,
  notice,
  hideNotice = false,
  compact = false,
  actions,
  className,
}: SearchResultSummaryProps) {
  const engine = response?.engine ?? requestedEngine ?? null;
  const compactScope = searchCompactScope({
    engine,
    global,
    path,
    responsePath: response?.path,
    system,
  });
  const resolvedNotice = searchNoticeText(
    notice ?? response?.notice,
    configuredEngine ?? requestedEngine,
    response?.engine,
  );
  const incomplete = searchIncompleteText(response);
  const unavailable = engine === 'none';
  const sourceTone = unavailable
    ? 'bg-warning'
    : engine === 'index' || engine === 'everything'
      ? 'bg-accent'
      : 'bg-subtle-foreground';

  return (
    <div
      className={cn(
        'min-w-0',
        compact ? 'space-y-1' : 'space-y-1.5',
        className,
      )}
    >
      <div
        className="flex min-w-0 items-center gap-1.5 text-xs leading-5"
        title={compactScope.title}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', sourceTone)} aria-hidden="true" />
        <span
          className={cn(
            'shrink-0 font-medium',
            unavailable ? 'text-warning' : 'text-foreground',
          )}
        >
          {compactScope.source}
        </span>
        {compactScope.scope ? (
          <>
            <span className="shrink-0 text-subtle-foreground">·</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {compactScope.scope}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {loading ? (
          <span className="shrink-0 text-muted-foreground" role="status">
            {requestedEngine === 'everything' ? '正在检查 Everything…' : '搜索中…'}
          </span>
        ) : null}
        {incomplete ? (
          <StatusPill tone="warning" className="shrink-0">
            <span title={incomplete}>结果不完整</span>
          </StatusPill>
        ) : null}
      </div>

      {resolvedNotice && !hideNotice ? (
        <div
          role="alert"
          className={cn(
            'flex flex-col gap-2 rounded-md border px-2.5 py-2 text-xs leading-relaxed',
            unavailable ||
              (configuredEngine === 'everything' && response?.engine !== 'everything')
              ? 'border-warning/30 bg-warning-soft text-warning'
              : 'border-border bg-muted/30 text-muted-foreground',
          )}
        >
          <span className="flex items-start gap-1.5">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{resolvedNotice}</span>
          </span>
        </div>
      ) : null}

      {actions ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-3">{actions}</div>
      ) : null}
    </div>
  );
}
