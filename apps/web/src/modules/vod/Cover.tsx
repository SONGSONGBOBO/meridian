import { useEffect, useState, useRef } from 'react';
import { Film } from 'lucide-react';
import type { Hit } from './model';
import type { VodApi } from './api';
function hue(title: string) {
  let seed = 7;
  for (const ch of title) seed = (seed * 31 + ch.codePointAt(0)!) % 65521;
  return [207, 168, 252, 21, 328, 185, 226, 50][seed % 8];
}
export function Cover({ api, hit }: { api: VodApi; hit: Hit }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [url, set] = useState('');
  useEffect(() => {
    const node = frame.current;
    set('');
    if (!node || !hit.hasPoster) return;
    const c = new AbortController();
    let img = '';
    let called = false;
    const load = () => {
      if (called || c.signal.aborted) return;
      called = true;
      void api
        .poster(hit, c.signal)
        .then((blob) => {
          if (!blob || c.signal.aborted) return;
          img = URL.createObjectURL(blob);
          set(img);
        })
        .catch(() => {});
    };
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'undefined') load();
    else {
      observer = new IntersectionObserver(
        (rows) => {
          if (rows.some((e) => e.isIntersecting)) {
            observer?.disconnect();
            load();
          }
        },
        { rootMargin: '120px' },
      );
      observer.observe(node);
    }
    return () => {
      c.abort();
      observer?.disconnect();
      if (img) URL.revokeObjectURL(img);
    };
  }, [api, hit]);
  const tint = hue(hit.title);
  return (
    <span
      className="cinema-cover"
      ref={frame}
      aria-hidden
      style={{ '--poster-hue': tint } as React.CSSProperties}
    >
      <span className="cinema-fallback">
        <Film size={18} />
        <strong>{hit.title.slice(0, 22)}</strong>
        <small>{[hit.year, hit.category].filter(Boolean).join(' · ') || 'Meridian'}</small>
      </span>
      {url && (
        <img src={url} alt="" referrerPolicy="no-referrer" onError={() => set('')} draggable={false} />
      )}
    </span>
  );
}
