import type { ReactNode } from 'react';
import { cn } from '../../lib/utils';

export function PanelSection({
  title,
  description,
  icon,
  children,
  className,
  bodyClassName,
}: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn('overflow-hidden rounded-lg border border-border bg-card', className)}>
      <div className="flex items-start gap-2.5 border-b border-border bg-muted/20 px-3 py-2">
        {icon ? (
          <span className="mt-0.5 shrink-0 text-subtle-foreground" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          {description ? (
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
      </div>
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}
