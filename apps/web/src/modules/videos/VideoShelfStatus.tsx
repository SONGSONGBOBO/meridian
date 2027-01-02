import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  FolderOpen,
  History,
  LoaderCircle,
  Play,
  Search,
  Settings2,
  Star,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { ErrorState } from '../../components/ui/error-state';
import { Progress } from '../../components/ui/progress';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { ApiError, errorMessage } from '../../lib/api';
import type { LibraryScanProgress } from '../../lib/types';
import { emptyLibraryDescription, scanPercent } from './VideoShelfUtils.ts';

export function VideoShelfScanStrip({ scan }: { scan: LibraryScanProgress }) {
  const percent = scanPercent(scan);
  return (
    <div className="video-shelf-scan" role="status">
      <div className="video-shelf-scan__text">
        <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
        <span>
          正在更新视频库
          {percent !== null ? ` · ${percent}%` : ''}
        </span>
      </div>
      <Progress
        className="h-1"
        value={percent}
        indeterminate={percent === null}
        indicatorClassName="animate-library-scan motion-reduce:animate-none"
        aria-label="视频目录扫描进度"
      />
    </div>
  );
}

export function VideoShelfFirstScan({ scan }: { scan?: LibraryScanProgress }) {
  const percent = scanPercent(scan);
  return (
    <div className="video-shelf-state video-shelf-state--scan" role="status">
      <span className="video-shelf-state__icon">
        <LoaderCircle size={22} className="animate-spin" aria-hidden="true" />
      </span>
      <h2>正在扫描视频目录</h2>
      <p>首次扫描可能需要一点时间，新发现的视频会自动显示在这里。</p>
      <Progress
        className="mt-3 h-1.5 w-full max-w-xs"
        value={percent}
        indeterminate={percent === null}
        indicatorClassName="animate-library-scan motion-reduce:animate-none"
        aria-label="视频目录扫描进度"
      />
      {scan?.totalFiles ? (
        <span className="video-shelf-state__meta tabular-nums">
          已处理 {scan.indexed} / {scan.totalFiles} 个文件
        </span>
      ) : scan?.indexed ? (
        <span className="video-shelf-state__meta tabular-nums">已处理 {scan.indexed} 个文件</span>
      ) : null}
    </div>
  );
}

export function VideoShelfNotices({
  scan,
  truncated,
}: {
  scan?: LibraryScanProgress;
  truncated: boolean;
}) {
  return (
    <>
      {scan?.error ? (
        <div className="video-shelf-notice video-shelf-notice--danger" role="alert">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>目录扫描未完成：{scan.error}</span>
        </div>
      ) : null}
      {truncated && !scan?.running ? (
        <div className="video-shelf-notice" role="status">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>部分目录或结果可能未完整显示。</span>
        </div>
      ) : null}
    </>
  );
}

export function VideoShelfSectionHeader({
  title,
  actions,
}: {
  title: string;
  actions?: ReactNode;
}) {
  return (
    <div className="video-shelf-section__head">
      <h2>{title}</h2>
      {actions ? <div className="video-shelf-section__actions">{actions}</div> : null}
    </div>
  );
}

export function VideoShelfPagination({
  page,
  pages,
  prevDisabled,
  nextDisabled,
  onPrev,
  onNext,
}: {
  page: number;
  pages?: number;
  prevDisabled: boolean;
  nextDisabled: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <nav className="video-shelf-pagination" aria-label="视频分页">
      <Button
        variant="secondary"
        size="sm"
        onClick={onPrev}
        disabled={prevDisabled}
        aria-label="上一页"
      >
        <ChevronLeft size={14} aria-hidden="true" />
        上一页
      </Button>
      <span className="tabular-nums" aria-current="page">
        第 {page + 1}
        {pages ? ` / ${pages}` : ''} 页
      </span>
      <Button
        variant="secondary"
        size="sm"
        onClick={onNext}
        disabled={nextDisabled}
        aria-label="下一页"
      >
        下一页
        <ChevronRight size={14} aria-hidden="true" />
      </Button>
    </nav>
  );
}

export function VideoShelfEmptyLibrary({
  onOpenLocal,
  showSourceSettings,
}: {
  onOpenLocal: () => void;
  showSourceSettings: boolean;
}) {
  return (
    <div className="video-shelf-state">
      <EmptyState
        icon={<Film size={22} aria-hidden="true" />}
        title="这里还没有视频"
        description={emptyLibraryDescription(showSourceSettings)}
        action={
          <div className="video-shelf-state__actions">
            <Button className="video-shelf-open-button" onClick={onOpenLocal}>
              <Play size={15} fill="currentColor" aria-hidden="true" />
              打开视频
            </Button>
            {showSourceSettings ? (
              <Button variant="secondary" asChild>
                <Link to="/settings#media-sources">
                  <Settings2 size={15} aria-hidden="true" />
                  媒体来源
                </Link>
              </Button>
            ) : null}
            <Button variant="secondary" asChild>
              <Link to="/">
                <FolderOpen size={15} aria-hidden="true" />
                浏览文件夹
              </Link>
            </Button>
          </div>
        }
      />
      <p className="video-shelf-state__hint">也可以把本机视频直接拖到这里播放</p>
    </div>
  );
}

export function VideoShelfCollectionEmpty({
  kind,
  onBrowseAll,
}: {
  kind: 'favorites' | 'history';
  onBrowseAll: () => void;
}) {
  const favorites = kind === 'favorites';
  return (
    <div className="video-shelf-state">
      <EmptyState
        icon={
          favorites ? (
            <Star size={22} aria-hidden="true" />
          ) : (
            <History size={22} aria-hidden="true" />
          )
        }
        title={favorites ? '还没有收藏的视频' : '还没有观看记录'}
        description={
          favorites
            ? '点击视频卡片上的星标，喜欢的影片会保存在这里。'
            : '播放过的视频和观看进度会保留在这里。'
        }
        action={
          <Button variant="secondary" size="sm" onClick={onBrowseAll}>
            浏览全部视频
          </Button>
        }
      />
    </div>
  );
}

export function VideoShelfSearchEmpty({
  kind,
  query,
  onClear,
}: {
  kind: 'all' | 'favorites' | 'history';
  query: string;
  onClear: () => void;
}) {
  const label = kind === 'favorites' ? '收藏' : kind === 'history' ? '历史记录' : '视频';
  return (
    <div className="video-shelf-state">
      <EmptyState
        icon={<Search size={22} aria-hidden="true" />}
        title="没有找到匹配的视频"
        description={`没有${label}包含“${query}”。`}
        action={
          <Button variant="secondary" size="sm" onClick={onClear}>
            清除搜索
          </Button>
        }
      />
    </div>
  );
}

export function VideoShelfPageEmpty({ onPrev }: { onPrev: () => void }) {
  return (
    <div className="video-shelf-state">
      <EmptyState
        icon={<Film size={22} aria-hidden="true" />}
        title="这一页没有视频"
        description="返回上一页继续浏览。"
        action={
          <Button variant="secondary" size="sm" onClick={onPrev}>
            上一页
          </Button>
        }
      />
    </div>
  );
}

export function VideoShelfLoadError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  let title = '视频暂时无法加载';
  let message = errorMessage(error);
  if (error instanceof ApiError && error.status === 401) {
    title = '需要重新授权';
    message = '连接授权已失效，请重新登录或确认设备授权后重试。';
  } else if (error instanceof ApiError && error.status === 403) {
    title = '未获视频访问权限';
    message = '当前设备暂时无法访问视频目录，请向主机确认授权后重试。';
  }
  return (
    <div className="video-shelf-state video-shelf-state--error">
      <ErrorState title={title} message={message} onRetry={onRetry} />
    </div>
  );
}

export function VideoShelfClearDialog({
  open,
  profile,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  profile?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>清除观看历史？</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {profile ? '将清除「' + profile + '」所有已同步设备上的观看记录和续播进度，保留收藏。'
              : '观看记录和续播进度会被清空，收藏的视频会保留。'}
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            <Trash2 size={14} aria-hidden="true" />
            清除历史
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
