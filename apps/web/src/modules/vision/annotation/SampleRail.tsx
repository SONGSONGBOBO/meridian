import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Image as ImageIcon, Search, X } from 'lucide-react';
import { visionApi } from '../api';
import type { Sample } from '../types';
import type { SampleFilter } from './model';

const ROW_HEIGHT = 88;
const OVERSCAN = 3;

interface SampleRailProps {
  projectId: string;
  samples: Sample[];
  allSamples: Sample[];
  selectedId: string | null;
  filter: SampleFilter;
  query: string;
  dirtyIds: Set<string>;
  onFilterChange: (filter: SampleFilter) => void;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
}

function SampleThumb({ projectId, imageId }: { projectId: string; imageId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    visionApi
      .image(projectId, imageId, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [projectId, imageId]);

  if (failed) {
    return (
      <span className="vision-rail-thumb vision-rail-thumb--empty" aria-hidden="true">
        <ImageIcon size={18} />
      </span>
    );
  }
  if (!url) {
    return <span className="vision-rail-thumb vision-rail-thumb--loading" aria-hidden="true" />;
  }
  return <img className="vision-rail-thumb" src={url} alt="" draggable={false} />;
}

function statusOf(sample: Sample) {
  if (!sample.reviewed) return { label: '待审', tone: 'pending' as const };
  if (sample.boxes.length === 0) return { label: '负样本', tone: 'confirmed' as const };
  return { label: '已确认', tone: 'confirmed' as const };
}

export function SampleRail({
  projectId,
  samples,
  allSamples,
  selectedId,
  filter,
  query,
  dirtyIds,
  onFilterChange,
  onQueryChange,
  onSelect,
}: SampleRailProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);

  const counts = useMemo(
    () => ({
      all: allSamples.length,
      pending: allSamples.filter((sample) => !sample.reviewed).length,
      reviewed: allSamples.filter((sample) => sample.reviewed).length,
      negative: allSamples.filter(
        (sample) => sample.reviewed && sample.boxes.length === 0,
      ).length,
    }),
    [allSamples],
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const update = () => setViewportHeight(Math.max(ROW_HEIGHT, viewport.clientHeight));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollTop = 0;
    setScrollTop(0);
  }, [filter, query]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const max = Math.max(0, samples.length * ROW_HEIGHT - viewport.clientHeight);
    if (viewport.scrollTop > max) {
      viewport.scrollTop = max;
      setScrollTop(max);
    }
  }, [samples.length]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !selectedId) return;
    const index = samples.findIndex((sample) => sample.id === selectedId);
    if (index < 0) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < viewport.scrollTop || bottom > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTo({
        top: Math.max(0, top - viewport.clientHeight / 2 + ROW_HEIGHT / 2),
        behavior: 'smooth',
      });
    }
  }, [selectedId, samples]);

  const start = Math.min(
    Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN),
    Math.max(0, samples.length - 1),
  );
  const end = Math.min(
    samples.length,
    Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN,
  );
  const visible = samples.slice(start, end);

  return (
    <aside className="vision-rail" aria-label="样本轨道">
      <div className="vision-panel-heading">
        <div className="vision-panel-title">
          <span>样本轨道</span>
          <small>
            {samples.length} / {allSamples.length}
          </small>
        </div>
        <div className="vision-rail-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索样本名称或分组"
            placeholder="搜索名称或分组"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="vision-icon-button vision-icon-button--tiny"
              aria-label="清除搜索"
              onClick={() => onQueryChange('')}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <div className="vision-rail-filters" role="group" aria-label="筛选样本">
          {(
            [
              ['all', '全部'],
              ['pending', '待审'],
              ['reviewed', '已确认'],
              ['negative', '负样本'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => onFilterChange(value)}
            >
              {label}
              <span>{counts[value]}</span>
            </button>
          ))}
        </div>
      </div>

      {samples.length === 0 ? (
        <div className="vision-rail-empty">
          <p>{allSamples.length ? '当前筛选下没有样本' : '还没有导入样本'}</p>
          {allSamples.length > 0 && (filter !== 'all' || query) && (
            <button
              type="button"
              className="vision-text-button"
              onClick={() => {
                onFilterChange('all');
                onQueryChange('');
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      ) : (
        <div
          ref={viewportRef}
          className="vision-rail-viewport"
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <div className="vision-rail-spacer" style={{ height: samples.length * ROW_HEIGHT }}>
            <div style={{ transform: `translateY(${start * ROW_HEIGHT}px)` }}>
              {visible.map((sample, offset) => {
                const index = start + offset;
                const status = statusOf(sample);
                const dirty = dirtyIds.has(sample.id);
                const grouped =
                  index > 0 && samples[index - 1].group === sample.group ? true : false;
                return (
                  <button
                    key={sample.id}
                    type="button"
                    className={[
                      'vision-rail-row',
                      sample.id === selectedId ? 'is-selected' : '',
                      grouped ? 'is-grouped' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ height: ROW_HEIGHT }}
                    aria-current={sample.id === selectedId ? 'true' : undefined}
                    aria-label={`${sample.name}，${status.label}${dirty ? '，有未保存修改' : ''}`}
                    onClick={() => onSelect(sample.id)}
                  >
                    <span className="vision-rail-index">{index + 1}</span>
                    <SampleThumb projectId={projectId} imageId={sample.id} />
                    <span className="vision-rail-copy">
                      <strong title={sample.name}>{sample.name}</strong>
                      <span className="vision-rail-meta">
                        {grouped ? '同组 · ' : ''}
                        {sample.width}×{sample.height}
                        {sample.boxes.length > 0 ? ` · ${sample.boxes.length} 框` : ' · 空'}
                      </span>
                      <span className={`vision-status vision-status--${status.tone}`}>
                        {status.tone === 'confirmed' && <Check size={10} aria-hidden="true" />}
                        {status.label}
                        {dirty && <i className="vision-dirty-dot" aria-label="未保存" />}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
