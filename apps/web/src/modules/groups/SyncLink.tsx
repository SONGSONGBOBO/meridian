import { RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui/button';
import { isDesktop } from '../../lib/runtime';
import { sourceLink } from './sync/routes';
import type { Kind } from './sync/model';

/** A shortcut, never an implicit publication. Device users browse the directory in Groups. */
export function SyncLink({ kind, localId, name, compact = false, disabled = false }: {
  kind: Kind; localId: string; name: string; compact?: boolean; disabled?: boolean;
}) {
  if (!isDesktop()) return null;
  return (
    <Button variant="ghost" size={compact ? 'icon' : 'sm'} asChild>
      <Link to={sourceLink(kind, localId)} aria-label={'数据同步 ' + name} title="数据同步"
        aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : undefined}
        onClick={e => { if (disabled) e.preventDefault(); }}>
        <RefreshCw size={15} aria-hidden />
        {!compact && '数据同步'}
      </Link>
    </Button>
  );
}
