import { readRootAttributes } from './voiceCoverage';

/** The still post formats; a narrated video is the third, made by marketing_render. */
export const STILL_FORMATS = ['image', 'carousel'] as const;
export type StillFormat = (typeof STILL_FORMATS)[number];

export const STILL_ASPECTS = ['1:1', '4:5'] as const;
export type StillAspect = (typeof STILL_ASPECTS)[number];

/** Pixel size of each still aspect; must stay in step with the still starters (starters/image-*.html, starters/carousel-4x5.html). */
export const STILL_SIZE: Readonly<Record<StillAspect, { width: number; height: number }>> = {
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
};

export const MIN_CAROUSEL_FRAMES = 2;
export const MAX_CAROUSEL_FRAMES = 4;

/** The root attribute that marks a composition as stills: it is snapshotted, never rendered or voiced. */
export const STILL_MARKER = 'data-post';
const STILL_MARKER_VALUE = 'still';

export type StillLayout = { aspect: StillAspect; frames: number };

/** Whether the composition's root is marked as stills (`data-post="still"`). */
export function isStillComposition(html: string): boolean {
  return readRootAttributes(html)?.get(STILL_MARKER) === STILL_MARKER_VALUE;
}

function aspectOf(width: string | undefined, height: string | undefined): StillAspect | undefined {
  return STILL_ASPECTS.find(
    aspect => String(STILL_SIZE[aspect].width) === width?.trim() && String(STILL_SIZE[aspect].height) === height?.trim()
  );
}

/**
 * A still composition's aspect (from its root data-width and data-height) and frame count (its root
 * data-duration: every frame is one second long). Throws, saying how to fix it, for anything else.
 */
export function readStillLayout(html: string): StillLayout {
  const root = readRootAttributes(html);
  if (root === undefined) throw new Error('Refused: the composition has no root element with data-composition-id.');
  if (root.get(STILL_MARKER) !== STILL_MARKER_VALUE) {
    throw new Error(
      `Refused: this composition is not marked as stills. Start from a still starter (its root has ${STILL_MARKER}="${STILL_MARKER_VALUE}"); a video goes through marketing_render.`
    );
  }
  const aspect = aspectOf(root.get('data-width'), root.get('data-height'));
  if (aspect === undefined) {
    throw new Error(
      'Refused: a still is 1080x1080 (1:1) or 1080x1350 (4:5); keep the starter root data-width and data-height.'
    );
  }
  const frames = Number(root.get('data-duration')?.trim());
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_CAROUSEL_FRAMES) {
    throw new Error(
      `Refused: a still composition's root data-duration is its frame count, a whole number from 1 to ${MAX_CAROUSEL_FRAMES}, with one 1-second frame per scene.`
    );
  }
  return { aspect, frames };
}

/** Throws unless the layout fits the format: an image is one frame at 1:1 or 4:5, a carousel 2 to 4 frames at 4:5. */
export function assertStillFormat(layout: StillLayout, format: StillFormat): void {
  if (format === 'image' && layout.frames !== 1) {
    throw new Error('Refused: an image post is one frame; set the root data-duration to 1.');
  }
  if (format === 'carousel') {
    if (layout.aspect !== '4:5') throw new Error('Refused: a carousel is 4:5 (1080x1350) only.');
    if (layout.frames < MIN_CAROUSEL_FRAMES) {
      throw new Error(
        `Refused: a carousel has ${MIN_CAROUSEL_FRAMES} to ${MAX_CAROUSEL_FRAMES} frames; a single frame is an image post.`
      );
    }
  }
}

/** The instant each frame is captured at: the middle of its one-second scene, in seconds. */
export function stillFrameTimes(frames: number): number[] {
  return Array.from({ length: frames }, (_, index) => index + 0.5);
}

/** The file name `hyperframes snapshot --keep` gives a still taken at `seconds` (no trailing zeros). */
export function snapshotFileName(seconds: number): string {
  return `at-${Number(seconds.toFixed(3))}s.png`;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's pixel size from its IHDR chunk, or undefined when the bytes are not a PNG. */
export function pngSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  if (bytes.subarray(12, 16).toString('latin1') !== 'IHDR') return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
