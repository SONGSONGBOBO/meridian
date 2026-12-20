import { useEffect, useState, type ReactNode } from 'react';
import { Film, Music2 } from 'lucide-react';
import { cn, initialOf } from '../lib/utils';

interface MediaThumbProps {
  src?: string | null;
  fallbackSrc?: string | null;
  title: string;
  uploader?: string | null;
  extractor?: string | null;
  kind?: 'video' | 'audio';
  className?: string;
  children?: ReactNode;
}

/**
 * A 16:9 media cover with a quiet fallback tile when the remote thumbnail is
 * missing or blocked by its host.
 */
export function MediaThumb({
  src,
  fallbackSrc,
  title,
  uploader,
  extractor,
  kind = 'video',
  className,
  children,
}: MediaThumbProps) {
  const [stage, setStage] = useState<'primary' | 'fallback' | 'failed'>('primary');
  useEffect(() => {
    setStage('primary');
  }, [src, fallbackSrc]);
  const primary = src?.trim() ? src : null;
  const fallback = fallbackSrc?.trim() ? fallbackSrc : null;
  let resolved: string | null = null;
  if (stage === 'primary') resolved = primary ?? fallback;
  else if (stage === 'fallback') resolved = fallback;
  const handleError = () => {
    if (stage === 'primary' && primary && fallback && fallback !== primary) {
      setStage('fallback');
    } else {
      setStage('failed');
    }
  };
  return (
    <div
      className={cn(
        'relative aspect-video w-full overflow-hidden rounded-md border border-border bg-muted',
        className,
      )}
      data-kind={kind}
    >
      {resolved ? (
        <img
          src={resolved}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={handleError}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-muted-foreground"
          aria-hidden="true"
        >
          <span className="flex size-9 items-center justify-center rounded-full border border-border bg-card">
            {kind === 'audio' ? <Music2 size={16} /> : <Film size={16} />}
          </span>
          <span className="max-w-[82%] truncate text-[10px] font-medium uppercase tracking-wider text-subtle-foreground">
            {extractor || initialOf(uploader ?? title)}
          </span>
        </div>
      )}
      {children}
    </div>
  );
}
