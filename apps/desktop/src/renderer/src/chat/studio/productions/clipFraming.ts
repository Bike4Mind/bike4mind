import {
  isStudioLocalFileId,
  studioClipCropFor,
  type StudioOutputAspectRatio,
  type StudioPixelSize,
  type StudioVideoClip,
} from '@bike4mind/common';

/** How the preview and the local export both frame a clip whose shape is not the output's. */

export type Rect = { x: number; y: number; width: number; height: number };

/** Which part of the source (`from`, source pixels) is drawn where on the canvas (`to`, canvas pixels). */
export type Placement = { from: Rect; to: Rect };

/** Draws the current picture of a clip. */
export type DrawPicture = (
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  placement: Placement
) => void;

// Shapes closer than this (relative) need no reframing: the centre crop already shows the whole source.
const SAME_SHAPE_TOLERANCE = 0.01;

export const isSameShape = (a: StudioPixelSize, b: StudioPixelSize): boolean =>
  Math.abs(a.width / a.height / (b.width / b.height) - 1) < SAME_SHAPE_TOLERANCE;

/** A clip made on this computer is laid out edge to edge, so without a crop of the user's own it is never cut. */
export const keepsWholePicture = (
  clip: Pick<StudioVideoClip, 'fileId' | 'fit' | 'crop'>,
  aspectRatio: StudioOutputAspectRatio
): boolean => clip.fit === 'cover' && isStudioLocalFileId(clip.fileId) && !studioClipCropFor(clip, aspectRatio);

const BACKDROP_LONG_SIDE = 128;
const BACKDROP_BLUR = 5;
const BACKDROP_BRIGHTNESS = 0.55;

/** The backdrop is painted this small and stretched over the frame, which keeps it cheap for every frame. */
export function backdropSize(frame: StudioPixelSize): StudioPixelSize {
  const scale = BACKDROP_LONG_SIDE / Math.max(frame.width, frame.height);
  return { width: Math.round(frame.width * scale), height: Math.round(frame.height * scale) };
}

/** Fills a canvas of `backdropSize` with a blurred, darkened copy of the picture. */
export function paintBackdrop(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  draw: DrawPicture,
  source: StudioPixelSize
): void {
  const { width, height } = context.canvas;
  // Drawn past the edges, where the blur would otherwise fade into nothing.
  const bleed = BACKDROP_BLUR * 3;
  const scale = Math.max((width + 2 * bleed) / source.width, (height + 2 * bleed) / source.height);
  const to = { width: source.width * scale, height: source.height * scale };
  context.filter = `blur(${BACKDROP_BLUR}px) brightness(${BACKDROP_BRIGHTNESS})`;
  draw(context, {
    from: { x: 0, y: 0, ...source },
    to: { x: (width - to.width) / 2, y: (height - to.height) / 2, ...to },
  });
  context.filter = 'none';
}
