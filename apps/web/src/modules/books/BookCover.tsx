import type { Book } from './api';

const colors = [
  ['#264963', '#f8efd9', '#e3ad76'],
  ['#e0d6b7', '#303e37', '#a1442e'],
  ['#723d42', '#ffebcf', '#e6b689'],
  ['#315c55', '#f8f2d9', '#f2c08a'],
  ['#d6dfe0', '#263e52', '#b15137'],
  ['#45435d', '#f5e7cf', '#e4a893'],
  ['#c5865a', '#271e1e', '#ffe5a8'],
  ['#303d40', '#ffeed0', '#a4c0b4'],
];

function Print({ motif, ink }: { motif: number; ink: string }) {
  return (
    <svg className="book-print" viewBox="0 0 160 100" fill="none" aria-hidden="true">
      {motif === 0 ? (
        <>
          <circle cx="109" cy="26" r="19" fill={ink} />
          <path fill="currentColor" opacity=".28" d="M0 64 38 43 53 47 83 25 105 41 114 39 160 61V100H0Z" />
          <path fill="currentColor" opacity=".44" d="M0 41 45 58 66 56 99 74 129 50 160 41V100H0Z" />
          <path fill="currentColor" opacity=".54" d="M0 76 34 61 62 80 86 72 115 79 160 61V100H0Z" />
          <path stroke="currentColor" d="m41 30 5 2 4-4m8-7 4 2 3-4" />
        </>
      ) : motif === 1 ? (
        <>
          <circle cx="80" cy="56" r="44" stroke={ink} strokeWidth="1.4" />
          <circle cx="80" cy="56" r="35" fill={ink} opacity=".65" />
          {Array.from({ length: 10 }, (_, i) => (
            <path
              key={i}
              d="M-5 50Q28 31 73 53T165 50"
              transform={'translate(0 ' + i * 5 + ')'}
              stroke="currentColor"
              strokeWidth="1.4"
            />
          ))}
        </>
      ) : motif === 3 ? (
        <>
          <circle cx="48" cy="42" r="26" fill={ink} />
          <path
            fill="currentColor"
            d="M0 95H19V59H37V79H56V48H68V32H70V48H78V86H92V61H108V43H135V74H145V60H160V100H0Z"
            opacity=".72"
          />
          <path
            stroke={ink}
            strokeWidth="3"
            strokeDasharray="3 5"
            d="M60 57H76M60 65H76M113 53H133M113 61H133M113 69H133"
          />
          <path fill="currentColor" d="M0 85 55 79 82 94 112 82 160 88V100H0Z" />
        </>
      ) : motif === 4 ? (
        <>
          <circle cx="80" cy="51" r="34" fill={ink} opacity=".83" />
          <g stroke="currentColor" strokeWidth="1.35">
            <ellipse cx="80" cy="51" rx="74" ry="16" transform="rotate(-24 80 51)" />
            <ellipse cx="80" cy="51" rx="61" ry="26" transform="rotate(31 80 51)" />
          </g>
          <circle cx="134" cy="19" r="5" fill="currentColor" />
          <circle cx="45" cy="54" r="3" fill="currentColor" />
        </>
      ) : (
        <>
          <path d="M20 100V60a60 60 0 0 1 120 0v40" fill={ink} opacity=".65" />
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <path
              key={i}
              d="M35 100V65a45 45 0 0 1 90 0v35"
              transform={'translate(' + i * 6 + ' ' + i * 2 + ')'}
              stroke="currentColor"
              strokeWidth="1.3"
            />
          ))}
          <circle cx="81" cy="57" r="10" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

export function BookCover({ book }: { book: Pick<Book, 'title' | 'author' | 'format'> }) {
  let hash = 0;
  for (const c of book.title) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const [paper, type, ink] = colors[(hash ^ (hash >>> 12)) & 7];
  return (
    <div className="book-cover" aria-hidden="true" style={{ backgroundColor: paper, color: type }}>
      <div className="book-face">
        <span className="book-imprint">
          {book.format === 'web' ? '在线' : book.format === 'markdown' ? 'MD' : book.format.toUpperCase()}
        </span>
        <strong className={book.title.length > 5 ? 'long' : ''}>{book.title}</strong>
        {book.author && <small>{book.author}</small>}
      </div>
      <Print motif={hash % 5} ink={ink} />
    </div>
  );
}

export function EmptyBooks() {
  return (
    <svg viewBox="0 0 236 140" className="mx-auto w-52" aria-hidden="true">
      <ellipse cx="118" cy="125" rx="107" ry="6" fill="currentColor" opacity=".08" />
      <g transform="translate(42 12) rotate(-9 40 60)">
        <rect width="80" height="111" rx="4" fill="#274b60" />
        <path d="M9 0v111M20 16h43M20 21h24" stroke="#e1c39b" strokeWidth="2" />
        <circle cx="47" cy="63" r="16" fill="#eec496" />
        <path d="m0 85 27-22 22 17 16-10 15 5v33H0Z" fill="#628da0" />
      </g>
      <path d="M82 37q34-7 65 12 35-16 66-5l-7 78q-31-6-64 4-38-13-67-10Z" fill="#264f48" />
      <path d="M86 30q36-4 61 16 30-16 62-9l-6 79q-28-7-61 6-29-15-63-12Z" fill="#e8dabc" />
      <path d="M147 46q30-16 62-9l-6 79q-28-7-61 6Z" fill="#faf2d9" />
      <path d="m169 38-4 42 7-5 6 6 4-46Z" fill="#b45742" />
      <path
        d="M95 50q21 0 40 10M94 61q21 0 40 10M93 72q21 0 40 10M92 83q12 0 24 5"
        stroke="#93866d"
        strokeWidth="2"
      />
    </svg>
  );
}
