import { FolderOpen, UserRound } from 'lucide-react';
import type { TagRef } from '../../../lib/types';

export function TagPill({ tag, onClick }: { tag: TagRef; onClick: () => void }) {
  return (
    <button
      type="button"
      title={`按标签「${tag.name}」筛选`}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex max-w-[10rem] items-center gap-1 rounded-full border border-border bg-muted px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground transition-colors outline-none hover:border-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <span
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: tag.color }}
        aria-hidden="true"
      />
      <span className="truncate">{tag.name}</span>
    </button>
  );
}

export function AuthorPill({ author, onClick }: { author: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={`按作者「${author}」筛选`}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex max-w-[12rem] items-center gap-1 rounded-full border border-border bg-card px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground transition-colors outline-none hover:border-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <UserRound size={11} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{author}</span>
    </button>
  );
}

export function PathChip({ path, onClick }: { path: string; onClick: () => void }) {
  const label = path || '共享根目录';
  return (
    <button
      type="button"
      title={`进入目录：${label}`}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex max-w-full items-center gap-1 rounded-sm text-left text-[11px] text-muted-foreground underline-offset-2 transition-colors outline-none hover:text-accent hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <FolderOpen size={11} className="shrink-0" aria-hidden="true" />
      <span className="truncate font-mono">{label}</span>
    </button>
  );
}
