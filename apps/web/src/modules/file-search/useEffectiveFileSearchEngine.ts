import { useMemo } from 'react';
import type { FileSearchEngine } from '../../lib/types.ts';
import { useFileIndexStatus } from '../file-index/useFileIndex.ts';
import {
  resolveEffectiveSearchEngine,
  type EffectiveSearchEngine,
} from './engine.ts';

export function useEffectiveFileSearchEngine({
  workspaceId,
  configured,
  localAccess,
  enabled = true,
}: {
  workspaceId: string;
  configured: FileSearchEngine;
  localAccess: boolean;
  enabled?: boolean;
}): EffectiveSearchEngine {
  const needsStatus = localAccess && configured === 'everything';
  const statusQuery = useFileIndexStatus({
    workspaceId,
    localAccess,
    enabled: enabled && needsStatus,
    poll: false,
  });

  return useMemo(
    () =>
      resolveEffectiveSearchEngine({
        configured,
        localAccess,
        status: needsStatus ? statusQuery.data : undefined,
        statusPending: needsStatus && statusQuery.isPending,
        statusError: needsStatus && statusQuery.isError,
      }),
    [
      configured,
      localAccess,
      needsStatus,
      statusQuery.data,
      statusQuery.isError,
      statusQuery.isPending,
    ],
  );
}
