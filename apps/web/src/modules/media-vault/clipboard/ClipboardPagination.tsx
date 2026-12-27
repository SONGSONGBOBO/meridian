import { useEventsOnline } from '../../../hooks/useServerEvents';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '../../../lib/api';
import { IconButton } from '../../../components/ui/icon-button';
import { clipboardPage } from './pagination';

export function useClipboardHistory(
  surface: 'list' | 'quick',
  search: string,
  limit: number,
  enabled = true,
) {
  const online = useEventsOnline();
  const [position, setPosition] = useState({ search, limit, page: 1 });
  const same = search === position.search && limit === position.limit;
  const requested = same ? position.page : 1;
  const offset = (requested - 1) * limit;
  const query = useQuery({
    queryKey: ['clipboard', surface, search, limit, offset],
    queryFn: () => api.clipboard.list({ q: search || undefined, limit, offset }),
    enabled,
    refetchInterval: online ? false : 15_000,
    gcTime: 0,
    retry: false,
  });
  const total = query.data?.total;
  const { page, pages } = clipboardPage(total ?? 0, limit, requested);

  useEffect(() => {
    if (!same || (total !== undefined && page !== requested)) {
      setPosition({ search, limit, page });
    }
  }, [same, total, page, requested, search, limit]);

  return {
    query,
    page,
    pages,
    goTo: (target: number) =>
      setPosition({ search, limit, page: clipboardPage(total ?? 0, limit, target).page }),
  };
}

export function ClipboardPagination({
  page,
  pages,
  onPage,
}: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  return (
    <nav aria-label="剪贴板分页" className="flex shrink-0 items-center gap-0.5">
      <IconButton
        label="上一页"
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
        className="size-10 disabled:opacity-35 sm:size-8"
      >
        <ChevronLeft size={17} aria-hidden="true" />
      </IconButton>
      <label className="relative inline-flex h-9 min-w-12 items-center justify-center rounded-md px-1 text-xs font-medium tabular-nums hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
        {page} / {pages}
        <select
          aria-label="跳转到剪贴板页码"
          className="absolute inset-0 w-full cursor-pointer opacity-0"
          disabled={pages === 1}
          value={page}
          onChange={(e) => onPage(Number(e.target.value))}
        >
          {Array.from({ length: pages }, (_, index) => (
            <option key={index} value={index + 1}>
              第 {index + 1} 页
            </option>
          ))}
        </select>
      </label>
      <IconButton
        label="下一页"
        disabled={page >= pages}
        onClick={() => onPage(page + 1)}
        className="size-10 disabled:opacity-35 sm:size-8"
      >
        <ChevronRight size={17} aria-hidden="true" />
      </IconButton>
    </nav>
  );
}
