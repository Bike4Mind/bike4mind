import { useEffect, useRef, type RefObject } from 'react';
import type { StudioPixelSize } from '@bike4mind/common';
import { backdropSize, paintBackdrop } from './clipFraming';

/** The blurred copy of a clip's picture behind it, repainted with every frame the clip shows. */
export const ClipBackdrop = ({
  mediaRef,
  source,
  frame,
}: {
  mediaRef: RefObject<HTMLVideoElement | HTMLImageElement | null>;
  source: StudioPixelSize;
  frame: StudioPixelSize;
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { width, height } = backdropSize(frame);
  useEffect(() => {
    const media = mediaRef.current;
    const context = canvasRef.current?.getContext('2d');
    if (!media || !context) return;
    const paint = () =>
      paintBackdrop(
        context,
        (target, { from, to }) =>
          target.drawImage(media, from.x, from.y, from.width, from.height, to.x, to.y, to.width, to.height),
        source
      );
    if (!(media instanceof HTMLVideoElement)) return paint();
    const paintLoaded = () => {
      if (media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) paint();
    };
    let request = 0;
    const onFrame = () => {
      paint();
      request = media.requestVideoFrameCallback(onFrame);
    };
    request = media.requestVideoFrameCallback(onFrame);
    paintLoaded();
    // A seek while the clip is hidden presents no frame.
    media.addEventListener('loadeddata', paintLoaded);
    media.addEventListener('seeked', paintLoaded);
    return () => {
      media.cancelVideoFrameCallback(request);
      media.removeEventListener('loadeddata', paintLoaded);
      media.removeEventListener('seeked', paintLoaded);
    };
  }, [mediaRef, source, width, height]);
  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      data-testid="production-preview-backdrop"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
    />
  );
};
