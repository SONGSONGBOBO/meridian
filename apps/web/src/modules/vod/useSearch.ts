import { useCallback, useEffect, useRef, useState } from 'react';
import { problem, type VodApi } from './api';
import { applyPage, type State, type Summary } from './model';

interface Run {
  keyword: string;
  rows: State[];
}
const createRow = (source: Summary): State => ({
  source,
  hits: [],
  status: 'queued',
  page: 0,
  skipped: 0,
  hasMore: false,
});

// Incremental results and bounded fan-out. A late response from an older
// keyword, cancelled run or changed workspace cannot replace a newer search.
export function useSearch(api: VodApi) {
  const [result, setResult] = useState<Run>();
  const group = useRef<AbortController | null>(null);
  const loading = useRef(new Set<string>());
  const stop = useCallback(() => {
    group.current?.abort();
    group.current = null;
    loading.current.clear();
    setResult(
      (prev) =>
        prev && {
          ...prev,
          rows: prev.rows.map((s) =>
            s.status === 'loading' || s.status === 'queued' ? { ...s, status: 'stopped' } : s,
          ),
        },
    );
  }, []);
  const reset = useCallback(() => {
    stop();
    setResult(undefined);
  }, [stop]);
  useEffect(
    () => () => {
      group.current?.abort();
      loading.current.clear();
    },
    [api],
  );
  const read = useCallback(
    async (row: State, keyword: string, task: AbortController, cached = false) => {
      const id = row.source.id;
      if (task.signal.aborted || loading.current.has(id)) return;
      loading.current.add(id);
      const commit = (next: State) => {
        if (task.signal.aborted || task !== group.current) return;
        setResult(
          (previous) =>
            previous && { ...previous, rows: previous.rows.map((s) => (s.source.id === id ? next : s)) },
        );
      };
      commit({ ...row, status: 'loading', error: undefined });
      try {
        const page = await api.search(row.source, keyword, row.page + 1, task.signal, cached);
        commit(applyPage(row, page));
      } catch (e) {
        if (!task.signal.aborted) commit({ ...row, status: 'failed', error: problem(e) });
      } finally {
        if (task === group.current) loading.current.delete(id);
      }
    },
    [api],
  );
  const run = useCallback(
    (sources: Summary[], query: string, cached = false) => {
      stop();
      const task = (group.current = new AbortController());
      const rows = sources.map(createRow);
      const keyword = query.trim();
      setResult({ rows, keyword });
      let cursor = 0;
      async function worker() {
        while (!task.signal.aborted && cursor < rows.length)
          await read(rows[cursor++], keyword, task, cached);
      }
      for (let i = 0; i < Math.min(rows.length, 4); i++) void worker();
    },
    [read, stop],
  );
  const more = (row: State) => {
    if (loading.current.size >= 4 || !result) return;
    const c = group.current ?? new AbortController();
    group.current = c;
    void read(row, result.keyword, c);
  };
  const busy = result?.rows.some((s) => s.status === 'queued' || s.status === 'loading') ?? false;
  return { result, run, more, stop, reset, busy };
}
