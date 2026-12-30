import { Pause, Play, ScanSearch, Square, TriangleAlert } from 'lucide-react';
import type { LibraryScanProgress } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Progress } from '../../components/ui/progress';
import { scanLabel, scanPercentage } from '../media-vault/library/scanPolicy';
import type { MediaSourceBusyAction } from './actions';
import { PanelSection } from './PanelSection';

export function ScanControls({
  scan,
  paused,
  busy,
  canScan,
  scanDisabledReason,
  onAction,
}: {
  scan: LibraryScanProgress;
  paused: boolean;
  busy: MediaSourceBusyAction;
  canScan: boolean;
  scanDisabledReason?: string;
  onAction: (action: 'scan' | 'pause' | 'resume' | 'cancel') => void;
}) {
  const progress = scanPercentage(scan);
  const text = scan.running
    ? scanLabel(scan)
    : scan.error
      ? '上次扫描未完成'
      : scan.lastResult
        ? scanLabel(scan)
        : '尚未扫描';
  const running = Boolean(scan.running);

  return (
    <PanelSection
      title="扫描"
      description="扫描只由明确操作触发。"
      icon={<ScanSearch size={15} aria-hidden="true" />}
    >
      <div className="space-y-2.5 p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground" role="status">
              {text}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
              <span>已检查 {scan.visited}</span>
              <span>已处理 {scan.indexed}</span>
              <span>媒体 {scan.mediaFiles}</span>
              {scan.totalFiles !== null ? <span>预计 {scan.totalFiles}</span> : null}
            </div>
          </div>
          {progress !== null && (running || scan.lastResult) ? (
            <span className="text-xs font-medium tabular-nums text-accent">{progress}%</span>
          ) : null}
        </div>

        {running || scan.lastResult ? (
          <Progress
            value={progress}
            indeterminate={running && progress === null}
            indicatorClassName={running ? 'animate-library-scan motion-reduce:animate-none' : undefined}
            aria-label="媒体索引扫描进度"
            aria-valuetext={text}
          />
        ) : null}

        {scan.error ? (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger-soft px-2.5 py-2 text-xs leading-relaxed text-danger">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>扫描失败：{scan.error}</span>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          <Button
            variant="secondary"
            size="sm"
            className="min-h-10 w-full sm:min-h-0 sm:w-auto"
            disabled={!canScan || Boolean(busy)}
            loading={busy === 'scan'}
            title={scanDisabledReason}
            onClick={() => onAction('scan')}
          >
            {busy !== 'scan' ? <ScanSearch size={13} aria-hidden="true" /> : null}
            立即扫描
          </Button>
          {paused ? (
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              disabled={Boolean(busy)}
              loading={busy === 'resume'}
              onClick={() => onAction('resume')}
            >
              {busy !== 'resume' ? <Play size={13} aria-hidden="true" /> : null}
              继续扫描
            </Button>
          ) : running ? (
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              disabled={Boolean(busy)}
              loading={busy === 'pause'}
              onClick={() => onAction('pause')}
            >
              {busy !== 'pause' ? <Pause size={13} aria-hidden="true" /> : null}
              暂停扫描
            </Button>
          ) : null}
          {running ? (
            <Button
              variant="secondary"
              size="sm"
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              disabled={Boolean(busy)}
              loading={busy === 'cancel'}
              onClick={() => onAction('cancel')}
            >
              {busy !== 'cancel' ? <Square size={12} aria-hidden="true" /> : null}
              取消扫描
            </Button>
          ) : null}
        </div>
      </div>
    </PanelSection>
  );
}
