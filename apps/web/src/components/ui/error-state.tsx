import { RefreshCw, TriangleAlert } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from './button';

interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  compact?: boolean;
  className?: string;
}

export function ErrorState({
  title = '这一块暂时没能加载出来',
  message,
  onRetry,
  compact,
  className,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center justify-center gap-2 text-center',
        compact ? 'px-4 py-6' : 'px-6 py-12',
        className,
      )}
    >
      <div className="flex size-10 items-center justify-center rounded-lg border border-danger/25 bg-danger-soft text-danger">
        <TriangleAlert size={20} aria-hidden="true" />
      </div>
      <div className="text-sm font-medium text-foreground">{title}</div>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">{message}</p>
      {onRetry ? (
        <Button variant="secondary" size="sm" onClick={onRetry} className="mt-1.5">
          <RefreshCw size={13} aria-hidden="true" />
          重试
        </Button>
      ) : null}
    </div>
  );
}
