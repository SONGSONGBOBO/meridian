import { useId, useMemo } from 'react';
import { History, Play, RotateCcw } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { api } from '../../lib/api';
import type { VideoItem, WatchRecord } from './model.ts';
import { VideoShelfCover } from './VideoShelfCard';
import {
  displayVideoTitle,
  mediaTime,
  mediaVersion,
  validDuration,
  watchProgressRatio,
} from './VideoShelfUtils.ts';

interface VideoShelfHeroProps {
  item: VideoItem;
  record: WatchRecord;
  resume: number;
  onResume: () => void;
  onRestart: () => void;
}

export function VideoShelfHero({
  item,
  record,
  resume,
  onResume,
  onRestart,
}: VideoShelfHeroProps) {
  const titleId = useId();
  const readableTitle = displayVideoTitle(item.title, item.path);
  const coverSrc = useMemo(() => {
    const base = api.files.thumbUrl(item.path);
    const version = mediaVersion(item);
    return version ? `${base}&v=${encodeURIComponent(version)}` : base;
  }, [item.path, item.size, item.modifiedAt]);
  const duration = validDuration(item.duration, record.duration);
  const ratio = watchProgressRatio(resume, duration);
  const percent = ratio !== null ? Math.min(100, Math.max(0, Math.round(ratio * 100))) : null;
  const resumeLabel = mediaTime(resume) || '0:00';
  const durationLabel = duration ? mediaTime(duration) : '';
  const progressText =
    durationLabel && percent !== null
      ? `已看 ${resumeLabel} / ${durationLabel} · ${percent}%`
      : `上次看到 ${resumeLabel}`;

  return (
    <section className="video-shelf-hero" aria-labelledby={titleId}>
      <VideoShelfCover src={coverSrc} title={readableTitle} variant="hero" priority>
        <div className="video-shelf-hero__scrim" aria-hidden="true" />
        <div className="video-shelf-hero__content">
          <p className="video-shelf-hero__eyebrow">
            <History size={14} aria-hidden="true" />
            继续观看
          </p>
          <h2 id={titleId} className="video-shelf-hero__title" title={item.path}>
            {readableTitle}
          </h2>
          <p className="video-shelf-hero__path" title={item.path}>
            {item.path}
          </p>
          <p className="video-shelf-hero__progress-text">{progressText}</p>
          <div className="video-shelf-hero__actions">
            <Button className="video-shelf-hero__resume" onClick={onResume}>
              <Play size={16} fill="currentColor" aria-hidden="true" />
              从 {resumeLabel} 继续
            </Button>
            <Button
              variant="secondary"
              className="video-shelf-hero__restart"
              onClick={onRestart}
              title="从开头播放"
            >
              <RotateCcw size={15} aria-hidden="true" />
              从头播放
            </Button>
          </div>
        </div>
        {ratio !== null ? (
          <div
            className="video-shelf-hero__bar"
            role="progressbar"
            aria-label="上次观看进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? 0}
          >
            <span style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }} />
          </div>
        ) : null}
      </VideoShelfCover>
    </section>
  );
}
