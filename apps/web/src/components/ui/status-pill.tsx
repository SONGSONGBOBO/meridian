import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';

export type PillTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'violet';

const toneClasses: Record<PillTone, string> = {
  success: 'border-success/25 bg-success-soft text-success',
  warning: 'border-warning/30 bg-warning-soft text-warning',
  danger: 'border-danger/25 bg-danger-soft text-danger',
  info: 'border-accent/25 bg-accent-soft text-accent',
  neutral: 'border-border bg-muted text-muted-foreground',
  violet: 'border-accent/25 bg-accent-soft text-accent',
};

export function StatusPill({
  tone = 'neutral',
  children,
  dot = false,
  className,
}: {
  tone?: PillTone;
  children: ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none',
        toneClasses[tone],
        className,
      )}
    >
      {dot ? <span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
