import type { MouseEvent } from 'react';
import {
  SquareArrowOutUpRight,
  BookPlus,
  Copy,
  Download,
  FilePenLine,
  Info,
  Link2,
  MoreHorizontal,
  Pencil,
  Tag,
  Trash2,
} from 'lucide-react';
import type { FileEntry } from '../../../lib/types';
import { IconButton } from '../../../components/ui/icon-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';

export function folderClickProps(
  path: string,
  open: (path: string) => void,
  openTab: (path: string) => void,
) {
  return {
    onClick: (event: MouseEvent) => (event.ctrlKey || event.metaKey ? openTab : open)(path),
    onMouseDown: (event: MouseEvent) => { if (event.button === 1) event.preventDefault(); },
    onAuxClick: (event: MouseEvent) => {
      if (event.button === 1) {
        event.preventDefault();
        openTab(path);
      }
    },
  };
}

export interface FileActionHandlers {
  onOpenTab: (path: string) => void;
  onAddBook?: (entry: FileEntry) => void;
  onOpen: (entry: FileEntry) => void;
  onOpenDir: (path: string) => void;
  onFilterTag: (entry: FileEntry, tagName: string) => void;
  onFilterAuthor: (entry: FileEntry, author: string) => void;
  onEditTags: (entry: FileEntry) => void;
  onDownload: (entry: FileEntry) => void;
  onCopyLink: (entry: FileEntry) => void;
  onCopyPath: (entry: FileEntry) => void;
  onShowDetails: (entry: FileEntry) => void;
  onRename?: (entry: FileEntry) => void;
  onDelete?: (entry: FileEntry) => void;
  onEditText?: (entry: FileEntry) => void;
  canWrite?: boolean;
}

interface FileRowActionsProps
  extends Pick<
    FileActionHandlers,
    | 'onOpenTab'
    | 'onAddBook'
    | 'onEditTags'
    | 'onDownload'
    | 'onCopyLink'
    | 'onCopyPath'
    | 'onShowDetails'
    | 'onRename'
    | 'onDelete'
    | 'onEditText'
    | 'canWrite'
  > {
  entry: FileEntry;
  mode?: 'table' | 'grid';
}

export function FileRowActions({
  entry,
  mode = 'table',
  onOpenTab,
  onAddBook,
  onEditTags,
  onDownload,
  onCopyLink,
  onCopyPath,
  onShowDetails,
  onRename,
  onDelete,
  onEditText,
  canWrite = false,
}: FileRowActionsProps) {
  const addBook = __BOOKS__ && !entry.isDir && onAddBook && /\.(txt|md|markdown|docx|epub|pdf)$/i.test(entry.name) && (
    <DropdownMenuItem onSelect={() => onAddBook(entry)}>
      <BookPlus size={14} aria-hidden="true" />加入书架
    </DropdownMenuItem>
  );
  const openTabButton = entry.isDir && (
    <IconButton label={`在新标签页打开 ${entry.name}`} size="sm" onClick={() => onOpenTab(entry.path)}>
      <SquareArrowOutUpRight size={15} aria-hidden="true" />
    </IconButton>
  );
  const openTabMenu = entry.isDir && (
    <DropdownMenuItem onSelect={() => onOpenTab(entry.path)}>
      <SquareArrowOutUpRight size={14} aria-hidden="true" />
      在新标签页打开
    </DropdownMenuItem>
  );

  const deleteButton = canWrite && onDelete ? (
    <IconButton label={`删除 ${entry.name}`} size="sm" onClick={() => onDelete(entry)}
      className="hover:bg-danger-soft hover:text-danger focus-visible:text-danger">
      <Trash2 size={14} aria-hidden="true" />
    </IconButton>
  ) : null;

  if (mode === 'table') {
    return (
      <div className="flex items-center justify-end gap-0.5">
        {!entry.isDir ? (
          <>
            <IconButton
              label={`查看 ${entry.name} 的详情`}
              size="sm"
              onClick={() => onShowDetails(entry)}
            >
              <Info size={14} aria-hidden="true" />
            </IconButton>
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
              className={deleteButton ? 'hidden sm:inline-flex' : undefined}
              size="sm"
              onClick={() => onCopyLink(entry)}
            >
              <Link2 size={14} aria-hidden="true" />
            </IconButton>
          </>
        ) : null}
        {openTabButton}
        {deleteButton}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={`更多操作：${entry.name}`} size="sm">
              <MoreHorizontal size={15} aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {openTabMenu}
            {addBook}
            {!entry.isDir ? (
              <DropdownMenuItem onSelect={() => onShowDetails(entry)}>
                <Info size={14} aria-hidden="true" />
                查看详情
              </DropdownMenuItem>
            ) : null}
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
            {canWrite && !entry.isDir && entry.kind === 'text' && onEditText ? (
              <DropdownMenuItem onSelect={() => onEditText(entry)}>
                <FilePenLine size={14} aria-hidden="true" />
                编辑文本
              </DropdownMenuItem>
            ) : null}
            {canWrite && (onRename || onDelete) ? (
              <>
                <DropdownMenuSeparator />
                {onRename ? (
                  <DropdownMenuItem onSelect={() => onRename(entry)}>
                    <Pencil size={14} aria-hidden="true" />
                    重命名
                  </DropdownMenuItem>
                ) : null}
                {onDelete ? (
                  <DropdownMenuItem
                    onSelect={() => onDelete(entry)}
                    className="text-danger focus:bg-danger-soft focus:text-danger"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    删除
                  </DropdownMenuItem>
                ) : null}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-0.5">
      {openTabButton}
      {deleteButton}
      {!entry.isDir && !deleteButton ? (
        <IconButton
          label={`查看 ${entry.name} 的详情`}
          size="sm"
          onClick={() => onShowDetails(entry)}
        >
          <Info size={14} aria-hidden="true" />
        </IconButton>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton label={`更多操作：${entry.name}`} size="sm">
            <MoreHorizontal size={15} aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {openTabMenu}
          {addBook}
          {!entry.isDir ? (
            <DropdownMenuItem onSelect={() => onShowDetails(entry)}>
              <Info size={14} aria-hidden="true" />
              查看详情
            </DropdownMenuItem>
          ) : null}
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
          {canWrite && !entry.isDir && entry.kind === 'text' && onEditText ? (
            <DropdownMenuItem onSelect={() => onEditText(entry)}>
              <FilePenLine size={14} aria-hidden="true" />
              编辑文本
            </DropdownMenuItem>
          ) : null}
          {canWrite && (onRename || onDelete) ? (
            <>
              <DropdownMenuSeparator />
              {onRename ? (
                <DropdownMenuItem onSelect={() => onRename(entry)}>
                  <Pencil size={14} aria-hidden="true" />
                  重命名
                </DropdownMenuItem>
              ) : null}
              {onDelete ? (
                <DropdownMenuItem
                  onSelect={() => onDelete(entry)}
                  className="text-danger focus:bg-danger-soft focus:text-danger"
                >
                  <Trash2 size={14} aria-hidden="true" />
                  删除
                </DropdownMenuItem>
              ) : null}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
