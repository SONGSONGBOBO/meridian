import { useEffect, useState, type RefObject } from 'react';
import { Info } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { DecoderStatus } from '../../lib/DecoderStatus';
import { observeFrames, qualityMeter, type VideoQuality } from './frameQuality';

export function FrameDetails({ quality, video }: {
  quality?: VideoQuality; video: RefObject<HTMLVideoElement | null>;
}) {
  return (
    <>
      <dt>本机解码</dt><dd><DecoderStatus video={video} /></dd>
      <dt>画面</dt><dd>{quality?.width ? quality.width + ' × ' + quality.height : '等待视频帧'}</dd>
      <dt>显示帧率</dt><dd>{quality?.fps === undefined ? '未知' : quality.fps + ' 帧/秒'}</dd>
      <dt>累计丢帧</dt><dd>{quality?.dropped ?? '未知'}</dd>
    </>
  );
}

// Mount the frame observer only while the information panel is visible.
function FilmStats({ video }: { video: RefObject<HTMLVideoElement | null> }) {
  const [quality, setQuality] = useState<VideoQuality>();
  useEffect(() => {
    if (!video.current) return;
    const frames = observeFrames(video.current);
    const meter = qualityMeter();
    const update = () => setQuality(meter(frames.sample(), performance.now()));
    update();
    const timer = setInterval(update, 1000);
    return () => {
      clearInterval(timer);
      frames.stop();
    };
  }, [video]);
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs [&_dd]:text-right [&_dt]:text-muted-foreground">
      <FrameDetails quality={quality} video={video} />
    </dl>
  );
}

export function FilmInfo({ video }: { video: RefObject<HTMLVideoElement | null> }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="watch-header-button" title="播放信息" aria-label="播放信息">
          <Info size={18} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" data-theme="dark" aria-label="播放信息" className="z-[75] max-w-[92vw]">
        <FilmStats video={video} />
      </PopoverContent>
    </Popover>
  );
}
