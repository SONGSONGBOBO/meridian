import { cn } from '../lib/utils';

interface LogoProps {
  size?: number;
  withText?: boolean;
  subtitle?: string;
  className?: string;
}

export function Logo({ size = 32, withText = false, subtitle, className }: LogoProps) {
  return (
    <div className={cn('inline-flex min-w-0 items-center gap-2.5', className)}>
      <span
        className="inline-flex shrink-0 items-center justify-center bg-primary text-primary-foreground shadow-xs"
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(6, Math.round(size * 0.24)),
        }}
        aria-hidden="true"
      >
        <svg viewBox="0 0 48 48" width={size} height={size} fill="none" className="shrink-0">
          <circle cx="24" cy="24" r="12.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.6" />
          <ellipse
            cx="24"
            cy="24"
            rx="17.5"
            ry="6.8"
            stroke="currentColor"
            strokeWidth="2.1"
            transform="rotate(-32 24 24)"
          />
          <circle cx="24" cy="24" r="4.4" fill="currentColor" />
          <circle cx="36.2" cy="14.9" r="2.1" fill="currentColor" fillOpacity="0.72" />
        </svg>
      </span>
      {withText ? (
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-sm font-semibold tracking-tight text-foreground">Meridian</span>
          {subtitle ? (
            <span className="truncate text-[11px] text-muted-foreground">{subtitle}</span>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
