import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cn } from '../../lib/utils';

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  label: string;
  variant?: 'ghost' | 'secondary' | 'outline' | 'soft';
  size?: 'sm' | 'md';
  children: ReactNode;
}

/** Compact icon-only action with a required accessible label. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, variant = 'ghost', size = 'md', className, children, title, type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={title ?? label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/55 disabled:pointer-events-none disabled:opacity-45',
        size === 'sm' ? 'size-7 rounded-sm' : 'size-8',
        variant === 'ghost' && 'text-muted-foreground hover:bg-muted hover:text-foreground',
        variant === 'secondary' &&
          'border border-border bg-card text-muted-foreground shadow-xs hover:bg-muted hover:text-foreground',
        variant === 'outline' &&
          'border border-border-strong text-muted-foreground hover:bg-muted hover:text-foreground',
        variant === 'soft' && 'bg-accent-soft text-accent hover:bg-accent/15',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
});
