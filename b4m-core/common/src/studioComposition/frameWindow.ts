import type { StudioTimeline } from './timeline';

/**
 * The frame rule from ./timeline, shared by the ffmpeg render plan (./ffmpeg/renderPlan) and the desktop's local
 * export so both cut every clip on the same frames.
 */

type FrameTimeline = Pick<StudioTimeline, 'durationMs' | 'fps'>;

/** Half-open: the clip covers frames [startFrame, endFrame). */
export type StudioClipFrameWindow = { startFrame: number; endFrame: number; startSec: number; durationSec: number };

const frameOf = (ms: number, fps: number): number => Math.round((ms * fps) / 1000);

export const studioTotalFrames = (timeline: FrameTimeline): number =>
  Math.max(1, frameOf(timeline.durationMs, timeline.fps));

/** The frames a clip covers, cut at the timeline's end; null when it covers none. */
export const studioClipFrameWindow = (
  timeline: FrameTimeline,
  clip: { startMs: number; durationMs: number }
): StudioClipFrameWindow | null => {
  const { fps } = timeline;
  const startFrame = frameOf(clip.startMs, fps);
  const endFrame = Math.min(frameOf(clip.startMs + clip.durationMs, fps), studioTotalFrames(timeline));
  if (endFrame <= startFrame) return null;
  return { startFrame, endFrame, startSec: startFrame / fps, durationSec: (endFrame - startFrame) / fps };
};
