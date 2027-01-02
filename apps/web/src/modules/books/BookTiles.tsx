import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, BookOpen } from 'lucide-react';
import { apiUrl } from '../../lib/api';
import { getRuntime } from '../../lib/runtime';
import { BookCover } from './BookCover';
import type { Choice, Site, Hit } from './sources';

export type PickBook = (choice: Choice, copies?: Choice[]) => void;

function CoverImage({ site, cover }: { site: Site; cover: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!root.current) return;
    if (!('IntersectionObserver' in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '100px 0px' },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  const image = useQuery({
    queryKey: ['book-cover', site.id, site.revision, cover],
    enabled: visible,
    retry: false,
    staleTime: 1200000,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const { token } = getRuntime();
      const response = await fetch(
        apiUrl('/api/books/sources/' + site.id + '/cover?key=' + encodeURIComponent(cover)),
        {
          signal,
          headers: token ? { Authorization: 'Bearer ' + token } : {},
          cache: site.capabilities.private ? 'no-store' : 'default',
        },
      );
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/'))
        throw new Error('封面不可用');
      return response.blob();
    },
  });
  useEffect(() => {
    if (!image.data) return;
    const url = URL.createObjectURL(image.data);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [image.data]);
  return (
    <span className="jacket-image" ref={root}>
      {src && <img src={src} decoding="async" alt="" onError={() => setSrc('')} />}
    </span>
  );
}

export function Jacket({ site, hit }: Choice) {
  return (
    <span className="discover-jacket">
      <BookCover book={{ ...hit, format: 'web' }} />
      {hit.cover && /^[a-f0-9]{64}$/.test(hit.cover) && (
        <CoverImage key={hit.cover} site={site} cover={hit.cover} />
      )}
    </span>
  );
}
export function Tile({ site, hit, choose }: { site: Site; hit: Hit; choose: PickBook }) {
  return (
    <button className="discovery-tile" onClick={() => choose({ site, hit })} title={hit.title}>
      <Jacket site={site} hit={hit} />
      <strong>{hit.title}</strong>
      <small>{hit.author || hit.category || hit.words || site.name}</small>
    </button>
  );
}
export function ResultRow({ copies, choose }: { copies: Choice[]; choose: PickBook }) {
  const { site, hit } = copies[0];
  return (
    <button className="book-hit" onClick={() => choose(copies[0], copies)}>
      <div className="w-14 shrink-0">
        <Jacket site={site} hit={hit} />
      </div>
      <div className="min-w-0 flex-1">
        <strong className="line-clamp-2 break-all font-semibold">{hit.title || '查看作品详情'}</strong>
        {(hit.author || hit.category || hit.words || hit.latest) && (
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {[hit.author, hit.category, hit.words].filter(Boolean).join(' · ') || hit.latest}
          </p>
        )}
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
          {site.capabilities.reader ? (
            <BookOpen size={13} />
          ) : site.kind !== 3 ? (
            <ExternalLink size={13} />
          ) : null}
          <span className="truncate">{site.name}</span>
          {copies.length > 1 && (
            <span className="shrink-0 text-accent">
              等 {copies.length} 个来源{copies.some((copy) => copy.indexed) && ' · 含已收录'}
            </span>
          )}
        </p>
      </div>
      <ChevronRight size={15} className="shrink-0 text-muted-foreground" />
    </button>
  );
}
