import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/utils';

interface ProgressProps extends HTMLAttributes<HTMLDivElement> {
  value?: number | null;
  indeterminate?: boolean;
  indicatorClassName?: string;
}

export function Progress({
  value = null,
  indeterminate = false,
  className,
  indicatorClassName,
  ...props
}: ProgressProps) {
  const clamped = value === null ? null : Math.min(100, Math.max(0, value));
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate || clamped === null ? undefined : Math.round(clamped)}
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}
      {...props}
    >
      {indeterminate ? (
        <div
          className={cn(
            'absolute inset-y-0 left-0 w-1/3 rounded-full bg-accent animate-progress-slide',
            indicatorClassName,
          )}
        />
      ) : (
        <div
          className={cn('h-full rounded-full bg-accent transition-[width] duration-300 ease-out', indicatorClassName)}
          style={{ width: `${clamped ?? 0}%` }}
        />
      )}
    </div>
  );
}
