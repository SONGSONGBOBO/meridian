import type { Query, QueryKey } from '@tanstack/react-query';

// A download progress tick must not invalidate per-format duplicate checks.
export function invalidation(bucket: string, queryKey: QueryKey) {
  if (bucket === 'library' && queryKey.length === 1 && queryKey[0] === 'library') {
    return {
      predicate: (query: Query) =>
        query.queryKey[0] === 'library' && query.queryKey[1] !== 'videos',
    };
  }
  return { queryKey, exact: bucket === 'download' };
}
