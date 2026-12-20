import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Tag, X } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import type { FileEntry, TagRef } from '../../../lib/types';
import { FileIcon } from '../../../components/FileIcon';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Spinner } from '../../../components/ui/spinner';

interface TagDialogProps {
  entry: FileEntry | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function TagChip({
  tag,
  onRemove,
  removing,
}: {
  tag: TagRef;
  onRemove?: () => void;
  removing?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted py-0.5 pl-2 pr-1 text-xs text-foreground">
      <span
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: tag.color }}
        aria-hidden="true"
      />
      <span className="max-w-[10rem] truncate">{tag.name}</span>
      {onRemove ? (
        <button
          type="button"
          className="inline-flex size-4 items-center justify-center rounded-full text-muted-foreground transition-colors outline-none hover:bg-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          onClick={onRemove}
          disabled={removing}
          aria-label={`移除标签 ${tag.name}`}
        >
          {removing ? <Spinner size={10} /> : <X size={11} aria-hidden="true" />}
        </button>
      ) : null}
    </span>
  );
}

export function TagDialog({ entry, open, onOpenChange }: TagDialogProps) {
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState<TagRef[]>([]);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    if (open && entry) {
      setCurrent(entry.tags);
      setInput('');
      setError(null);
    }
    // Only re-seed when the editor opens for a different file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entry?.path]);

  const facetsQ = useQuery({
    queryKey: ['files', 'facets'],
    queryFn: api.files.facets,
    enabled: open,
    staleTime: 10_000,
  });

  const refreshFiles = () => {
    void queryClient.invalidateQueries({ queryKey: ['files'] });
  };

  const addTag = async (raw: string) => {
    if (!entry || adding) return;
    const name = raw.trim();
    if (!name) return;
    setAdding(true);
    setError(null);
    try {
      const result = await api.files.addTag(entry.path, name);
      setCurrent(result.tags);
      setInput('');
      refreshFiles();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setAdding(false);
    }
  };

  const removeTag = async (name: string) => {
    if (!entry || removing) return;
    setRemoving(name);
    setError(null);
    try {
      const result = await api.files.removeTag(entry.path, name);
      setCurrent(result.tags);
      refreshFiles();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRemoving(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void addTag(input);
  };

  const suggestions = (facetsQ.data?.tags ?? []).filter(
    (tag) => !current.some((existing) => existing.name.toLowerCase() === tag.name.toLowerCase()),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <Tag size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <DialogTitle>管理标签</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">
              给文件加上分类标签，之后可以按标签快速筛选。
            </DialogDescription>
          </div>
        </DialogHeader>
        {entry ? (
          <DialogBody className="space-y-4">
            <div className="flex items-start gap-2.5 rounded-md border border-border bg-muted/50 px-3 py-2.5">
              <FileIcon kind={entry.kind} size="sm" className="mt-0.5" />
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-foreground">{entry.name}</div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  /{entry.path}
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">已添加的标签</span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {current.length} / 20
                </span>
              </div>
              {current.length === 0 ? (
                <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
                  还没有标签。在下方输入一个，或点击已有标签快速添加。
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {current.map((tag) => (
                    <TagChip
                      key={tag.name}
                      tag={tag}
                      onRemove={() => void removeTag(tag.name)}
                      removing={removing === tag.name}
                    />
                  ))}
                </div>
              )}
            </div>

            <form className="space-y-1.5" onSubmit={handleSubmit}>
              <label className="sr-only" htmlFor="tag-dialog-input">
                新标签
              </label>
              <div className="flex gap-2">
                <div className="relative min-w-0 flex-1">
                  <Tag
                    size={14}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    id="tag-dialog-input"
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    placeholder="输入新标签，按 Enter 添加"
                    maxLength={40}
                    autoComplete="off"
                    disabled={adding}
                    className="pl-8 text-xs"
                  />
                </div>
                <Button type="submit" variant="primary" size="sm" loading={adding} disabled={!input.trim()}>
                  {!adding ? <Plus size={14} aria-hidden="true" /> : null}
                  添加
                </Button>
              </div>
            </form>
            {error ? (
              <p className="text-xs text-danger" role="alert">
                {error}
              </p>
            ) : null}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">已有标签</span>
                <span className="text-[11px] text-muted-foreground">点击即可添加</span>
              </div>
              {facetsQ.isPending ? (
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Spinner size={12} />
                  正在加载标签…
                </div>
              ) : suggestions.length === 0 ? (
                <div className="text-xs text-muted-foreground">
                  没有更多可复用的标签，你可以继续创建新的。
                </div>
              ) : (
                <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                  {suggestions.slice(0, 16).map((tag) => (
                    <button
                      key={tag.name}
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors outline-none hover:border-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                      onClick={() => void addTag(tag.name)}
                      disabled={adding}
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tag.color }}
                        aria-hidden="true"
                      />
                      {tag.name}
                      <span className="tabular-nums text-subtle-foreground">{tag.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </DialogBody>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
