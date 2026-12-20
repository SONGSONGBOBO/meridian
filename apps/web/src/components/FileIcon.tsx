import { File, FileArchive, FileText, Film, Folder, Image as ImageIcon, Music2 } from 'lucide-react';
import { cn } from '../lib/utils';

const iconMap: Record<string, typeof Folder> = {
  folder: Folder,
  image: ImageIcon,
  video: Film,
  audio: Music2,
  pdf: FileText,
  text: FileText,
  archive: FileArchive,
  other: File,
};

const sizeClasses = {
  sm: 'size-6 rounded-sm [&_svg]:size-3.5',
  md: 'size-8 rounded-md [&_svg]:size-[17px]',
  lg: 'size-9 rounded-md [&_svg]:size-[18px]',
  xl: 'size-12 rounded-lg [&_svg]:size-6',
};

const toneClasses: Record<string, string> = {
  folder: 'border-accent/20 bg-accent-soft text-accent',
  image: 'border-border bg-muted text-accent',
  video: 'border-border bg-muted text-accent',
  audio: 'border-border bg-muted text-accent',
  pdf: 'border-border bg-muted text-muted-foreground',
  text: 'border-border bg-muted text-muted-foreground',
  archive: 'border-border bg-muted text-muted-foreground',
  other: 'border-border bg-muted text-muted-foreground',
};

interface FileIconProps {
  kind: string;
  size?: keyof typeof sizeClasses;
  className?: string;
}

export function FileIcon({ kind, size = 'md', className }: FileIconProps) {
  const Icon = iconMap[kind] ?? File;
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center border',
        sizeClasses[size],
        toneClasses[kind] ?? toneClasses.other,
        className,
      )}
      aria-hidden="true"
    >
      <Icon strokeWidth={1.8} />
    </span>
  );
}
