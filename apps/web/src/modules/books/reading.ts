import type { Book, Position } from './api';

export function percent({ section, fraction, sections }: Position): number {
  if (sections <= 0) return 0;
  if (section === sections - 1 && fraction >= 1) return 100;
  return Math.min(99, Math.max(0, Math.floor(((section + fraction) * 100) / sections)));
}

export function locationLabel(book: Book) {
  if (book.format === 'pdf')
    return book.sections ? '第 ' + (book.section + 1) + ' / ' + book.sections + ' 页' : 'PDF';
  return book.currentTitle || '正文';
}

export function readStorage<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem('meridian.books.' + key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeStorage(key: string, value: unknown) {
  try {
    localStorage.setItem('meridian.books.' + key, JSON.stringify(value));
  } catch {
    /* Reading still works when local preferences are unavailable. */
  }
}

export function localProgress(book: Book): Book {
  const saved = readStorage<(Position & { readAt: number }) | null>(book.id, null);
  if (
    !saved ||
    saved.section < 0 ||
    saved.section >= saved.sections ||
    (book.format !== 'pdf' && book.sections !== saved.sections)
  )
    return book;
  return {
    ...book,
    ...saved,
    currentTitle: book.section === saved.section ? book.currentTitle : '第 ' + (saved.section + 1) + ' 节',
  };
}

export function scrollFraction(top: number, height: number, viewport: number) {
  const max = height - viewport;
  if (max <= 0) return 0;
  return top >= max - 1 ? 1 : Math.max(0, Math.round((top / max) * 10000) / 10000);
}

export const formats = '.txt,.md,.markdown,.epub,.docx,.pdf';
export function checkFile(file: Pick<File, 'size' | 'name'>) {
  if (!formats.split(',').some((suffix) => file.name.toLowerCase().endsWith(suffix))) return '格式不支持';
  if (!file.size) return '空文件';
  if (file.size > 128 * 1024 * 1024) return '超过 128 MiB';
  return '';
}
