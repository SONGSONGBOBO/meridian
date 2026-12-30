import { Pause, Play, Square } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { FileIndexStatus } from '../../lib/types.ts';

export function FileIndexRuntimeControls({
  status,
  busy,
  onAction,
}: {
  status: FileIndexStatus;
  busy: boolean;
  onAction: (action: 'pause' | 'resume' | 'cancel') => void;
}) {
  if (!status.running) return null;

  return (
    <div className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:justify-end">
      {status.paused ? (
        <Button
          variant="primary"
          className="min-h-10 w-full min-[420px]:w-auto"
          disabled={busy}
          loading={busy}
          onClick={() => onAction('resume')}
        >
          <Play size={14} aria-hidden="true" />
          继续索引
        </Button>
      ) : (
        <Button
          variant="secondary"
          className="min-h-10 w-full min-[420px]:w-auto"
          disabled={busy}
          onClick={() => onAction('pause')}
        >
          <Pause size={14} aria-hidden="true" />
          暂停索引
        </Button>
      )}
      <Button
        variant="secondary"
        className="min-h-10 w-full min-[420px]:w-auto"
        disabled={busy}
        onClick={() => onAction('cancel')}
      >
        <Square size={13} aria-hidden="true" />
        取消索引
      </Button>
    </div>
  );
}
