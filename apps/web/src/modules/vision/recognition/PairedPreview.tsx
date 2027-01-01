import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { TextSample } from './cadence';
import { overlayStyle } from './logic';

interface PairedPreviewProps {
  sample: TextSample;
  classes: readonly string[];
}

// Only decode the additional preview if the user needs to inspect the pair.
// Keep the JPEG in memory and drop its URL on replacement, collapse or stop.
function ImageWithBoxes({ sample, classes }: PairedPreviewProps) {
  const image = useRef<HTMLImageElement>(null);
  const [loadedFrame, setLoadedFrame] = useState<number | null>(null);
  const { frameId, frame, observation } = sample;

  useLayoutEffect(() => {
    const element = image.current;
    if (!element) return;
    const url = URL.createObjectURL(frame.blob);
    element.src = url;
    return () => URL.revokeObjectURL(url);
  }, [frame.blob]);

  return (
    <div className="vr-paired-image" style={{ aspectRatio: `${frame.width} / ${frame.height}` }}>
      <img
        ref={image}
        key={frameId}
        alt={`第 ${frameId} 帧的检测和文字原图`}
        onLoad={() => setLoadedFrame(frameId)}
      />
      {loadedFrame === frameId && (
        <>
          {observation.detections.map((box, index) => (
            <span key={`det-${index}`} style={overlayStyle(box)} title={classes[box.classId]} />
          ))}
          {observation.texts.map((box, index) => (
            <span key={`text-${index}`} className="is-text" style={overlayStyle(box)} title={box.text} />
          ))}
        </>
      )}
    </div>
  );
}

export const PairedPreview = memo(function PairedPreview(props: PairedPreviewProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="vr-paired" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>核对同帧画面</summary>
      {open && (
        <>
          <ImageWithBoxes {...props} />
          <p>实线是目标，虚线是文字。画面随文字结果更新。</p>
        </>
      )}
    </details>
  );
});
