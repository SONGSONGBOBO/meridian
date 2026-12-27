import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { books, type Position } from './api';
import { writeStorage } from './reading';

// Coalesce scroll events. Serialize writes so a slow request cannot roll the
// position back after a faster jump. Keep at most one subsequent position.
export function useProgress(id: string, writable: boolean) {
  const client = useQueryClient();
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<Position | null>(null);
  const writing = useRef(false);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (writing.current || !pending.current) return;
    writing.current = true;
    try {
      while (pending.current) {
        const position = pending.current;
        pending.current = null;
        if (writable) await books.position(id, position);
        else writeStorage(id, { ...position, readAt: Date.now() });
      }
      void client.invalidateQueries({ queryKey: ['books'] });
    } catch {
      toast.error('阅读进度未能保存，请检查连接', { id: 'book-progress' });
    } finally {
      writing.current = false;
    }
  }, [id, writable, client]);

  useEffect(() => {
    const hide = () => {
      if (document.hidden) void flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hide);
      void flush();
    };
  }, [flush]);

  return useCallback(
    (value: Position) => {
      pending.current = value;
      clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, 800);
    },
    [flush],
  );
}
