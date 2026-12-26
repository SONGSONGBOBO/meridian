import type { QueryKey } from '@tanstack/react-query';

// A download progress tick must not invalidate per-format duplicate checks.
export function invalidation(bucket: string, queryKey: QueryKey) {
  return { queryKey, exact: bucket === 'download' };
}
