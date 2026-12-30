import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import type { VideoItem } from './model.ts';
import {
  MAX_LOCAL_VIDEO_FILES,
  backgroundForVideoOpen,
  buildVideoWatchState,
  filterLocalVideoFiles,
  registerLocalVideoFiles,
  releaseLocalVideos,
  watchLocalUrl,
  watchPathUrl,
  type OpenVideoOptions,
  type WatchLocationState,
} from './navigationState.ts';

export {
  getLocalVideos,
  releaseLocalVideos,
  isVideoPath,
  titleFromVideoPath,
  videoItemFromFileEntry,
  watchLocalUrl,
  watchPathUrl,
} from './navigationState.ts';

export type { OpenVideoOptions, WatchLocationState };

export type OpenVideo = (item: VideoItem, options?: OpenVideoOptions) => void;
export type OpenLocalVideos = (files: File[]) => void;

const noopOpenVideo: OpenVideo = () => {};
const noopOpenLocalVideos: OpenLocalVideos = () => {};

function useOpenVideoEnabled(): OpenVideo {
  const navigate = useNavigate();
  const location = useLocation();
  return useCallback(
    (item: VideoItem, options: OpenVideoOptions = {}) => {
      if (!item?.path) return;
      const state = buildVideoWatchState(location, item, options);
      const url = watchPathUrl(item.path);
      navigate(url, {
        replace: location.pathname === '/watch',
        state,
      });
    },
    [location, navigate],
  );
}

function useOpenLocalVideosEnabled(): OpenLocalVideos {
  const navigate = useNavigate();
  const location = useLocation();
  const ownedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const owned = ownedRef.current;
    return () => {
      if (owned.size === 0) return;
      if (typeof window !== 'undefined' && window.location.pathname === '/watch') return;
      for (const localId of owned) releaseLocalVideos(localId);
      owned.clear();
    };
  }, []);

  return useCallback(
    (files: File[]) => {
      const selected = filterLocalVideoFiles(files);
      if (selected.files.length === 0) {
        toast.warning('没有可播放的本地视频文件');
        return;
      }
      if (selected.truncated) {
        toast.info(`一次最多播放 ${MAX_LOCAL_VIDEO_FILES} 个本地视频，已选择前 ${MAX_LOCAL_VIDEO_FILES} 个`);
      }
      const localId = registerLocalVideoFiles(selected.files);
      if (!localId) return;
      ownedRef.current.add(localId);
      const background = backgroundForVideoOpen(location);
      const state: WatchLocationState = { localId, fromStart: true };
      if (background) state.background = background;
      navigate(watchLocalUrl(0), {
        replace: location.pathname === '/watch',
        state,
      });
    },
    [location, navigate],
  );
}

function useNoopOpenVideo(): OpenVideo {
  return noopOpenVideo;
}

function useNoopOpenLocalVideos(): OpenLocalVideos {
  return noopOpenLocalVideos;
}

export const useOpenVideo = __VIDEOS__ ? useOpenVideoEnabled : useNoopOpenVideo;
export const useOpenLocalVideos = __VIDEOS__
  ? useOpenLocalVideosEnabled
  : useNoopOpenLocalVideos;
