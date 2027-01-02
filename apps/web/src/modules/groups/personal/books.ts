import type { Book, Mark, Shelf } from '../../books/api';
import type { Replica } from './replica';
import { bookKey, bookmarkKey, type Position } from './protocol.ts';

// The shared catalogue's "recent" ordering is the device shelf's history.
// Match a personal order against authorized metadata *before* slicing a page.
// Stop once every needed key and enough ordinary rows have been found.
export async function orderedShelf(
  order: string[],
  start: number,
  limit: number,
  read: (offset: number) => Promise<Shelf>,
  signal: AbortSignal,
): Promise<Shelf> {
  const wanted = new Set(order);
  const pinned = new Map<string, Book>();
  const rest: Book[] = [];
  const end = start + limit;
  let offset = 0;
  let response: Shelf;
  do {
    signal.throwIfAborted();
    response = await read(offset);
    for (const item of response.books) {
      const key = bookKey(item.id);
      if (wanted.delete(key)) pinned.set(key, item);
      else if (rest.length < end) rest.push(item);
    }
    offset += response.books.length;
    if (!response.books.length || (!wanted.size && pinned.size + rest.length >= end)) break;
  } while (offset < response.total);
  const recent = order.flatMap((key) => pinned.get(key) ?? []);
  return {
    ...response,
    books: recent.concat(rest).slice(start, end),
    resume: start === 0 ? (recent[0] ?? null) : null,
  };
}

export function readingView(book: Book, data?: Replica): Book {
  const row = data?.get('reading', bookKey(book.id));
  const pos = row?.value;
  const pdf = book.format === 'pdf';
  const compatible =
    pos && (pdf || pos.sections === book.sections || (book.online && pos.sections <= book.sections));
  // Never inherit the shared shelf's last page, chapter title or timestamp.
  if (!compatible) return { ...book, section: 0, fraction: 0, currentTitle: null, readAt: null };
  return {
    ...book,
    section: pos.section,
    sections: pdf ? pos.sections : book.sections,
    fraction: pos.fraction,
    currentTitle: '第 ' + (pos.section + 1) + (book.online ? ' 章' : ' 节'),
    readAt: row.updatedAt,
  };
}

export function saveReading(data: Replica, id: string, pos: Position, guard: number) {
  const key = bookKey(id);
  const { section, sections, fraction } = pos;
  if (data.put('reading', key, { section, sections, fraction }, guard)) {
    data.put('history', key, { media: 'book' }, guard);
  }
}

export function personalMarks(data: Replica, id: string, sections: number, unit: string): Mark[] {
  const key = bookKey(id);
  const marks: Mark[] = [];
  for (const row of data.items('bookmark')) {
    const v = row.value;
    if (!v || v.book !== key || v.section >= sections || bookmarkKey(key, v) !== row.key) continue;
    marks.push({ section: v.section, fraction: v.fraction, label: '第 ' + (v.section + 1) + ' ' + unit });
  }
  return marks.sort((a, b) => a.section - b.section || a.fraction - b.fraction);
}

export function editMark(data: Replica, id: string, pos: Position, remove: boolean) {
  const book = bookKey(id);
  const { section, sections, fraction } = pos;
  return data.put('bookmark', bookmarkKey(book, pos), remove ? null : { book, section, sections, fraction });
}
