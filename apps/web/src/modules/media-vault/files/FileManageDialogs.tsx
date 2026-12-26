import { useEffect, useState, type FormEvent } from 'react';
import {
  FilePenLine,
  FilePlus,
  FolderPlus,
  Pencil,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, errorMessage } from '../../../lib/api';
import { canSubmitFile } from './fileEditPolicy';
import { joinLogicalPath } from '../../../lib/files';
import type { FileEntry } from '../../../lib/types';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { Skeleton } from '../../../components/ui/skeleton';
import { Textarea } from '../../../components/ui/textarea';

export type FileManageAction =
  | { type: 'mkdir' }
  | { type: 'new-text' }
  | { type: 'rename'; entry: FileEntry }
  | { type: 'edit'; entry: FileEntry }
  | { type: 'delete'; entry: FileEntry };

interface FileManageDialogsProps {
  action: FileManageAction | null;
  directoryPath: string;
  onClose: () => void;
  onSuccess: (action: FileManageAction, resultPath: string | null) => void;
}

const TITLES: Record<FileManageAction['type'], string> = {
  mkdir: '新建文件夹',
  'new-text': '新建文本文件',
  rename: '重命名',
  edit: '编辑文本文件',
  delete: '确认删除',
};

export function FileManageDialogs({
  action,
  directoryPath,
  onClose,
  onSuccess,
}: FileManageDialogsProps) {
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [saveAs, setSaveAs] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingContent, setLoadingContent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!action) return;
    setError(null);
    setBusy(false);
    setSaveAs(false);
    setVersion(null);
    setLoadingContent(false);
    if (action.type === 'rename' || action.type === 'edit') {
      setName(action.entry.name);
      setContent('');
    } else {
      setName('');
      setContent('');
    }
    if (action.type !== 'edit') return;
    let cancelled = false;
    setLoadingContent(true);
    api.files
      .readText(action.entry.path)
      .then((data) => {
        if (!cancelled) {
          setContent(data.content);
          setVersion(data.version);
        }
      })
      .catch((fetchError) => {
        if (!cancelled) {
          const message = errorMessage(fetchError);
          setError(message);
          toast.error('读取文本失败', { description: message });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingContent(false);
      });
    return () => {
      cancelled = true;
    };
  }, [action]);

  if (!action) {
    return null;
  }

  const displayDirectory = directoryPath ? `/${directoryPath}` : '共享根目录';
  const isEdit = action.type === 'edit' && !saveAs;
  const isNewText = action.type === 'new-text' || saveAs;
  const isDelete = action.type === 'delete';
  const canSubmit = canSubmitFile({ busy, loadingContent, isDelete, isEdit, version, name });

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit) return;
    setError(null);
    setBusy(true);
    try {
      let resultPath: string | null = null;
      if (action.type === 'mkdir') {
        const res = await api.files.mkdir(directoryPath, name.trim());
        resultPath = res.path;
        toast.success('已创建文件夹', { description: res.path });
      } else if (isNewText) {
        const target = joinLogicalPath(directoryPath, name.trim());
        const res = await api.files.writeText(target, content);
        resultPath = res.path;
        toast.success('已创建文本文件', { description: res.path });
      } else if (action.type === 'rename') {
        if (name.trim() === action.entry.name) {
          onClose();
          return;
        }
        const res = await api.files.rename(action.entry.path, name.trim());
        resultPath = res.path;
        toast.success('已重命名', { description: res.path });
      } else if (action.type === 'edit') {
        if (!version) return;
        const res = await api.files.writeText(action.entry.path, content, version);
        resultPath = res.path;
        toast.success('已保存文本文件', { description: res.path });
      } else {
        const res = await api.files.remove(action.entry.path);
        resultPath = res.path;
        toast.success(action.entry.isDir ? '文件夹已删除' : '文件已删除', {
          description: action.entry.name,
        });
      }
      onSuccess(action, resultPath);
      onClose();
    } catch (submitError) {
      const message = errorMessage(submitError);
      setError(message);
      toast.error('操作失败', { description: message });
    } finally {
      setBusy(false);
    }
  };

  const description =
    action.type === 'mkdir' || action.type === 'new-text'
      ? `位置：${displayDirectory}`
      : action.type === 'edit'
        ? `/${action.entry.path} · 仅支持 UTF-8 文本，最大 2 MB`
        : action.type === 'rename'
          ? `将「${action.entry.name}」重命名（保留当前目录）`
          : action.entry.isDir
            ? `将删除文件夹「${action.entry.name}」及其中的全部内容，不可恢复。`
            : `将删除文件「${action.entry.name}」，不可恢复。`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        size={isEdit || isNewText ? 'lg' : 'sm'}
        aria-label={TITLES[action.type]}
      >
        <DialogHeader>
          <div className="flex items-start gap-3">
            <span
              className={`flex size-8 shrink-0 items-center justify-center rounded-md border ${
                isDelete
                  ? 'border-danger/25 bg-danger-soft text-danger'
                  : 'border-border bg-muted text-muted-foreground'
              }`}
            >
              {isDelete ? (
                <TriangleAlert size={15} aria-hidden="true" />
              ) : action.type === 'mkdir' ? (
                <FolderPlus size={15} aria-hidden="true" />
              ) : isNewText ? (
                <FilePlus size={15} aria-hidden="true" />
              ) : isEdit ? (
                <FilePenLine size={15} aria-hidden="true" />
              ) : (
                <Pencil size={15} aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-sm font-semibold">{saveAs ? '另存副本' : TITLES[action.type]}</DialogTitle>
              <DialogDescription className="mt-0.5 break-words text-xs leading-relaxed">
                {description}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="space-y-4">
            {isDelete ? (
              <div className="rounded-lg border border-danger/25 bg-danger-soft/60 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
                {action.entry.isDir
                  ? '文件夹内的所有文件、子文件夹都会被递归删除，且无法从回收站恢复。'
                  : '删除后无法恢复；如果该文件关联了资料库档案或标签，相关关联也会移除。'}
              </div>
            ) : (
              <>
                {!isEdit ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="file-manage-name">
                      {action.type === 'rename' ? '新名称' : '名称'}
                    </Label>
                    <Input
                      id="file-manage-name"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={isNewText ? '例如 notes.md' : '输入名称'}
                      aria-label={action.type === 'rename' ? '新名称' : '文件或文件夹名称'}
                      autoFocus
                      spellCheck={false}
                      className="h-9 text-sm"
                    />
                    {isNewText ? (
                      <p className="text-[11px] text-muted-foreground">
                        支持 .txt、.md、.json、.csv、.log、.html 等文本扩展名。
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {loadingContent ? (
                  <div className="space-y-2" role="status" aria-label="正在读取文本内容">
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="h-56 w-full" />
                  </div>
                ) : (isEdit && version !== null) || isNewText ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="file-manage-content">
                      {isEdit ? '文本内容' : '初始内容（可留空）'}
                    </Label>
                    <Textarea
                      id="file-manage-content"
                      value={content}
                      onChange={(event) => setContent(event.target.value)}
                      aria-label="文本内容"
                      spellCheck={false}
                      placeholder="在这里输入文本内容…"
                      className="min-h-[240px] resize-y font-mono text-xs leading-relaxed"
                    />
                  </div>
                ) : null}
              </>
            )}

            {error ? (
              <div
                role="alert"
                className="rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                {error}
              </div>
            ) : null}
          </DialogBody>

          <DialogFooter>
            {isEdit && version !== null && error ? (
              <Button type="button" variant="outline" size="sm" onClick={() => { setSaveAs(true); setName(`copy-${action.entry.name}`); setError(null); }} disabled={busy}>另存副本</Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button
              type="submit"
              variant={isDelete ? 'destructive' : 'primary'}
              size="sm"
              loading={busy}
              disabled={!canSubmit}
            >
              {!busy ? (
                isDelete ? (
                  <Trash2 size={13} aria-hidden="true" />
                ) : action.type === 'mkdir' ? (
                  <FolderPlus size={13} aria-hidden="true" />
                ) : isNewText ? (
                  <FilePlus size={13} aria-hidden="true" />
                ) : isEdit ? (
                  <FilePenLine size={13} aria-hidden="true" />
                ) : (
                  <Pencil size={13} aria-hidden="true" />
                )
              ) : null}
              {isDelete
                ? '删除'
                : action.type === 'rename'
                  ? '重命名'
                  : isEdit
                    ? '保存'
                    : '创建'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
