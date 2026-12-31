import { estimateCaptionMaxLineChars, wrapStudioCaption } from '@bike4mind/common';

// The director's caption style (tools/productionLayout.ts) as TimelineCaption.tsx draws it; keep them in sync.
const FONT_SIZE = 0.05;
const MAX_WIDTH = 0.9;
const PAD_X_EM = 0.4;
const LINE_HEIGHT = 1.25;
const INSET = 0.06;

/** A voice line of 8 words, for showing the director what captions cover before any shot is written. */
export const TYPICAL_LINE = 'Plan the whole trip with your friends today.';

const CLEARANCE = 0.03;
const LEAST = 0.22;
// Past this a scene has no room left, so a very long line covers some of it.
const MOST = 0.5;

/**
 * The fraction of the frame, from the bottom, that `line` covers as a caption. Captions are sized by the frame's
 * height, so the same line wraps onto many more rows in a tall frame than in a wide one.
 */
export function captionFraction(line: string | undefined, size: { width: number; height: number }): number {
  if (!line?.trim()) return LEAST;
  const fontSize = FONT_SIZE * size.height;
  const lineChars = estimateCaptionMaxLineChars(MAX_WIDTH * size.width - 2 * PAD_X_EM * fontSize, fontSize);
  const rows = wrapStudioCaption(line, lineChars).length;
  return Math.min(MOST, Math.max(LEAST, INSET + rows * FONT_SIZE * LINE_HEIGHT + CLEARANCE));
}

/** The same for a template shot, whose request says whether captions are on. */
export const requestCaptionFraction = (
  request: { line?: string; options?: Record<string, unknown> },
  size: { width: number; height: number }
): number => captionFraction(request.options?.captions === true ? request.line : undefined, size);
