import type {
  FileSearchEngine,
  FileSearchKind,
} from './types.ts';

export interface FileSearchParams {
  path?: string;
  q: string;
  limit?: number;
  refresh?: boolean;
  engine?: FileSearchEngine;
  kind?: FileSearchKind;
  global?: boolean;
}

/** Empty q is meaningful for indexed video searches, so it is always serialized. */
export function fileSearchQuery(params: FileSearchParams): string {
  const query = new URLSearchParams();
  if (params.engine && params.engine !== 'auto') query.set('engine', params.engine);
  if (params.kind) query.set('kind', params.kind);
  if (params.global === true) query.set('global', 'true');
  if (params.path) query.set('path', params.path);
  query.set('q', params.q);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.refresh === true) query.set('refresh', 'true');
  const text = query.toString();
  return text ? `?${text}` : '?q=';
}
