import { useRef, useState, type ReactNode } from 'react';
import { FilePlus2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { errorMessage } from '../../lib/api';
import { formatBytes } from '../../lib/utils';
import { books, type Book, type Group, type Source } from './api';
import { checkFile, formats } from './reading';

export type Action =
  | { type: 'import'; sources: Source[] }
  | { type: 'group'; group?: Group }
  | { type: 'deleteGroup'; group: Group }
  | { type: 'edit' | 'remove'; book: Book };

interface Props {
  action: Action;
  groups: Group[];
  activeGroup: number | null;
  close: () => void;
  refresh: (group?: number | null) => void;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-2 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

export function ShelfDialog({ action, groups, activeGroup, close, refresh }: Props) {
  const book = 'book' in action ? action.book : undefined;
  const group = 'group' in action ? action.group : undefined;
  const [title, setTitle] = useState(book?.title ?? group?.name ?? '');
  const [author, setAuthor] = useState(book?.author ?? '');
  const [groupId, setGroupId] = useState(book ? book.groupId : activeGroup || null);
  const [busy, setBusy] = useState(false);
  const [sources, setSources] = useState(action.type === 'import' ? action.sources : []);
  const [progress, setProgress] = useState('');
  const [failures, setFailures] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  const removing = action.type === 'remove' || action.type === 'deleteGroup';
  const heading = {
    import: '导入书籍与文档',
    group: group ? '重命名分组' : '新建分组',
    deleteGroup: '删除分组',
    edit: '编辑书籍与分组',
    remove: '从书架移除',
  }[action.type];
  const details = {
    import: '书架会保存独立副本。当前工作区的授权设备可阅读原文、下载原件，并查看进度和书签。',
    group: '同一工作区内的分组名称不能重复。',
    deleteGroup:
      '删除「' + group?.name + '」后，其中的 ' + group?.count + ' 本书将回到未分组，阅读记录会保留。',
    remove: book?.online
      ? '将移除《' + book.title + '》的在线收藏、下载内容、进度和书签。'
      : '将删除《' + book?.title + '》的书架副本、进度和书签。导入时选择的源文件不受影响。',
    edit: book?.online
      ? book.online.source + '　' + book.sections + ' 章'
      : book
        ? [book.originalName, formatBytes(book.size), book.encoding].filter(Boolean).join('　')
        : '',
  }[action.type];

  async function submit() {
    if (busy) return;
    setBusy(true);
    setFailures([]);
    try {
      switch (action.type) {
        case 'import': {
          stop.current = false;
          setStopping(false);
          let added = 0,
            skipped = 0;
          const failed: Source[] = [];
          const messages: string[] = [];
          for (const [i, source] of sources.entries()) {
            if (stop.current) {
              messages.push('已停止，还有 ' + (sources.length - i) + ' 个文件未处理。');
              failed.push(...sources.slice(i));
              break;
            }
            setProgress('正在处理 ' + (i + 1) + ' / ' + sources.length + '　' + source.name);
            try {
              const invalid = source instanceof File && checkFile(source);
              if (invalid) throw new Error(invalid);
              const result = await books.import(source, groupId);
              if (result.duplicate) skipped++;
              else added++;
            } catch (error) {
              failed.push(source);
              messages.push(source.name + '　' + errorMessage(error));
            }
          }
          setProgress('');
          setStopping(false);
          if (added || skipped)
            toast.success('已导入 ' + added + ' 本' + (skipped ? '，跳过 ' + skipped + ' 本重复内容' : ''));
          refresh(added ? groupId : null);
          if (failed.length) {
            setFailures(messages);
            setSources(failed);
            return;
          }
          break;
        }
        case 'group': {
          const id = await books.group(title.trim(), group?.id);
          refresh(group ? undefined : id);
          break;
        }
        case 'deleteGroup':
          await books.deleteGroup(action.group.id);
          refresh(null);
          break;
        case 'edit':
          await books.edit(action.book.id, { title: title.trim(), author: author.trim(), groupId });
          refresh();
          break;
        case 'remove':
          await books.remove(action.book.id);
          refresh();
      }
      close();
    } catch (error) {
      setFailures([errorMessage(error)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent size="sm" showClose={!busy}>
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <DialogDescription className="break-all text-xs">{details}</DialogDescription>
          {action.type === 'import' && (
            <>
              <input
                hidden
                multiple
                type="file"
                accept={formats}
                ref={input}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    setSources(Array.from(e.target.files));
                    setFailures([]);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => input.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!busy && e.dataTransfer.files.length) {
                    setSources(Array.from(e.dataTransfer.files));
                    setFailures([]);
                  }
                }}
                className="grid w-full justify-items-center gap-2 rounded-lg border border-dashed border-border-strong bg-muted/50 p-5 hover:bg-accent-soft"
              >
                <FilePlus2 size={25} className="text-accent" />
                <strong className="text-sm font-medium">
                  {sources.length ? '已选择 ' + sources.length + ' 个文件，点此重选' : '选择文件或拖放到此处'}
                </strong>
                <span className="text-xs text-muted-foreground">
                  TXT、Markdown、EPUB、DOCX、PDF
                  <br />
                  支持多选，每个文件最大 128 MiB
                </span>
              </button>
              {sources.length > 0 && (
                <p className="truncate text-xs text-muted-foreground" role="status">
                  {progress ||
                    sources
                      .slice(0, 3)
                      .map((s) => s.name)
                      .join('、') + (sources.length > 3 ? ' …' : '')}
                </p>
              )}
            </>
          )}
          {!removing && action.type !== 'import' && (
            <Field label={book ? '书名' : '分组名称'}>
              <Input
                value={title}
                maxLength={book ? 200 : 48}
                disabled={busy}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && title.trim() && !e.nativeEvent.isComposing) void submit();
                }}
                placeholder={book ? '输入书名' : '例如，科幻小说'}
              />
            </Field>
          )}
          {action.type === 'edit' && (
            <Field label="作者">
              <Input
                value={author}
                maxLength={100}
                disabled={busy}
                placeholder="选填"
                onChange={(e) => setAuthor(e.target.value)}
              />
            </Field>
          )}
          {(action.type === 'import' || action.type === 'edit') && (
            <Field label="所属分组">
              <select
                disabled={busy}
                className="h-10 w-full min-w-0 rounded-md border bg-card px-2"
                value={groupId ?? 0}
                onChange={(e) => setGroupId(Number(e.target.value) || null)}
              >
                <option value={0}>未分组</option>
                {groups.map((g) => (
                  <option value={g.id} key={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {failures.length > 0 && (
            <div role="alert" className="max-h-32 space-y-2 overflow-y-auto break-all text-xs text-danger">
              {failures.slice(0, 50).map((message, i) => (
                <p key={i}>{message}</p>
              ))}
              {failures.length > 50 && <p>共 {failures.length} 个文件导入失败</p>}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {busy && action.type === 'import' && sources.length > 1 ? (
            <Button
              disabled={stopping}
              onClick={() => {
                stop.current = true;
                setStopping(true);
              }}
            >
              {stopping ? '正在完成当前文件' : '停止后续导入'}
            </Button>
          ) : (
            <Button disabled={busy} onClick={close}>
              取消
            </Button>
          )}
          <Button
            variant={removing ? 'destructive' : 'primary'}
            loading={busy}
            disabled={!removing && (action.type === 'import' ? !sources.length : !title.trim())}
            onClick={submit}
          >
            {action.type === 'import' ? (
              <>
                <Upload size={15} />
                {busy ? '正在导入' : '导入书架'}
              </>
            ) : removing ? (
              heading
            ) : (
              '保存'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
