import { useQuery } from '@tanstack/react-query';
import { api } from '../../../lib/api';
import type { FileEntry, LibraryItem, LibraryLocalFile } from '../../../lib/types';
import { Spinner } from '../../../components/ui/spinner';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '../../../components/ui/dialog';
import { LibraryDetailSheet } from '../library/LibraryDetailSheet';
import { FileDetailSheet } from './FileDetailSheet';

interface FileDetailDrawerProps {
  entry: FileEntry | null;
  onOpenChange: (open: boolean) => void;
  onPreview: (entry: FileEntry) => void;
  onDownload: (entry: FileEntry) => void;
  onCopyLink: (entry: FileEntry) => void;
  onCopyPath: (entry: FileEntry) => void;
  onEditTags?: (entry: FileEntry) => void;
  onReparse: (item: LibraryItem) => void;
  reparsing: boolean;
  onDownloadLibrary: (item: LibraryItem) => void;
  onPlayLocalFile: (file: LibraryLocalFile) => void;
  onOpenLocalDir: (file: LibraryLocalFile) => void;
}

export function FileDetailDrawer({
  entry,
  onOpenChange,
  onPreview,
  onDownload,
  onCopyLink,
  onCopyPath,
  onEditTags,
  onReparse,
  reparsing,
  onDownloadLibrary,
  onPlayLocalFile,
  onOpenLocalDir,
}: FileDetailDrawerProps) {
  const videoId = entry?.video?.videoId;
  const libraryQ = useQuery({
    queryKey: ['library', 'detail', videoId],
    queryFn: () => api.library.get(videoId as number),
    enabled: __LIBRARY__ && Boolean(entry && videoId),
    staleTime: 5_000,
  });

  if (!entry) {
    return (
      <Sheet open={false} onOpenChange={onOpenChange}>
        <span />
      </Sheet>
    );
  }

  if (__LIBRARY__ && videoId) {
    if (libraryQ.data) {
      return (
        <LibraryDetailSheet
          item={libraryQ.data}
          open
          onOpenChange={onOpenChange}
          onReparse={onReparse}
          reparsing={reparsing}
          onDownload={onDownloadLibrary}
          onPlayLocalFile={onPlayLocalFile}
          onOpenLocalDir={onOpenLocalDir}
        />
      );
    }
    if (libraryQ.isPending) {
      return (
        <Sheet open onOpenChange={onOpenChange}>
          <SheetContent side="right" className="sm:w-[460px]" aria-label="正在加载媒体档案详情">
            <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Spinner size={16} />
              正在加载媒体档案详情…
            </div>
            <SheetTitle className="sr-only">媒体档案详情</SheetTitle>
            <SheetDescription className="sr-only">正在读取关联的资料库档案</SheetDescription>
          </SheetContent>
        </Sheet>
      );
    }
  }

  return (
    <FileDetailSheet
      entry={entry}
      open
      onOpenChange={onOpenChange}
      onPreview={onPreview}
      onDownload={onDownload}
      onCopyLink={onCopyLink}
      onCopyPath={onCopyPath}
      onEditTags={onEditTags}
    />
  );
}
