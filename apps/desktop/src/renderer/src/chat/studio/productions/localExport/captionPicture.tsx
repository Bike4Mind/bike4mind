import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { StudioCaptionClip, StudioPixelSize } from '@bike4mind/common';
import { desktopTheme } from '../../../../theme';
import { TimelineCaption } from '../TimelineCaption';

// XML allows no other control characters, and one would make the whole picture unreadable.
const CONTROL_CHARACTERS = /[^\P{Cc}\t\n\r]/gu;

/** The preview's own caption markup at the output's size, as a transparent picture to draw over the frame. */
export async function captionPicture(
  clip: StudioCaptionClip,
  { width, height }: StudioPixelSize
): Promise<ImageBitmap> {
  const stage = document.createElement('div');
  stage.style.cssText = `position: relative; overflow: hidden; container-type: size; width: ${width}px; height: ${height}px;`;
  // What the preview's captions inherit from the app's body.
  stage.style.fontFamily = desktopTheme.fontFamily.body;
  const root = createRoot(stage);
  flushSync(() => root.render(<TimelineCaption clip={clip} />));
  const markup = new XMLSerializer().serializeToString(stage).replace(CONTROL_CHARACTERS, '');
  root.unmount();

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject width="${width}" height="${height}">${markup}</foreignObject></svg>`;
  // Through bytes, so half of a split emoji becomes a replacement character instead of an encoding error.
  const wellFormed = new TextDecoder().decode(new TextEncoder().encode(svg));
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(wellFormed)}`;
  await image.decode();

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas to draw a caption on');
  context.drawImage(image, 0, 0, width, height);
  return canvas.transferToImageBitmap();
}
