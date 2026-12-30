import {
  Download,
  ExternalLink,
  FolderOpen,
  Play,
  RefreshCw,
  Link2,
} from 'lucide-react';
import { useOutletContext } from 'react-router-dom';
import type { SystemInfo } from '../../../lib/types';
import { toast } from 'sonner';
import { api } from '../../../lib/api';
import type { LibraryItem, LibraryLocalFile } from '../../../lib/types';
import { isPreviewable, kindFromName, parentRel } from '../../../lib/files';
import {
  copyText,
  formatBytes,
  formatCompactNumber,
  formatDuration,
  formatRelative,
  formatShortDate,
  formatUploadDate,
} from '../../../lib/utils';
import { FileIcon } from '../../../components/FileIcon';
import { MediaThumb } from '../../../components/MediaThumb';
import { Button } from '../../../components/ui/button';
import { IconButton } from '../../../components/ui/icon-button';
import { ScrollArea } from '../../../components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '../../../components/ui/dialog';
import { StatusPill } from '../../../components/ui/status-pill';
import {
  isEmptyVideoFile,
  isExistingVideoFile,
  isPlayableVideoFile,
  isPreviewableNonVideoFile,
} from './playableVideo';

const LIBRARY_CATEGORY_LABELS: Record<string, string> = {
  video: '视频',
  image: '图片',
  audio: '音频',
  other: '其他',
};

function showsOpenFileAction(file: LibraryLocalFile): boolean {
  return kindFromName(file.fileName) !== 'video' || file.size !== 0;
}

interface LibraryDetailSheetProps {
  item: LibraryItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReparse: (item: LibraryItem) => void;
  reparsing: boolean;
  onDownload: (item: LibraryItem) => void;
  onPlayLocalFile: (file: LibraryLocalFile) => void;
  onOpenLocalDir: (file: LibraryLocalFile) => void;
}

export function LibraryDetailSheet({
  item,
  open,
  onOpenChange,
  onReparse,
  reparsing,
  onDownload,
  onPlayLocalFile,
  onOpenLocalDir,
}: LibraryDetailSheetProps) {
  const system = useOutletContext<SystemInfo>();
  if (!item) {
    return (
      <Sheet open={false} onOpenChange={onOpenChange}>
        <span />
      </Sheet>
    );
  }

  const copyOriginal = () => {
    void copyText(item.webpageUrl).then((ok) => {
      if (ok) toast.success('已复制原链接', { description: item.webpageUrl });
      else toast.error('复制失败，请检查浏览器剪贴板权限');
    });
  };
  const isFileItem = item.origin === 'file';
  const fileRel = item.fileRel ?? item.localFiles[0]?.fileRel ?? '';
  const primaryFile = item.localFiles[0] ?? null;
  const localVideo =
    item.localFiles.find(isPlayableVideoFile) ??
    item.localFiles.find(isExistingVideoFile);
  const localVideoIsEmpty = localVideo ? isEmptyVideoFile(localVideo) : false;
  const localVideoForThumb = localVideo && !localVideoIsEmpty ? localVideo : null;
  const playableFile =
    item.localFiles.find(isPlayableVideoFile) ??
    item.localFiles.find(isPreviewableNonVideoFile);
  const coverSrc = localVideoIsEmpty
    ? null
    : isFileItem
      ? localVideoForThumb
        ? api.files.thumbUrl(localVideoForThumb.fileRel)
        : item.category === 'image' && fileRel
          ? api.files.imageUrl(fileRel, 480)
          : null
      : localVideoForThumb
        ? api.files.thumbUrl(localVideoForThumb.fileRel)
        : api.videos.thumbUrl(item.id);
  const coverFallback =
    localVideoIsEmpty || isFileItem
      ? null
      : localVideoForThumb
        ? api.videos.thumbUrl(item.id)
        : null;

  const categoryLabel = LIBRARY_CATEGORY_LABELS[item.category] ?? item.category ?? '视频';
  const metaRows: { label: string; value: string }[] = isFileItem
    ? [
        { label: '媒体分类', value: categoryLabel },
        {
          label: '文件大小',
          value:
            item.fileSize !== null
              ? formatBytes(item.fileSize)
              : primaryFile?.size !== null && primaryFile?.size !== undefined
                ? formatBytes(primaryFile.size)
                : '—',
        },
        {
          label: '修改时间',
          value:
            item.fileModifiedAt !== null ? formatShortDate(item.fileModifiedAt) : '—',
        },
        {
          label: '所在目录',
          value: parentRel(fileRel) ? `/${parentRel(fileRel)}` : '共享根目录',
        },
      ]
    : [
        { label: '媒体分类', value: categoryLabel },
        { label: '作者', value: item.uploader || '未知作者' },
        { label: '来源', value: item.extractor },
        { label: '时长', value: item.isLive ? '直播' : formatDuration(item.durationSecs) },
        { label: '发布日期', value: formatUploadDate(item.uploadDate) },
        {
          label: '观看数',
          value: item.viewCount !== null ? formatCompactNumber(item.viewCount) : '—',
        },
        { label: '格式数量', value: `${item.formatsCount} 个` },
        { label: '解析次数', value: `${item.parsedCount} 次` },
        { label: '最近解析', value: formatRelative(item.lastParsedAt) },
        { label: '首次收录', value: formatShortDate(item.firstSeenAt) },
        { label: '来源 ID', value: item.sourceId },
      ];

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="sm:w-[460px]" aria-label={`资料详情：${item.title}`}>
        <div className="flex shrink-0 items-start gap-3 border-b border-border px-4 py-4 pr-12">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone="info">{isFileItem ? '目录文件' : item.extractor}</StatusPill>
              {!isFileItem ? (
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  #{item.sourceId}
                </span>
              ) : null}
            </div>
            <SheetTitle className="text-base font-semibold leading-snug text-foreground">
              {item.title}
            </SheetTitle>
            <SheetDescription className="text-xs">
              {isFileItem ? (
                <>
                  {categoryLabel}
                  {item.fileSize !== null ? ` · ${formatBytes(item.fileSize)}` : ''}
                  {item.fileModifiedAt !== null
                    ? ` · ${formatRelative(item.fileModifiedAt)}`
                    : ''}
                </>
              ) : (
                <>
                  {item.uploader || '未知作者'}
                  {item.durationSecs ? ` · ${formatDuration(item.durationSecs)}` : ''}
                  {item.uploadDate ? ` · ${formatUploadDate(item.uploadDate)}` : ''}
                </>
              )}
            </SheetDescription>
          </div>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-4 p-4">
            <MediaThumb
              src={coverSrc}
              fallbackSrc={coverFallback}
              title={item.title}
              uploader={item.uploader}
              extractor={isFileItem ? undefined : item.extractor}
              kind={isFileItem && item.category === 'audio' ? 'audio' : 'video'}
            >
              <div className="absolute bottom-2 right-2">
                {item.isLive ? (
                  <span className="rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                    直播
                  </span>
                ) : item.durationSecs ? (
                  <span className="rounded-sm border border-border bg-card/90 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-foreground">
                    {formatDuration(item.durationSecs)}
                  </span>
                ) : null}
              </div>
            </MediaThumb>

            <section className="space-y-2">
              <h3 className="text-xs font-medium text-foreground">元数据</h3>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg border border-border bg-card p-3">
                {metaRows.map((row) => (
                  <div key={row.label} className="min-w-0">
                    <div className="text-[11px] text-muted-foreground">{row.label}</div>
                    <div className="mt-0.5 truncate text-xs text-foreground" title={row.value}>
                      {row.value}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {isFileItem ? (
              <section className="space-y-2">
                <h3 className="text-xs font-medium text-foreground">文件路径</h3>
                <div className="flex items-start gap-2 rounded-lg border border-border bg-card p-2.5">
                  <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed text-foreground">
                    /{fileRel}
                  </code>
                </div>
              </section>
            ) : (
              <>
                <section className="space-y-2">
                  <h3 className="text-xs font-medium text-foreground">来源链接</h3>
                  <div className="flex items-start gap-2 rounded-lg border border-border bg-card p-2.5">
                    <ExternalLink
                      size={14}
                      className="mt-0.5 shrink-0 text-subtle-foreground"
                      aria-hidden="true"
                    />
                    <a
                      href={item.webpageUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="min-w-0 flex-1 break-all text-xs text-accent underline-offset-2 hover:underline"
                    >
                      {item.webpageUrl}
                    </a>
                    <IconButton label="复制来源链接" size="sm" onClick={copyOriginal}>
                      <Link2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="text-xs font-medium text-foreground">简介</h3>
                  <div className="rounded-lg border border-border bg-card p-3">
                    {item.description ? (
                      <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                        {item.description}
                      </p>
                    ) : (
                      <p className="text-xs text-subtle-foreground">这条档案没有保存简介。</p>
                    )}
                  </div>
                </section>
              </>
            )}

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-foreground">
                  {isFileItem ? '本地文件' : '关联本地文件'}
                </h3>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {item.localFiles.length} 个
                </span>
              </div>
              {item.localFiles.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs leading-relaxed text-muted-foreground">
                {isFileItem
                  ? '共享目录中的文件已不存在，请重新扫描目录或检查文件是否被移动。'
                  : '尚未关联本地文件。'}
              </p>
              ) : (
                <ul className="space-y-2">
                  {item.localFiles.map((file) => (
                    <li
                      key={file.fileRel}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      <div className="flex items-start gap-2.5">
                        <FileIcon
                          kind={kindFromName(file.fileName)}
                          size="sm"
                          className="mt-0.5"
                        />
                        <div className="min-w-0 flex-1">
                          <div
                            className="truncate text-xs font-medium text-foreground"
                            title={file.fileName}
                          >
                            {file.fileName}
                          </div>
                          <div
                            className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                            title={`/${file.fileRel}`}
                          >
                            /{file.fileRel}
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <StatusPill tone={file.exists ? 'success' : 'warning'} dot>
                              {file.exists ? '存在' : '已缺失'}
                            </StatusPill>
                            {file.size !== null ? (
                              <span className="text-[11px] tabular-nums text-muted-foreground">
                                {formatBytes(file.size)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {showsOpenFileAction(file) ? (
                          <Button
                            variant="soft"
                            size="sm"
                            disabled={!file.exists}
                            onClick={() => onPlayLocalFile(file)}
                            title={file.exists ? '直接播放此本地文件' : '本地文件已不存在'}
                          >
                            <Play size={12} aria-hidden="true" />
                            {isPreviewable(kindFromName(file.fileName)) ? '直接播放' : '打开文件'}
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenLocalDir(file)}
                          title={`打开目录 /${parentRel(file.fileRel)}`}
                        >
                          <FolderOpen size={12} aria-hidden="true" />
                          所在目录
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </ScrollArea>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          {isFileItem ? (
            <>
              {primaryFile &&
              showsOpenFileAction(primaryFile) &&
              isPreviewable(kindFromName(primaryFile.fileName)) ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => onPlayLocalFile(primaryFile)}
                >
                  <Play size={14} aria-hidden="true" />
                  {kindFromName(primaryFile.fileName) === 'video' ||
                  kindFromName(primaryFile.fileName) === 'audio'
                    ? '直接播放'
                    : '预览'}
                </Button>
              ) : null}
              {primaryFile ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenLocalDir(primaryFile)}
                >
                  <FolderOpen size={14} aria-hidden="true" />
                  所在目录
                </Button>
              ) : null}
              {primaryFile ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const link = document.createElement('a');
                    link.href = api.files.rawUrl(primaryFile.fileRel, { download: true });
                    link.download = primaryFile.fileName;
                    link.rel = 'noopener';
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                  }}
                >
                  <Download size={14} aria-hidden="true" />
                  下载
                </Button>
              ) : null}
            </>
          ) : (
            <>
              {playableFile ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => onPlayLocalFile(playableFile)}
                >
                  <Play size={14} aria-hidden="true" />
                  直接播放
                </Button>
              ) : null}
              {__DOWNLOADS__ && system.permissions?.downloads !== false && (
                <>
                  <Button
                    variant={playableFile ? 'secondary' : 'primary'}
                    size="sm"
                    onClick={() => onReparse(item)}
                    loading={reparsing}
                  >
                    {!reparsing ? <RefreshCw size={14} aria-hidden="true" /> : null}
                    重新解析
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => onDownload(item)}>
                    <Download size={14} aria-hidden="true" />
                    下载
                  </Button>
                </>
              )}
              <Button variant="ghost" size="sm" onClick={copyOriginal} className="sm:ml-auto">
                <Link2 size={14} aria-hidden="true" />
                复制原链接
              </Button>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
