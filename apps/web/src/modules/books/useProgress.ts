import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { books, type Position } from './api';
import { writeStorage } from './reading';
import { saveReading } from '../groups/personal/books';
import type { Replica } from '../groups/personal/replica';

// Coalesce scroll events. Serialize writes so a slow request cannot roll the
// position back after a faster jump. Keep at most one subsequent position.
export function useProgress(id: string, writable: boolean, personal?: Replica) {
  const client = useQueryClient();
  const guard = useRef(personal?.guard() ?? 0);
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<Position | null>(null);
  const writing = useRef<Promise<boolean> | null>(null);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (writing.current) return writing.current;
    if (!pending.current) return true;
    writing.current = Promise.resolve().then(async () => {
      try {
        while (pending.current) {
          const position = pending.current;
          pending.current = null;
          if (personal) saveReading(personal, id, position, guard.current);
          else if (writable) await books.position(id, position);
          else writeStorage(id, { ...position, readAt: Date.now() });
        }
        void client.invalidateQueries({ queryKey: ['books'] });
        return true;
      } catch {
        toast.error('阅读进度未能保存，请检查连接', { id: 'book-progress' });
        return false;
      } finally {
        writing.current = null;
      }
    });
    return writing.current;
  }, [id, writable, client, personal]);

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

  const save = useCallback(
    (value: Position) => {
      pending.current = value;
      clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, 800);
    },
    [flush],
  );
  return Object.assign(save, { flush });
}
