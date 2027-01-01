import { memo, useEffect, useState, type RefObject } from 'react';
import { Pause, Play } from 'lucide-react';

interface PreviewControlsProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  replay: boolean;
  synchronized: boolean;
  onChange: (next: boolean) => void;
}

function elapsed(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, '0')}`;
}

// Native controls sit on top of the live video, below the accepted canvas.
// Expose playback and seek independently while the synchronized view is on.
function Timeline({ videoRef }: Pick<PreviewControlsProps, 'videoRef'>) {
  const [paused, setPaused] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const update = () => {
      setPaused(video.paused);
      setPosition(video.currentTime);
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    };
    const events = ['play', 'pause', 'timeupdate', 'durationchange', 'seeked'] as const;
    update();
    for (const event of events) video.addEventListener(event, update);
    return () => {
      for (const event of events) video.removeEventListener(event, update);
    };
  }, [videoRef]);

  return (
    <div className="vr-timeline">
      <button
        type="button"
        className="vr-button"
        aria-label={paused ? '继续视频回放' : '暂停视频回放'}
        onClick={() => {
          const video = videoRef.current;
          if (!video) return;
          setError('');
          if (video.paused) {
            void video.play().catch(() => setError('视频无法继续播放，请检查视频文件。'));
          } else video.pause();
        }}
      >
        {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
      </button>
      <input
        type="range"
        aria-label="视频进度"
        min={0}
        max={duration}
        step="0.05"
        disabled={duration === 0}
        value={Math.min(position, duration)}
        onChange={(event) => {
          const video = videoRef.current;
          if (!video) return;
          video.currentTime = event.target.valueAsNumber;
          setPosition(video.currentTime);
        }}
      />
      <span>{elapsed(position)} / {elapsed(duration)}</span>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export const PreviewControls = memo(function PreviewControls({
  videoRef, replay, synchronized, onChange,
}: PreviewControlsProps) {
  return (
    <div className="vr-preview-controls">
      <div className="vr-source-tabs" role="group" aria-label="识别预览方式">
        <button type="button" aria-pressed={synchronized}
          className={synchronized ? 'is-active' : undefined} onClick={() => onChange(true)}>
          识别帧
        </button>
        <button type="button" aria-pressed={!synchronized}
          className={!synchronized ? 'is-active' : undefined} onClick={() => onChange(false)}>
          实时原画
        </button>
      </div>
      {synchronized && replay ? (
        <Timeline videoRef={videoRef} />
      ) : (
        <span>{synchronized
          ? '画面与检测框同步更新。'
          : '原画按视频源播放，识别继续进行。'}</span>
      )}
    </div>
  );
});
