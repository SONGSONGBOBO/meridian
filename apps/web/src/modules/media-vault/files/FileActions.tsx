import { Copy, Download, Link2, MoreHorizontal, Tag } from 'lucide-react';
import type { FileEntry } from '../../../lib/types';
import { IconButton } from '../../../components/ui/icon-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';

export interface FileActionHandlers {
  onOpen: (entry: FileEntry) => void;
  onOpenDir: (path: string) => void;
  onFilterTag: (entry: FileEntry, tagName: string) => void;
  onFilterAuthor: (entry: FileEntry, author: string) => void;
  onEditTags: (entry: FileEntry) => void;
  onDownload: (entry: FileEntry) => void;
  onCopyLink: (entry: FileEntry) => void;
  onCopyPath: (entry: FileEntry) => void;
}

interface FileRowActionsProps
  extends Pick<FileActionHandlers, 'onEditTags' | 'onDownload' | 'onCopyLink' | 'onCopyPath'> {
  entry: FileEntry;
  mode?: 'table' | 'grid';
}

export function FileRowActions({
  entry,
  mode = 'table',
  onEditTags,
  onDownload,
  onCopyLink,
  onCopyPath,
}: FileRowActionsProps) {
  if (mode === 'table') {
    return (
      <div className="flex items-center justify-end gap-0.5">
        {!entry.isDir ? (
          <>
            <IconButton
              label={`管理 ${entry.name} 的标签`}
              size="sm"
              onClick={() => onEditTags(entry)}
            >
              <Tag size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={`下载 ${entry.name}`}
              size="sm"
              onClick={() => onDownload(entry)}
            >
              <Download size={15} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={`复制 ${entry.name} 的文件链接`}
              size="sm"
              onClick={() => onCopyLink(entry)}
            >
              <Link2 size={14} aria-hidden="true" />
            </IconButton>
          </>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={`更多操作：${entry.name}`} size="sm">
              <MoreHorizontal size={15} aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!entry.isDir ? (
              <DropdownMenuItem onSelect={() => onCopyLink(entry)}>
                <Link2 size={14} aria-hidden="true" />
                复制文件链接
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => onCopyPath(entry)}>
              <Copy size={14} aria-hidden="true" />
              复制相对路径
            </DropdownMenuItem>
            {!entry.isDir ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => onEditTags(entry)}>
                  <Tag size={14} aria-hidden="true" />
                  管理标签
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onDownload(entry)}>
                  <Download size={14} aria-hidden="true" />
                  下载文件
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={`更多操作：${entry.name}`} size="sm">
          <MoreHorizontal size={15} aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!entry.isDir ? (
          <>
            <DropdownMenuItem onSelect={() => onDownload(entry)}>
              <Download size={14} aria-hidden="true" />
              下载文件
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onCopyLink(entry)}>
              <Link2 size={14} aria-hidden="true" />
              复制文件链接
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onEditTags(entry)}>
              <Tag size={14} aria-hidden="true" />
              管理标签
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem onSelect={() => onCopyPath(entry)}>
          <Copy size={14} aria-hidden="true" />
          复制相对路径
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
