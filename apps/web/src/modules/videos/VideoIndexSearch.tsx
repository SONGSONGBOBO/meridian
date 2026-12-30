import type { ComponentProps } from 'react';
import { Link } from 'react-router-dom';
import { Database, Film, Search } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { ErrorState } from '../../components/ui/error-state';
import { SearchResultSummary } from '../file-search/SearchResultSummary';
import { errorMessage } from '../../lib/api';
import type { SearchResponse, SystemInfo } from '../../lib/types';
import type { VideoItem, WatchRecord } from './model';
import { VideoShelfCard, VideoShelfSkeleton } from './VideoShelfCard';

type CardHandlers = Omit<ComponentProps<typeof VideoShelfCard>, 'item' | 'record'>;

export function VideoIndexModeSwitch({
  active,
  onChange,
}: {
  active: boolean;
  onChange: (active: boolean) => void;
}) {
  const buttonClass = (selected: boolean) =>
    selected
      ? 'h-8 rounded-sm bg-card px-2.5 text-xs font-medium text-foreground shadow-xs'
      : 'h-8 rounded-sm px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground';

  return (
    <div className="mt-2 flex min-w-0 items-center gap-2">
      <span className="shrink-0 text-xs font-medium text-muted-foreground">范围</span>
      <div
        className="inline-flex shrink-0 rounded-md bg-muted p-0.5"
        role="group"
        aria-label="视频搜索范围"
      >
        <button
          type="button"
          aria-pressed={!active}
          className={buttonClass(!active)}
          onClick={() => onChange(false)}
        >
          媒体资料库
        </button>
        <button
          type="button"
          aria-pressed={active}
          className={buttonClass(active)}
          onClick={() => onChange(true)}
        >
          文件索引
        </button>
      </div>
      <span className="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline">
        {active ? '仅本机 · 不改媒体来源' : '媒体来源与档案'}
      </span>
    </div>
  );
}

export function VideoIndexSearchBody({
  query,
  response,
  items,
  loading,
  error,
  system,
  recordByPath,
  cardHandlers,
  onRetry,
  onClearSearch,
  onExit,
}: {
  query: string;
  response?: SearchResponse;
  items: VideoItem[];
  loading: boolean;
  error: unknown;
  system: SystemInfo;
  recordByPath: Map<string, WatchRecord>;
  cardHandlers: CardHandlers;
  onRetry: () => void;
  onClearSearch: () => void;
  onExit: () => void;
}) {
  if (loading) return <VideoShelfSkeleton count={8} />;

  if (error) {
    return (
      <div className="video-shelf-state video-shelf-state--error">
        <ErrorState
          title="无法搜索文件索引"
          message={errorMessage(error)}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (!response) return null;

  const unavailable = response.engine === 'none';
  const summary = (
    <SearchResultSummary
      response={response}
      requestedEngine="index"
      configuredEngine="index"
      global
      system={system}
    />
  );

  if (unavailable) {
    return (
      <>
        {summary}
        <div className="video-shelf-state">
          <EmptyState
            icon={<Database size={22} aria-hidden="true" />}
            title="还没有可用的文件索引"
            description="在“搜索与索引”中手动建立文件索引后，就能按文件名查找视频。"
            action={
              <div className="video-shelf-state__actions">
                <Button asChild>
                  <Link to="/settings#file-index">前往建立索引</Link>
                </Button>
                <Button variant="secondary" onClick={onExit}>
                  返回媒体资料库
                </Button>
              </div>
            }
          />
        </div>
      </>
    );
  }

  if (response.items.length === 0) {
    return (
      <>
        {summary}
        <div className="video-shelf-state">
          <EmptyState
            icon={query ? <Search size={22} aria-hidden="true" /> : <Film size={22} aria-hidden="true" />}
            title={query ? '没有找到匹配的索引视频' : '索引里还没有视频'}
            description={
              query
                ? `文件索引中没有包含“${query}”的视频。`
                : '为包含视频的文件夹建立或重建索引后，会显示在这里。'
            }
            action={
              <div className="video-shelf-state__actions">
                {query ? (
                  <Button variant="secondary" size="sm" onClick={onClearSearch}>
                    清除搜索
                  </Button>
                ) : (
                  <Button asChild size="sm">
                    <Link to="/settings#file-index">管理文件索引</Link>
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={onExit}>
                  返回媒体资料库
                </Button>
              </div>
            }
          />
        </div>
      </>
    );
  }

  if (items.length === 0) {
    return (
      <>
        {summary}
        <div className="video-shelf-state">
          <EmptyState
            icon={<Film size={22} aria-hidden="true" />}
            title="索引结果里没有可播放的视频"
            description="非视频、空文件或不安全的路径不会被显示。"
            action={
              <div className="video-shelf-state__actions">
                <Button asChild size="sm">
                  <Link to="/settings#file-index">管理文件索引</Link>
                </Button>
                <Button variant="secondary" size="sm" onClick={onExit}>
                  返回媒体资料库
                </Button>
              </div>
            }
          />
        </div>
      </>
    );
  }

  return (
    <>
      {summary}
      <div className="video-shelf-grid">
        {items.map((item) => (
          <VideoShelfCard
            {...cardHandlers}
            key={item.path}
            item={item}
            record={recordByPath.get(item.path)}
          />
        ))}
      </div>
    </>
  );
}
