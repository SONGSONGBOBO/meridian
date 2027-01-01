import type { ReactNode } from 'react';

export function AssistSectionHeading({
  id,
  title,
  description,
  badge,
  badgeClassName = 'va-count-pill',
}: {
  id?: string;
  title: string;
  description: string;
  badge?: ReactNode;
  badgeClassName?: string;
}) {
  return (
    <div className="va-section-heading">
      <div>
        <h3 id={id}>{title}</h3>
        <p>{description}</p>
      </div>
      {badge ? <span className={badgeClassName}>{badge}</span> : null}
    </div>
  );
}

export function AssistEmpty({
  compact = false,
  children,
}: {
  compact?: boolean;
  children: ReactNode;
}) {
  return <div className={`va-empty${compact ? ' compact' : ''}`}>{children}</div>;
}

export function AssistAlert({
  kind,
  children,
  live = false,
}: {
  kind: 'info' | 'danger' | 'warning';
  children: ReactNode;
  live?: boolean;
}) {
  return (
    <div
      className={`va-alert ${kind}`}
      role={kind === 'danger' ? 'alert' : undefined}
      aria-live={kind === 'danger' ? undefined : live ? 'polite' : undefined}
    >
      {children}
    </div>
  );
}

export function AssistProgress({
  label,
  detail,
  done,
  total,
}: {
  label: ReactNode;
  detail: ReactNode;
  done: number;
  total: number;
}) {
  return (
    <div className="va-progress-block" aria-live="polite">
      <div className="va-progress-label">
        <span>{label}</span>
        <span>{detail}</span>
      </div>
      <div
        className="va-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
      >
        <span style={{ width: `${total > 0 ? (done / total) * 100 : 0}%` }} />
      </div>
    </div>
  );
}
