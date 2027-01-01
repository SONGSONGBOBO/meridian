import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import {
  Film,
  Image as ImageIcon,
  LoaderCircle,
  Upload,
  X,
} from 'lucide-react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import type { Project } from '../types';
import { ImageImportPane } from './ImageImportPane';
import { VideoImportPane } from './VideoImportPane';
import {
  MAX_PROJECT_IMAGES,
  isImageFile,
  isVideoFile,
} from './import-types';
import { useImageImport } from './useImageImport';
import { useVideoImport } from './useVideoImport';

interface ImportDialogProps {
  project: Project;
  initialFiles?: File[];
  initialTab?: 'images' | 'videos';
  onProject: (project: Project) => void;
  onImported?: (firstImageId: string) => void;
  onClose: () => void;
}

export function ImportDialog({
  project,
  initialFiles,
  initialTab,
  onProject,
  onImported,
  onClose,
}: ImportDialogProps) {
  const [tab, setTab] = useState<'images' | 'videos'>(() => {
    if (initialTab) return initialTab;
    return initialFiles?.length && initialFiles.every(isVideoFile) ? 'videos' : 'images';
  });
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<'images' | 'videos' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const urlsRef = useRef(new Set<string>());
  const latestProjectRef = useRef(project);
  const cancelRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const initializedRef = useRef(false);
  const importedFirstRef = useRef(false);

  useEffect(() => {
    latestProjectRef.current = project;
  }, [project]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      for (const url of urlsRef.current) URL.revokeObjectURL(url);
      urlsRef.current.clear();
    };
  }, []);

  function createPreview(file: File): string {
    const url = URL.createObjectURL(file);
    urlsRef.current.add(url);
    return url;
  }

  function revokePreview(url: string) {
    if (!url || !urlsRef.current.has(url)) return;
    URL.revokeObjectURL(url);
    urlsRef.current.delete(url);
  }

  function notifyImported(imageId: string) {
    if (importedFirstRef.current) return;
    importedFirstRef.current = true;
    onImported?.(imageId);
  }

  const imageImport = useImageImport({
    projectRef: latestProjectRef,
    onProject,
    onImported: notifyImported,
    createPreview,
    revokePreview,
    setBusy,
    setNotice,
    cancelRef,
    abortRef,
  });
  const videoImport = useVideoImport({
    projectRef: latestProjectRef,
    onProject,
    onImported: notifyImported,
    createPreview,
    revokePreview,
    setBusy,
    setNotice,
    cancelRef,
    abortRef,
  });

  function addFiles(files: File[]) {
    const images = files.filter(isImageFile);
    const videos = files.filter(isVideoFile);
    const unsupported = files.length - images.length - videos.length;
    if (images.length) imageImport.addImages(images);
    if (videos.length) videoImport.addVideos(videos);
    if (images.length && videos.length) {
      setTab(images.length >= videos.length ? 'images' : 'videos');
      setNotice('图片与视频已分别加入对应列表。');
    } else if (videos.length) {
      setTab('videos');
    } else if (images.length) {
      setTab('images');
    }
    if (unsupported > 0) {
      setNotice(`已忽略 ${unsupported} 个不支持的文件；请选择图片或视频。`);
    }
  }

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;
    if (initialFiles?.length) addFiles(initialFiles);
  }, [initialFiles]);

  function cancelWork() {
    cancelRef.current = true;
    abortRef.current?.abort();
    setNotice('正在停止；若当前帧正在上传，会等待该帧完成以保持项目版本一致。');
  }

  function closeDialog() {
    if (!busy) onClose();
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    if (event.dataTransfer.files.length) addFiles(Array.from(event.dataTransfer.files));
  }

  const remaining = Math.max(0, MAX_PROJECT_IMAGES - latestProjectRef.current.images.length);
  const pendingImages = imageImport.imageItems.filter(
    (item) => item.file && (item.status === 'queued' || item.status === 'error'),
  ).length;
  const pendingVideos = videoImport.videoItems.filter(
    (item) => item.status === 'queued' || item.status === 'error',
  ).length;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeDialog();
      }}
    >
      <DialogContent
        size="xl"
        showClose={false}
        className="vision-import-dialog"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader className="vision-import-header">
          <div>
            <DialogTitle>导入本机素材</DialogTitle>
            <DialogDescription>
              图片会规范化为 JPEG 或 PNG；视频按所选间隔串行抽帧，并跳过近似重复画面。
            </DialogDescription>
          </div>
          <button
            type="button"
            className="vision-dialog-close"
            aria-label="关闭导入"
            disabled={Boolean(busy)}
            onClick={closeDialog}
          >
            <X size={17} />
          </button>
        </DialogHeader>

        <DialogBody className="vision-import-body">
          <div className="vision-import-topline">
            <div className="vision-import-tabs" role="tablist" aria-label="导入类型">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'images'}
                disabled={Boolean(busy)}
                onClick={() => setTab('images')}
              >
                <ImageIcon size={15} aria-hidden="true" />
                图片
                <span>{imageImport.imageItems.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'videos'}
                disabled={Boolean(busy)}
                onClick={() => setTab('videos')}
              >
                <Film size={15} aria-hidden="true" />
                视频抽帧
                <span>{videoImport.videoItems.length}</span>
              </button>
            </div>
            <span className="vision-capacity">
              项目 {latestProjectRef.current.images.length} / {MAX_PROJECT_IMAGES}
              <strong>剩余 {remaining}</strong>
            </span>
          </div>

          {notice && (
            <p className="vision-import-notice" role="status">
              {notice}
            </p>
          )}

          <div
            className={`vision-dropzone${dragging ? ' is-dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
            }}
            onDrop={onDrop}
          >
            <Upload size={22} aria-hidden="true" />
            <div>
              <strong>拖入本机图片或视频</strong>
              <span>所有处理均在本机完成，不上传外部服务。</span>
            </div>
            <div className="vision-dropzone-actions">
              <button
                type="button"
                className="vision-secondary-button"
                disabled={Boolean(busy)}
                onClick={() => imageInputRef.current?.click()}
              >
                选择图片
              </button>
              <button
                type="button"
                className="vision-secondary-button"
                disabled={Boolean(busy)}
                onClick={() => videoInputRef.current?.click()}
              >
                选择视频
              </button>
            </div>
            <input
              ref={imageInputRef}
              type="file"
              hidden
              multiple
              accept="image/*,.jpg,.jpeg,.png,.webp,.gif,.bmp,.avif"
              onChange={(event) => {
                if (event.target.files?.length) addFiles(Array.from(event.target.files));
                event.target.value = '';
              }}
            />
            <input
              ref={videoInputRef}
              type="file"
              hidden
              multiple
              accept="video/*,.mp4,.webm,.mov,.m4v,.mkv"
              onChange={(event) => {
                if (event.target.files?.length) addFiles(Array.from(event.target.files));
                event.target.value = '';
              }}
            />
          </div>

          {tab === 'images' ? (
            <ImageImportPane
              items={imageImport.imageItems}
              progress={imageImport.imageProgress}
              busy={Boolean(busy)}
              onRemove={imageImport.removeImage}
            />
          ) : (
            <VideoImportPane
              items={videoImport.videoItems}
              activeVideoId={videoImport.activeVideoId}
              progress={videoImport.videoProgress}
              busy={Boolean(busy)}
              intervalSeconds={videoImport.intervalSeconds}
              maxFrames={videoImport.maxFrames}
              dedupePercent={videoImport.dedupePercent}
              onActiveVideo={videoImport.setActiveVideoId}
              onIntervalChange={videoImport.setIntervalSeconds}
              onMaxFramesChange={videoImport.setMaxFrames}
              onDedupePercentChange={videoImport.setDedupePercent}
              onDuration={(id, duration) => videoImport.patchVideo(id, { duration })}
              onRemove={videoImport.removeVideo}
            />
          )}
        </DialogBody>

        <DialogFooter className="vision-import-footer">
          <div className="vision-import-footer-info">
            {busy ? (
              <span role="status">
                <LoaderCircle size={14} className="vision-spin" aria-hidden="true" />
                处理中，请保持此窗口打开
              </span>
            ) : (
              <span>图片按 JPEG/PNG 规范化，单张上限 8 MiB</span>
            )}
          </div>
          <div className="vision-import-footer-actions">
            {busy ? (
              <button type="button" className="vision-danger-button" onClick={cancelWork}>
                停止导入
              </button>
            ) : (
              <>
                <button type="button" className="vision-secondary-button" onClick={closeDialog}>
                  {pendingImages + pendingVideos === 0 ? '完成' : '取消'}
                </button>
                {tab === 'images' ? (
                  <button
                    type="button"
                    className="vision-primary-button"
                    disabled={pendingImages === 0 || remaining === 0}
                    onClick={() => void imageImport.importImages()}
                  >
                    <Upload size={15} />
                    规范化并导入 ({pendingImages})
                  </button>
                ) : (
                  <button
                    type="button"
                    className="vision-primary-button"
                    disabled={pendingVideos === 0 || remaining === 0}
                    onClick={() => void videoImport.importVideos()}
                  >
                    <Film size={15} />
                    抽取并导入 ({pendingVideos})
                  </button>
                )}
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
