import type { KeyboardEvent, RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Clapperboard, FolderOpen, LoaderCircle, Play, Search, Settings2, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import type { VideoShelfTab } from './VideoShelfUtils.ts';

const TABS: Array<{ id: VideoShelfTab; label: string }> = [
  { id: 'home', label: '首页' },
  { id: 'all', label: '全部视频' },
  { id: 'favorites', label: '收藏' },
  { id: 'history', label: '历史' },
];

const LOCAL_VIDEO_ACCEPT =
  'video/*,.mp4,.m4v,.mov,.mkv,.webm,.avi,.flv,.wmv,.ts,.m2ts,.mpg,.mpeg,.3gp,.ogv';

interface VideoShelfToolbarProps {
  tab: VideoShelfTab;
  searchInput: string;
  searchBusy: boolean;
  dragging: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onSearchChange: (value: string) => void;
  onClearSearch: (focus: boolean) => void;
  onSelectTab: (tab: VideoShelfTab) => void;
  onPickLocalVideos: () => void;
  onLocalFilesSelected: (files: File[]) => void;
  showSourceSettings: boolean;
  showOnline?: boolean;
  searchPlaceholder?: string;
}

export function VideoShelfToolbar({
  tab,
  searchInput,
  searchBusy,
  dragging,
  searchInputRef,
  fileInputRef,
  onSearchChange,
  onClearSearch,
  onSelectTab,
  onPickLocalVideos,
  onLocalFilesSelected,
  showSourceSettings,
  showOnline,
  searchPlaceholder = '搜索标题或路径',
}: VideoShelfToolbarProps) {
  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (searchInput) onClearSearch(false);
    event.currentTarget.blur();
  };

  return (
    <>
      {dragging ? (
        <div className="video-shelf-drop" role="status">
          <span className="video-shelf-drop__icon">
            <Play size={24} fill="currentColor" aria-hidden="true" />
          </span>
          <strong>松开即可播放本地视频</strong>
          <span>仅从本机打开，不会上传</span>
        </div>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={LOCAL_VIDEO_ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        className="video-shelf-file-input"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length > 0) onLocalFilesSelected(files);
        }}
      />

      <header className="video-shelf-toolbar">
        <h1>视频</h1>
        <div className="video-shelf-search">
          {searchBusy ? (
            <LoaderCircle
              size={15}
              className="video-shelf-search__icon animate-spin"
              aria-hidden="true"
            />
          ) : (
            <Search size={15} className="video-shelf-search__icon" aria-hidden="true" />
          )}
          <Input
            ref={searchInputRef}
            type="search"
            value={searchInput}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder={searchPlaceholder}
            aria-label="搜索视频"
            aria-keyshortcuts="/"
            maxLength={120}
            autoComplete="off"
            spellCheck={false}
            className="video-shelf-search__input"
          />
          {searchInput ? (
            <button
              type="button"
              className="video-shelf-search__clear"
              onClick={() => onClearSearch(true)}
              aria-label="清空搜索"
              title="清空搜索"
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <Button variant="secondary" asChild className="video-shelf-browse-button">
          <Link to="/" aria-label="浏览文件夹">
            <FolderOpen size={15} aria-hidden="true" />
            浏览文件夹
          </Link>
        </Button>
        {showSourceSettings ? (
          <Button variant="secondary" asChild className="video-shelf-source-button">
            <Link to="/settings#media-sources" aria-label="媒体来源设置">
              <Settings2 size={15} aria-hidden="true" />
              媒体来源
            </Link>
          </Button>
        ) : null}
        <Button
          className="video-shelf-open-button"
          onClick={onPickLocalVideos}
          aria-label="打开本机视频（不会上传）"
          title="选择本机视频，仅在当前窗口播放，不会上传"
        >
          <Play size={15} fill="currentColor" aria-hidden="true" />
          打开视频
        </Button>
      </header>

      <nav className="video-shelf-tabs" aria-label="视频导航">
        {showOnline && <Link to="/videos/online" className="video-shelf-tab inline-flex items-center gap-1.5" aria-label="在线影视">
          <Clapperboard size={15} aria-hidden />在线影视
        </Link>}
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            className="video-shelf-tab"
            aria-current={tab === item.id ? 'page' : undefined}
            onClick={() => onSelectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>
    </>
  );
}
